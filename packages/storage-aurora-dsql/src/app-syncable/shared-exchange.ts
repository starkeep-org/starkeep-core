/**
 * The cloud's half of a sync of shared entries. It judges the changes that a
 * computer sends, and answers what the computer lacks.
 *
 * Nothing here trusts the computer. The person comes from the sign-in, the
 * author from the stored entry, and the tables from the app's installed version.
 * One change that fails holds back no other one.
 */
import {
  AUTHOR_COLUMN,
  FIELD_HLCS_COLUMN,
  INVALID_SHARED_CHANGE,
  EVERYONE_SET_ID,
  READ_ONLY,
  NO_SHARED_COPY,
  SHARED_ENTRY_MISSING,
  SHARED_EXCHANGE_MAX_CHANGES,
  SHARED_EXCHANGE_MAX_NEWS,
  SHARED_EXCHANGE_MAX_NEWS_BYTES,
  FIRST_DATA_ID,
  SHARED_PEOPLE_MAX_ASKED,
  authorsOfAnswer,
  deserializeHLC,
  isTooFarAhead,
  serializeHLC,
  type AppGroup,
  type HLCClock,
  type SharedAnswer,
  type SharedEntry,
  type SharedExchangeAnswer,
  type SharedPeople,
} from "@starkeep/protocol-primitives";
import { checkValue, type AppSyncableTableInfo } from "@starkeep/common-data-api";
import {
  EntryTooLarge,
  NotTheAuthor,
  appRowFields,
  buildStoredRowRead,
  mayWriteAnyEntry,
  mergeAppRows,
  requireEntryFits,
  storedRowOf,
  storedVersionOf,
  travellingVersion,
  type SharedEntryWriter,
} from "@starkeep/storage-adapter";
import { bytesInReply } from "@starkeep/sync-engine";
import type { CompiledQuery } from "kysely";
import type { DatabaseClient } from "../types.js";
import { withOccRetry } from "../occ-retry.js";
import { fromPgRows, pgConvertersFor } from "../pg-timestamps.js";
import { ownerScopedCompiler, type PostgresCompiler } from "../query-builder.js";
import { sharedTableName, storeSharedEntry } from "./apply-shared.js";
import { loadGroupNamespace, loadSharedTables } from "./namespace.js";
import { markOf, nextMark, parseMark, serializeMark, type SharedMark } from "./shared-mark.js";

export interface SharedExchangeInput {
  readonly appId: string;
  /** The one set of the person. A request for any other one gets no answer about it. */
  readonly setId: string;
  readonly writer: SharedEntryWriter;
  /** A connection of the app's role. */
  readonly client: DatabaseClient;
  /** The clock of the set. */
  readonly clock: HLCClock;
  /** How many bytes of the function's reply the answers and the news may take. Changes without room go on waiting. */
  readonly roomBytes: number;
  /** Reads the names that the app may show, with those of the authors `ids`. */
  readonly people?: (ids: readonly string[]) => Promise<SharedPeople>;
  readonly now?: () => number;
}

type Row = Record<string, unknown>;
type JsonObject = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Answer the field `shared` of a sync request. It throws when the database
 * fails, and the computer then keeps everything as it is.
 */
export async function answerSharedExchange(
  request: unknown,
  input: SharedExchangeInput,
): Promise<Exclude<SharedExchangeAnswer, { error: string }>> {
  const { client, appId, setId } = input;
  const sets = isObject(request) && Array.isArray(request["sets"]) ? request["sets"] : [];
  const named = sets.filter((set) => isObject(set) && set["id"] === setId) as JsonObject[];
  const { mayDeleteAny } = input.writer;
  const member = [{ id: setId, kind: "everyone", ...(mayDeleteAny ? { mayDeleteAny } : {}) }];
  // The set without its part ends no copy and no waiting change.
  const nothing = { member, sets: [] };
  // A set that comes twice has two marks, and nobody knows which one is true.
  if (named.length !== 1) {
    const tables = await tablesWithCopy(client, appId);
    return tables?.length === 0 ? { member: [], sets: [] } : nothing;
  }

  const sent = Array.isArray(named[0]!["changes"]) ? (named[0]!["changes"] as unknown[]) : [];
  const answers: SharedAnswer[] = [];
  let roomBytes = input.roomBytes;
  if (sent.length > 0) {
    const tables = await tablesWithCopy(client, appId);
    if (tables === null) return nothing;
    // The computer sends the rest again: no answer names it, and the news says `more` without room.
    for (const change of sent.slice(0, SHARED_EXCHANGE_MAX_CHANGES)) {
      if (roomBytes <= 0) break;
      const answer = await judge(change, tables, input);
      roomBytes -= bytesInReply(answer);
      answers.push(answer);
    }
  }
  const read = await readNews(named[0]!["mark"], { ...input, roomBytes });
  if (read === null) return nothing;
  const { leftBytes, ...news } = read;
  if (news.tables.length === 0) return { member: [], sets: [] };
  // A cut answer leaves the names to the last one, so a first load reads them once.
  const people = news.more
    ? null
    : await readPeople(
        named[0]!["people"],
        authorsOfAnswer({ answers, news: news.news }),
        leftBytes,
        input,
      );
  return { member, sets: [{ id: setId, answers, ...news, ...(people ? { people } : {}) }] };
}

/**
 * The names, or null without a question, without room and after a failure. The
 * entries matter more, and the computer asks again at its next sync.
 */
async function readPeople(
  asked: unknown,
  /** The authors of the entries in the answer, so that no name needs a second request. */
  authors: readonly string[],
  roomBytes: number,
  { people }: SharedExchangeInput,
): Promise<SharedPeople | null> {
  if (!people || !isObject(asked) || roomBytes <= 0) return null;
  const ids = Array.isArray(asked["ids"]) ? (asked["ids"] as unknown[]) : [];
  const texts = [...ids.filter((id) => typeof id === "string"), ...authors];
  try {
    const names = await people([...new Set(texts)].slice(0, SHARED_PEOPLE_MAX_ASKED));
    return bytesInReply(names) > roomBytes ? null : names;
  } catch (error) {
    console.error("[shared-exchange] reading the names failed:", error);
    return null;
  }
}

/**
 * The shared tables of which computers keep a copy. Only the mark `true` counts.
 * Null means that the registry has no entry for the app, which says nothing
 * about marks.
 */
async function tablesWithCopy(
  client: DatabaseClient,
  appId: string,
): Promise<AppSyncableTableInfo[] | null> {
  const tables = await loadSharedTables(client, appId);
  return tables && tables.filter((table) => table.offline === true);
}

/** One set of the person, with the person's right in it. */
export interface SetOfPerson {
  readonly id: string;
  readonly writer: SharedEntryWriter;
  /** Set for a group. */
  readonly group?: Omit<AppGroup, "id">;
}

export interface SharedSetsInput extends Pick<
  SharedExchangeInput,
  "appId" | "client" | "roomBytes" | "now"
> {
  /** Every set of the person, which the cloud has read during this request. */
  readonly sets: readonly SetOfPerson[];
  readonly clockOf: (setId: string) => Promise<HLCClock>;
  readonly peopleOf: (setId: string, ids: readonly string[]) => Promise<SharedPeople>;
}

/**
 * Answer a copy that keeps groups. One request carries the changes of all sets
 * under one limit, and one transaction reads the news of all sets. The sets come
 * from `input`, so a set that the request names and the person lacks gets no answer.
 */
export async function answerSharedSets(
  request: unknown,
  input: SharedSetsInput,
): Promise<Exclude<SharedExchangeAnswer, { error: string }>> {
  const { client, appId } = input;
  const everyone = (await tablesWithCopy(client, appId)) ?? [];
  const ofGroups = ((await loadGroupNamespace(client, appId))?.tables ?? []).filter(
    (table) => table.offline === true,
  );
  const tablesOf = (id: string) => (id === EVERYONE_SET_ID ? everyone : ofGroups);
  const sets = input.sets.filter(({ id }) => tablesOf(id).length > 0);
  const member = sets.map(({ id, writer, group }) => ({
    id,
    kind: group ? "group" : "everyone",
    ...(writer.mayDeleteAny ? { mayDeleteAny: true } : {}),
    ...(group ? { group } : {}),
  }));
  const named = (isObject(request) && Array.isArray(request["sets"]) ? request["sets"] : []).filter(
    isObject,
  );
  const asked: {
    readonly part: JsonObject;
    readonly one: Omit<SharedExchangeInput, "roomBytes">;
    readonly answers: SharedAnswer[];
  }[] = [];
  for (const set of sets) {
    const parts = named.filter((part) => part["id"] === set.id);
    if (parts.length !== 1) continue;
    const clock = await input.clockOf(set.id);
    const one = { appId, client, clock, setId: set.id, writer: set.writer, now: input.now };
    asked.push({ part: parts[0]!, one, answers: [] as SharedAnswer[] });
  }

  let { roomBytes } = input;
  let left = SHARED_EXCHANGE_MAX_CHANGES;
  for (const { part, one, answers } of asked) {
    const sent = Array.isArray(part["changes"]) ? (part["changes"] as unknown[]) : [];
    for (const change of sent) {
      if (roomBytes <= 0 || left <= 0) break;
      left -= 1;
      const answer = await judge(change, tablesOf(one.setId), { ...one, roomBytes });
      roomBytes -= bytesInReply(answer);
      answers.push(answer);
    }
  }

  const wall = (input.now ?? Date.now)();
  const room = Math.min(roomBytes, SHARED_EXCHANGE_MAX_NEWS_BYTES);
  const read = await withOccRetry("shared.news", async () => {
    const limits = { entries: SHARED_EXCHANGE_MAX_NEWS, bytes: room };
    const news: NewsOfSet[] = [];
    await client.query("BEGIN");
    try {
      for (const { part, one } of asked) {
        news.push(
          await newsOfSet(part["mark"], tablesOf(one.setId), { ...one, roomBytes }, limits, wall),
        );
      }
      await client.query("COMMIT");
      return { news, left: limits.bytes };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
  roomBytes -= room - read.left;
  const answered: Exclude<SharedExchangeAnswer, { error: string }>["sets"][number][] = [];
  for (const [i, { part, one, answers }] of asked.entries()) {
    const news = read.news[i]!;
    const authors = authorsOfAnswer({ answers, news: news.news });
    const people = news.more
      ? null
      : await readPeople(part["people"], authors, roomBytes, {
          ...one,
          roomBytes,
          people: (ids) => input.peopleOf(one.setId, ids),
        });
    if (people) roomBytes -= bytesInReply(people);
    answered.push({ id: one.setId, answers, ...news, ...(people ? { people } : {}) });
  }
  return { member, sets: answered };
}

// ---- The changes ------------------------------------------------------------

/** The entry that a change names, with each value of its key as its column takes it. */
interface NamedEntry {
  readonly table: AppSyncableTableInfo;
  readonly key: JsonObject;
}

/** A change that has the form of one, with each value as its column takes it. */
interface CheckedChange extends NamedEntry {
  readonly added: boolean;
  readonly values: ReadonlyMap<string, { readonly value: unknown; readonly at: string }>;
}

/** The change has no form that its table could take. */
class InvalidChange extends Error {
  constructor(readonly code: string = INVALID_SHARED_CHANGE) {
    super(code);
  }
}

/** The change names a field that a later version of the app may declare. */
class UnknownField extends Error {}

/** Whether a later version of the app could declare a field of this name. */
const mayDeclare = (table: AppSyncableTableInfo, name: string) =>
  /^[a-z_][a-z0-9_]{0,62}$/.test(name) &&
  !name.startsWith("_starkeep_") &&
  appRowFields(table, [name]).includes(name);

/** The longest HLC that a change may name. The stored entry keeps the text. */
const MAX_HLC_LENGTH = 200;

function checkHlc(at: unknown): string {
  if (typeof at !== "string" || at.length > MAX_HLC_LENGTH) throw new InvalidChange();
  if (!/^[0-9a-f]{12}:[0-9a-f]{4,}:[^:]+$/.test(at)) throw new InvalidChange();
  if (serializeHLC(deserializeHLC(at)) !== at) throw new InvalidChange();
  return at;
}

/** The value of a declared column as the column takes it. */
function valueFor(table: AppSyncableTableInfo, name: string, value: unknown): unknown {
  const checked = checkValue(table.columns.find((c) => c.name === name)!, value);
  if (!checked.ok) throw new InvalidChange();
  return checked.value;
}

function namedEntry(change: unknown, tables: readonly AppSyncableTableInfo[]): NamedEntry {
  if (!isObject(change)) throw new InvalidChange();
  const table = tables.find((t) => t.name === change["table"]);
  if (!table) throw new InvalidChange(NO_SHARED_COPY);
  const { key } = change;
  if (!isObject(key)) throw new InvalidChange();
  const { pkColumns } = table;
  if (Object.keys(key).length !== pkColumns.length) throw new InvalidChange();
  const wholeKey = pkColumns.map((name) => {
    if (!Object.hasOwn(key, name) || key[name] === null) throw new InvalidChange();
    return [name, valueFor(table, name, key[name])] as const;
  });
  return { table, key: Object.fromEntries(wholeKey) };
}

function checkChange(entry: NamedEntry, { fields, added }: JsonObject): CheckedChange {
  const { table } = entry;
  if (!isObject(fields) || typeof added !== "boolean") throw new InvalidChange();
  // The author, the platform's own columns and the key are none of them.
  const known = new Set(appRowFields(table));
  let unknown = false;
  const values = Object.entries(fields).flatMap(([name, field]) => {
    if (!isObject(field)) throw new InvalidChange();
    const at = checkHlc(field["at"]);
    if (!known.has(name)) {
      if (!mayDeclare(table, name)) throw new InvalidChange();
      unknown = true;
      return [];
    }
    if (name !== "deleted_at")
      return [[name, { value: valueFor(table, name, field["value"]), at }] as const];
    const deletes = field["value"] !== null;
    if (deletes && typeof field["value"] !== "string") throw new InvalidChange();
    return [[name, { value: deletes ? at : null, at }] as const];
  });
  // The whole change waits, because its author made it as one.
  if (unknown) throw new UnknownField();
  if (values.length === 0) throw new InvalidChange();
  return { ...entry, added, values: new Map(values) };
}

/** Judge one change in a transaction of its own. It never throws. */
async function judge(
  change: unknown,
  tables: readonly AppSyncableTableInfo[],
  input: SharedExchangeInput,
): Promise<SharedAnswer> {
  const sent = isObject(change) ? change : {};
  const named = {
    table: typeof sent["table"] === "string" ? sent["table"] : "",
    key: isObject(sent["key"]) ? sent["key"] : {},
  };
  let entryKey: NamedEntry | null = null;
  let checked: CheckedChange;
  try {
    entryKey = namedEntry(change, tables);
    checked = checkChange(entryKey, sent);
  } catch (error) {
    // The cloud may get the newer version of the app, as for a person's own rows.
    if (error instanceof UnknownField) return { ...named, result: "later" };
    if (!(error instanceof InvalidChange)) throw error;
    return { ...named, ...(await refuseInvalid(entryKey, error.code, input)) };
  }
  const now = (input.now ?? Date.now)();
  const tooFar = [...checked.values.values()].some(({ at }) => isTooFarAhead(at, now));
  try {
    if (tooFar) {
      // It counts as made on arrival, so its time comes after the entry as it stands.
      // Another member's clock may run a few minutes ahead of this one.
      const entry = await readEntry(checked, input);
      const last = entry ? deserializeHLC(String(entry.row["updated_at"])).wallTime : 0;
      return { ...named, result: "clock", now: Math.max(now, last + 1) };
    }
    return { ...named, ...(await landChange(checked, input)) };
  } catch (error) {
    if (!isValueError(error)) {
      console.error("[shared-exchange] a change could not be judged and goes on waiting:", error);
      return { ...named, result: "later" };
    }
    return { ...named, ...(await refuseInvalid(checked, INVALID_SHARED_CHANGE, input)) };
  }
}

/**
 * Refuse a change that its table cannot take, with the entry as the cloud holds
 * it. The computer drops an entry that the answer lacks.
 */
async function refuseInvalid(
  named: NamedEntry | null,
  code: string,
  input: SharedExchangeInput,
): Promise<Pick<SharedAnswer, "result" | "code" | "entry">> {
  try {
    return { result: "refused", code, entry: named && (await readEntry(named, input)) };
  } catch (error) {
    // A key that no entry can have names none.
    if (isValueError(error)) return { result: "refused", code, entry: null };
    return { result: "later" };
  }
}

/** Whether the database refused a value: one of the wrong type, a missing one, or one above a limit. */
function isValueError(error: unknown): boolean {
  const { code } = error as { code?: unknown };
  return typeof code === "string" && /^(2[23]...|42703|54000)$/.test(code);
}

const runWith = (client: DatabaseClient) => async (compiled: CompiledQuery) =>
  (await client.query(compiled.sql, [...compiled.parameters])) as { rows: Row[] };

async function readEntry(
  { table, key }: NamedEntry,
  { client, appId, setId }: SharedExchangeInput,
): Promise<SharedEntry | null> {
  const query = buildStoredRowRead(ownerScopedCompiler(setId), sharedTableName(appId, table), key);
  const { row } = storedRowOf((await runWith(client)(query)).rows[0]);
  return row === undefined ? null : entryOf(appId, table, row);
}

/** Merge the fields that the person may change into the stored entry, each by its time. */
function landChange(
  change: CheckedChange,
  input: SharedExchangeInput,
): Promise<Pick<SharedAnswer, "result" | "refused" | "code" | "entry">> {
  const { client, appId, setId } = input;
  const qb = ownerScopedCompiler(setId);
  return withOccRetry("shared.judge", async () => {
    await client.query("BEGIN");
    try {
      const { wrote, ...answer } = await judgeStored(change, qb, input);
      await client.query(wrote ? "COMMIT" : "ROLLBACK");
      return { ...answer, entry: answer.entry && entryOf(appId, change.table, answer.entry) };
    } catch (error) {
      // The caller and the retry need the first error, also when the
      // connection is gone and the ROLLBACK fails as well.
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

async function judgeStored(
  { table, key, added, values }: CheckedChange,
  qb: PostgresCompiler,
  { client, appId, writer, clock }: SharedExchangeInput,
): Promise<{
  readonly result: "kept" | "refused";
  readonly refused?: readonly string[];
  readonly code?: string;
  readonly entry: Row | null;
  readonly wrote: boolean;
}> {
  const run = runWith(client);
  const name = sharedTableName(appId, table);
  const stored = storedRowOf((await run(buildStoredRowRead(qb, name, key))).rows[0]);
  const held = stored.row;
  const all = [...values.keys()];
  if (!held && !added) {
    return {
      result: "refused",
      refused: all,
      code: SHARED_ENTRY_MISSING,
      entry: null,
      wrote: false,
    };
  }

  const deletes = (field: string) =>
    field === "deleted_at" && values.get("deleted_at")!.value !== null;
  // Asked for each field, because a rule that changed meanwhile can leave an
  // admin with a deletion that stands beside a change that does not.
  if (!writer.mayWrite) {
    return { result: "refused", refused: all, code: READ_ONLY, entry: held ?? null, wrote: false };
  }
  const mine = !held || held[AUTHOR_COLUMN] === writer.personId;
  let taken = all.filter(
    (field) => mayWriteAnyEntry(table, deletes(field) ? "delete" : "update", writer) || mine,
  );
  let code = taken.length < all.length ? new NotTheAuthor().code : undefined;

  /** The merged entry with these fields, or null when it holds them already. */
  const mergedWith = (fields: readonly string[]) => {
    if (fields.length === 0) return null;
    const latest = fields
      .map((field) => values.get(field)!.at)
      .sort()
      .at(-1)!;
    const sentHlcs = (at: string) =>
      JSON.stringify({
        at,
        rest: "",
        fields: Object.fromEntries(fields.map((field) => [field, values.get(field)!.at])),
      });
    const row = Object.fromEntries(fields.map((field) => [field, values.get(field)!.value]));
    if (!held) {
      const time = clock.receive(deserializeHLC(latest));
      const updatedAt = serializeHLC(time);
      const columns = { ...row, updated_at: updatedAt, [FIELD_HLCS_COLUMN]: sentHlcs(updatedAt) };
      return { time, columns };
    }
    const incoming = { row, updatedAt: latest, fieldHlcs: sentHlcs(latest) };
    const context = { info: table, clock, table: name, ownChange: true };
    const merge = mergeAppRows(storedVersionOf(held), incoming, context);
    if (merge.outcome !== "merged") return null;
    const columns = { ...merge.changes, [FIELD_HLCS_COLUMN]: merge.fieldHlcs };
    return { time: merge.timestamp, columns };
  };

  let merged = mergedWith(taken);
  if (merged && taken.some((field) => !deletes(field))) {
    try {
      requireEntryFits(table, stored.columns, { ...held, ...key, ...merged.columns });
    } catch (error) {
      if (!(error instanceof EntryTooLarge)) throw error;
      code = error.code;
      // A deletion of an entry that the cloud holds never needs room.
      taken = held ? taken.filter(deletes) : [];
      merged = mergedWith(taken);
    }
  }
  const refused = all.filter((field) => !taken.includes(field));
  const entry = merged
    ? await storeSharedEntry(qb, run, {
        appId,
        table,
        key,
        held,
        columns: merged.columns,
        time: merged.time,
        personId: writer.personId,
        // The condition on `updated_at` holds the author that this function read.
        anyAuthor: true,
      })
    : (held ?? null);
  return {
    ...(refused.length > 0
      ? { result: "refused", refused, ...(code === undefined ? {} : { code }) }
      : { result: "kept" }),
    entry,
    wrote: merged !== null,
  };
}

/** A stored entry as it travels. */
function entryOf(appId: string, table: AppSyncableTableInfo, stored: Row): SharedEntry {
  const [whole] = fromPgRows([stored], pgConvertersFor(table.columns));
  const { [FIELD_HLCS_COLUMN]: hlcs, ...row } = whole!;
  const version = { row, updatedAt: String(row["updated_at"]), fieldHlcs: hlcs };
  return { table: table.name, ...travellingVersion(version, table, `${appId}.${table.name}`) };
}

// ---- The news ---------------------------------------------------------------

/**
 * How many entries one query loads. The function has 256 MB of memory, which 500
 * entries at the size limit nearly fill.
 */
const NEWS_AT_ONCE = 100;

/**
 * The entries that the computer lacks by its mark, or null while the registry
 * has no entry for the app. One transaction reads the installed version and the
 * entries, so no entry leaves a table that has just lost its mark for computers.
 */
async function readNews(
  mark: unknown,
  { client, appId, setId, roomBytes, now = Date.now }: SharedExchangeInput,
): Promise<{
  tables: string[];
  data: Record<string, string>;
  news: SharedEntry[];
  mark: string;
  more: boolean;
  /** What the news leaves of `roomBytes`. */
  leftBytes: number;
} | null> {
  const qb = ownerScopedCompiler(setId);
  return withOccRetry("shared.news", async () => {
    await client.query("BEGIN");
    try {
      const tables = await tablesWithCopy(client, appId);
      if (tables === null) {
        await client.query("ROLLBACK");
        return null;
      }
      const wall = now();
      const known = parseMark(mark, wall);
      const next = new Map<string, SharedMark>();
      const news: SharedEntry[] = [];
      const newsRoom = Math.min(roomBytes, SHARED_EXCHANGE_MAX_NEWS_BYTES);
      let room = newsRoom;
      let more = false;
      for (const table of tables) {
        const seen = markOf(known, table.name, table.data ?? FIRST_DATA_ID);
        const limit = SHARED_EXCHANGE_MAX_NEWS - news.length;
        if (more || room <= 0 || limit <= 0) {
          next.set(table.name, seen);
          more = true;
          continue;
        }
        const sent: string[] = [];
        let cut = false;
        for (let ended = false; !ended && !cut; ) {
          let query = qb
            .selectFrom(sharedTableName(appId, table))
            .selectAll()
            .where("updated_at", ">", sent.at(-1) ?? seen.f);
          for (const time of seen.n) {
            const { nodeId } = deserializeHLC(time);
            query = query.where((eb) =>
              eb.or([eb("node_id", "!=", nodeId), eb("updated_at", ">", time)]),
            );
          }
          const count = Math.min(limit - sent.length, NEWS_AT_ONCE);
          const { rows } = await runWith(client)(
            query
              .orderBy("updated_at")
              .limit(count + 1)
              .compile(),
          );
          for (const row of rows.slice(0, count)) {
            const entry = entryOf(appId, table, row);
            const bytes = bytesInReply(entry);
            cut = bytes > room && news.length > 0;
            if (cut) break;
            room -= bytes;
            news.push(entry);
            sent.push(String(entry.row["updated_at"]));
          }
          ended = rows.length <= count;
          cut ||= !ended && sent.length === limit;
        }
        next.set(table.name, nextMark(seen, sent, cut, wall));
        more ||= cut;
      }
      await client.query("COMMIT");
      return {
        tables: tables.map((t) => t.name),
        data: Object.fromEntries(tables.map((t) => [t.name, t.data ?? FIRST_DATA_ID])),
        news,
        mark: serializeMark(next),
        more,
        leftBytes: roomBytes - (newsRoom - room),
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

interface NewsOfSet {
  readonly tables: string[];
  readonly data: Record<string, string>;
  readonly news: SharedEntry[];
  readonly mark: string;
  readonly more: boolean;
}

/** The news of one set, inside the caller's transaction. It takes its share off `limits`. */
async function newsOfSet(
  mark: unknown,
  tables: readonly AppSyncableTableInfo[],
  { client, appId, setId }: SharedExchangeInput,
  limits: { entries: number; bytes: number },
  wall: number,
): Promise<NewsOfSet> {
  const qb = ownerScopedCompiler(setId);
  const known = parseMark(mark, wall);
  const next = new Map<string, SharedMark>();
  const news: SharedEntry[] = [];
  let more = false;
  for (const table of tables) {
    const seen = markOf(known, table.name, table.data ?? FIRST_DATA_ID);
    const limit = limits.entries;
    if (more || limits.bytes <= 0 || limit <= 0) {
      next.set(table.name, seen);
      more = true;
      continue;
    }
    const sent: string[] = [];
    let cut = false;
    for (let ended = false; !ended && !cut; ) {
      let query = qb
        .selectFrom(sharedTableName(appId, table))
        .selectAll()
        .where("updated_at", ">", sent.at(-1) ?? seen.f);
      for (const time of seen.n) {
        const { nodeId } = deserializeHLC(time);
        query = query.where((eb) =>
          eb.or([eb("node_id", "!=", nodeId), eb("updated_at", ">", time)]),
        );
      }
      const count = Math.min(limit - sent.length, NEWS_AT_ONCE);
      const { rows } = await runWith(client)(
        query
          .orderBy("updated_at")
          .limit(count + 1)
          .compile(),
      );
      for (const row of rows.slice(0, count)) {
        const entry = entryOf(appId, table, row);
        const bytes = bytesInReply(entry);
        cut =
          bytes > limits.bytes &&
          (news.length > 0 || limits.bytes < SHARED_EXCHANGE_MAX_NEWS_BYTES);
        if (cut) break;
        limits.bytes -= bytes;
        news.push(entry);
        sent.push(String(entry.row["updated_at"]));
      }
      ended = rows.length <= count;
      cut ||= !ended && sent.length === limit;
    }
    limits.entries -= sent.length;
    next.set(table.name, nextMark(seen, sent, cut, wall));
    more ||= cut;
  }
  return {
    tables: tables.map((t) => t.name),
    data: Object.fromEntries(tables.map((t) => [t.name, t.data ?? FIRST_DATA_ID])),
    news,
    mark: serializeMark(next),
    more,
  };
}
