/**
 * The cloud's half of a sync of shared entries. It judges the changes that a
 * browser's copy sends, and answers what the copy lacks.
 *
 * Nothing here trusts the browser. The person comes from the sign-in, the
 * author from the stored entry, and the tables from the app's installed version.
 * One change that fails holds back no other one.
 */
import {
  AFTER_DELETION,
  AUTHOR_COLUMN,
  FIELD_HLCS_COLUMN,
  INVALID_SHARED_CHANGE,
  NO_SHARED_COPY,
  READ_ONLY,
  SHARED_ENTRY_MISSING,
  SHARED_EXCHANGE_MAX_CHANGES,
  SHARED_EXCHANGE_MAX_NEWS,
  SHARED_EXCHANGE_MAX_NEWS_BYTES,
  FIRST_DATA_ID,
  SHARED_PEOPLE_MAX_ASKED,
  authorsOfAnswer,
  peopleOfGroup,
  deserializeHLC,
  isTooFarAhead,
  serializeHLC,
  type AppGroup,
  type HLCClock,
  type SharedAnswer,
  type SharedEntry,
  type SharedExchangeAnswer,
  type SharedMember,
  type SharedPeople,
} from "@starkeep/protocol-primitives";
import { checkValue, type AppSyncableTableInfo } from "@starkeep/common-data-api";
import {
  EntryTooLarge,
  NotTheAuthor,
  ParentDeleted,
  appRowFields,
  buildStoredRowRead,
  buildStoredRowsRead,
  hlcOfEachField,
  mayWriteAnyEntry,
  mergeAppRows,
  requireEntryFits,
  storedRowKey,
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
import { sharedTableName } from "./store-entry.js";
import { loadTablesOfSets } from "./namespace.js";
import { markOf, nextMark, parseMark, serializeMark, type SharedMark } from "./shared-mark.js";
import { storeWholeAction } from "./whole-action.js";

/** One set of the person, with what the person may do in it. */
export interface SetOfPerson {
  readonly id: string;
  readonly writer: SharedEntryWriter;
  /** The group that the set is. All users of the app have none. */
  readonly group?: AppGroup;
}

export interface SharedExchangeInput {
  readonly appId: string;
  /**
   * Reads every set of the person, before the judgment. A set that the request
   * names and this list lacks gets no answer. `groups` is false for an app whose
   * browsers keep no entry of a group.
   */
  readonly setsOf: (groups: boolean) => Promise<readonly SetOfPerson[]>;
  /** A connection of the app's role. */
  readonly client: DatabaseClient;
  /** The clock of a set. Only a change needs it. */
  readonly clockOf: (setId: string) => Promise<HLCClock>;
  /** How many bytes of the function's reply the answers and the news may take. Changes without room go on waiting. */
  readonly roomBytes: number;
  /** Reads the names that the app may show in these sets, with those of the people `ids`. */
  readonly peopleOf?: (
    sets: readonly SetOfPerson[],
    ids: readonly string[],
  ) => Promise<SharedPeople>;
  /** Gets the files that went along with a deletion in the set, after the commit. */
  readonly filesGone?: (setId: string, ids: readonly string[]) => void;
  readonly now?: () => number;
}

/** What the judgment of a change needs to know about its set. */
interface JudgedSet extends Pick<SharedExchangeInput, "appId" | "client" | "now" | "filesGone"> {
  readonly setId: string;
  /** The tables of which browsers keep a copy. A change names one of them. */
  readonly tables: readonly AppSyncableTableInfo[];
  /** Every table of the set. A deletion also reaches those without a copy. */
  readonly allTables: readonly AppSyncableTableInfo[];
  readonly writer: SharedEntryWriter;
  readonly clock: HLCClock;
}

type Row = Record<string, unknown>;
type JsonObject = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The answer about the sets of the person. */
type SetsAnswer = Exclude<SharedExchangeAnswer, { error: string }>;

/**
 * Answer the field `shared` of a sync request. All sets share one limit of
 * changes, one limit of news and the room of the reply. It throws when the
 * database fails, and the copy then keeps everything as it is.
 */
export async function answerSharedExchange(
  request: unknown,
  input: SharedExchangeInput,
): Promise<SetsAnswer> {
  const { client, appId, clockOf, now } = input;
  const all = await loadTablesOfSets(client, appId);
  const tables = all && withCopy(all);
  // Without an entry in the registry, nobody knows which copies may go.
  const own = await input.setsOf(tables === null || tables.groups.length > 0);
  const sent = isObject(request) && Array.isArray(request["sets"]) ? request["sets"] : [];
  const parts = sent.filter(isObject);
  const asked = own.flatMap((set) => {
    const named = parts.filter((part) => part["id"] === set.id);
    // A set that comes twice has two marks, and nobody knows which one is true.
    if (named.length !== 1) return [];
    const { changes, mark } = named[0]!;
    const list = Array.isArray(changes) ? (changes as unknown[]) : [];
    return [{ set, changes: list, mark, answers: [] as SharedAnswer[] }];
  });
  const member = own.map(
    ({ id, group, writer: { mayDeleteAny } }): SharedMember =>
      group
        ? { kind: "group", ...group }
        : { id, kind: "everyone", ...(mayDeleteAny ? { mayDeleteAny } : {}) },
  );
  // A set without its part ends no copy and no waiting change.
  const nothing = { member, sets: [] };
  const noTables = { member: [], sets: [] };
  if (all === null || tables === null) return nothing;
  if (isEmpty(tables)) return noTables;
  if (asked.length === 0) return nothing;

  let { roomBytes } = input;
  // The copy sends the rest again: no answer names it, and the news says `more` without room.
  let left = SHARED_EXCHANGE_MAX_CHANGES;
  for (const { set, changes, answers } of asked) {
    if (changes.length === 0 || roomBytes <= 0 || left <= 0) continue;
    const judged = {
      appId,
      client,
      now,
      setId: set.id,
      tables: tablesOf(set, tables),
      allTables: tablesOf(set, all),
      writer: set.writer,
      clock: await clockOf(set.id),
      ...(input.filesGone ? { filesGone: input.filesGone } : {}),
    };
    for (const change of changes.slice(0, left)) {
      if (roomBytes <= 0) break;
      const answer = await judge(change, judged);
      roomBytes -= bytesInReply(answer);
      answers.push(answer);
    }
    left -= answers.length;
  }
  const read = await readNews(
    asked.map(({ set, mark }) => ({ set, mark })),
    { ...input, roomBytes },
  );
  if (read === null) return nothing;
  if (read.noTables) return noTables;
  const sets = asked.map(({ set, answers }, i) => ({ id: set.id, answers, ...read.sets[i]! }));
  // A cut answer leaves the names to the last one, so a first load reads them once.
  const people = sets.some(({ more }) => more)
    ? null
    : await readPeople(
        isObject(request) ? request["people"] : undefined,
        [
          ...sets.flatMap(authorsOfAnswer),
          ...own.flatMap(({ group }) => (group ? peopleOfGroup(group) : [])),
        ],
        read.leftBytes,
        input.peopleOf && ((ids) => input.peopleOf!(own, ids)),
      );
  return { member, sets, ...(people ? { people } : {}) };
}

/**
 * The names, or null without a question, without room and after a failure. The
 * entries matter more, and the copy asks again at its next sync.
 */
async function readPeople(
  asked: unknown,
  /** The people whom the answer itself names, so that no name needs a second request. */
  named: readonly string[],
  roomBytes: number,
  read: ((ids: readonly string[]) => Promise<SharedPeople>) | undefined,
): Promise<SharedPeople | null> {
  if (!read || !isObject(asked) || roomBytes <= 0) return null;
  const ids = Array.isArray(asked["ids"]) ? (asked["ids"] as unknown[]) : [];
  const texts = [...ids.filter((id) => typeof id === "string"), ...named];
  try {
    const names = await read([...new Set(texts)].slice(0, SHARED_PEOPLE_MAX_ASKED));
    return bytesInReply(names) > roomBytes ? null : names;
  } catch (error) {
    console.error("[shared-exchange] reading the names failed:", error);
    return null;
  }
}

type TablesOfSets = NonNullable<Awaited<ReturnType<typeof loadTablesOfSets>>>;

/** The shared tables of which browsers keep a copy. Only the mark `true` counts. */
function withCopy({ everyone, groups }: TablesOfSets): TablesOfSets {
  const marked = (of: AppSyncableTableInfo[]) => of.filter((table) => table.offline === true);
  return { everyone: marked(everyone), groups: marked(groups) };
}

const isEmpty = ({ everyone, groups }: TablesOfSets) => everyone.length + groups.length === 0;

/** A group holds no entry of all users, and the reverse. */
const tablesOf = ({ group }: SetOfPerson, tables: TablesOfSets) =>
  group ? tables.groups : tables.everyone;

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
    // The cloud alone numbers the entries.
    if (name === table.numberedBy) return [];
    if (name !== "deleted_at")
      return [[name, { value: valueFor(table, name, field["value"]), at }] as const];
    const deletes = field["value"] !== null;
    if (deletes && typeof field["value"] !== "string") throw new InvalidChange();
    return [[name, { value: deletes ? at : null, at }] as const];
  });
  // The whole change waits, because its author made it as one.
  if (unknown) throw new UnknownField();
  if (Object.keys(fields).length === 0) throw new InvalidChange();
  return { ...entry, added, values: new Map(values) };
}

/** Judge one change in a transaction of its own. It never throws. */
async function judge(change: unknown, input: JudgedSet): Promise<SharedAnswer> {
  const sent = isObject(change) ? change : {};
  const named = {
    table: typeof sent["table"] === "string" ? sent["table"] : "",
    key: isObject(sent["key"]) ? sent["key"] : {},
  };
  let entryKey: NamedEntry | null = null;
  let checked: CheckedChange;
  try {
    entryKey = namedEntry(change, input.tables);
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
 * it. The copy drops an entry that the answer lacks.
 */
async function refuseInvalid(
  named: NamedEntry | null,
  code: string,
  input: JudgedSet,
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
  { client, appId, setId }: JudgedSet,
): Promise<SharedEntry | null> {
  const query = buildStoredRowRead(ownerScopedCompiler(setId), sharedTableName(appId, table), key);
  const { row } = storedRowOf((await runWith(client)(query)).rows[0]);
  return row === undefined ? null : entryOf(appId, table, row);
}

/** Merge the fields that the person may change into the stored entry, each by its time. */
async function landChange(
  change: CheckedChange,
  input: JudgedSet,
): Promise<Pick<SharedAnswer, "result" | "refused" | "code" | "entry">> {
  const { client, appId, setId } = input;
  const qb = ownerScopedCompiler(setId);
  for (;;) {
    const judged = await withOccRetry("shared.judge", async () => {
      await client.query("BEGIN");
      try {
        const judgment = await judgeStored(change, qb, input);
        await client.query(judgment.wrote ? "COMMIT" : "ROLLBACK");
        return judgment;
      } catch (error) {
        // The caller and the retry need the first error, also when the
        // connection is gone and the ROLLBACK fails as well.
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    });
    const { wrote: _wrote, partsLeft, files = [], ...answer } = judged;
    if (files.length > 0) input.filesGone?.(setId, files);
    if (partsLeft) continue;
    return { ...answer, entry: answer.entry && entryOf(appId, change.table, answer.entry) };
  }
}

interface Judgment {
  readonly result: "kept" | "refused";
  readonly refused?: readonly string[];
  readonly code?: string;
  readonly entry: Row | null;
  readonly wrote: boolean;
  /** Whether the same change has to be judged again, because parts are left. */
  readonly partsLeft?: boolean;
  /** The files that went along. */
  readonly files?: readonly string[];
}

async function judgeStored(
  { table, key, added, values }: CheckedChange,
  qb: PostgresCompiler,
  { client, appId, allTables, writer, clock }: JudgedSet,
): Promise<Judgment> {
  const run = runWith(client);
  const name = sharedTableName(appId, table);
  const stored = storedRowOf((await run(buildStoredRowRead(qb, name, key))).rows[0]);
  const held = stored.row;
  const all = [...values.keys()];
  const times = held ? hlcOfEachField(storedVersionOf(held), table, name) : null;
  // A field with the stored time arrives again: the cloud had taken it, and its
  // answer got lost. No rule of today refuses it, and nothing writes it again.
  const fresh = all.filter((field) => values.get(field)!.at !== times?.get(field));
  if (held && fresh.length === 0) return { result: "kept", entry: held, wrote: false };
  const refusal = !writer.mayWrite ? READ_ONLY : !held && !added ? SHARED_ENTRY_MISSING : null;
  if (refusal !== null) {
    return { result: "refused", refused: fresh, code: refusal, entry: held ?? null, wrote: false };
  }

  const deletes = (field: string) =>
    field === "deleted_at" && values.get("deleted_at")!.value !== null;
  // Asked for each field, because a rule that changed meanwhile can leave an
  // admin with a deletion that stands beside a change that does not.
  const mine = !held || held[AUTHOR_COLUMN] === writer.personId;
  let taken = fresh.filter(
    (field) => mayWriteAnyEntry(table, deletes(field) ? "delete" : "update", writer) || mine,
  );
  let code = taken.length < fresh.length ? new NotTheAuthor().code : undefined;
  // Somebody adds the entry again, with the same key, after its deletion.
  const returns = (field: string) =>
    field === "deleted_at" && !deletes(field) && values.get(field)!.at > times!.get(field)!;
  // The person hears that any other change came too late for a deleted entry.
  if (held && times && held["deleted_at"] !== null && !all.some((f) => deletes(f) || returns(f))) {
    if (taken.length > 0) code ??= AFTER_DELETION;
    taken = [];
  }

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
  const refused = fresh.filter((field) => !taken.includes(field));
  let entry: Row | null = held ?? null;
  let files: readonly string[] = [];
  if (merged) {
    const change = {
      appId,
      table,
      key,
      held,
      columns: merged.columns,
      time: merged.time,
      personId: writer.personId,
      // The condition on `updated_at` holds the author that this function read.
      anyAuthor: true,
    };
    try {
      const stored = await storeWholeAction(qb, run, change, { tables: allTables, clock });
      files = stored.files;
      if (stored.entry === null) {
        return { result: "kept", entry, wrote: true, partsLeft: true, files };
      }
      entry = stored.entry;
    } catch (error) {
      if (!(error instanceof ParentDeleted)) throw error;
      return { result: "refused", refused: fresh, code: error.code, entry, wrote: false };
    }
  }
  return {
    ...(refused.length > 0
      ? { result: "refused", refused, ...(code === undefined ? {} : { code }) }
      : { result: "kept" }),
    entry,
    wrote: merged !== null,
    files,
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

/** What one answer may still hold. The sets and the tables of one request share it. */
interface NewsRoom {
  bytes: number;
  entries: number;
}

type NewsOfSet = Pick<SetsAnswer["sets"][number], "tables" | "data" | "news" | "mark" | "more">;

/**
 * The entries that the copy lacks by the mark of each set, or null while the
 * registry has no entry for the app. One transaction reads the installed version
 * and the entries, so no entry leaves a table that has just lost its mark. Aurora
 * DSQL answers every read of a transaction from one moment, so an entry that changes
 * between two reads comes as it was, and the next exchange brings the change.
 */
async function readNews(
  sets: readonly { readonly set: SetOfPerson; readonly mark: unknown }[],
  { client, appId, roomBytes, now = Date.now }: SharedExchangeInput,
): Promise<{
  readonly sets: readonly NewsOfSet[];
  readonly noTables: boolean;
  /** What the news leaves of `roomBytes`. */
  readonly leftBytes: number;
} | null> {
  return withOccRetry("shared.news", async () => {
    await client.query("BEGIN");
    try {
      const all = await loadTablesOfSets(client, appId);
      if (all === null) {
        await client.query("ROLLBACK");
        return null;
      }
      const tables = withCopy(all);
      const bytes = Math.min(roomBytes, SHARED_EXCHANGE_MAX_NEWS_BYTES);
      const room: NewsRoom = { bytes, entries: SHARED_EXCHANGE_MAX_NEWS };
      const wall = now();
      const news: NewsOfSet[] = [];
      for (const { set, mark } of sets) {
        const from = { id: set.id, mark };
        news.push(await newsOfSet(from, tablesOf(set, tables), room, { client, appId, wall }));
      }
      await client.query("COMMIT");
      const leftBytes = roomBytes - (bytes - room.bytes);
      return { sets: news, noTables: isEmpty(tables), leftBytes };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

/**
 * The next `count` entries of a table in the order of their times, and whether no
 * more follow. The first read takes the times and the keys from the index of the
 * news alone (`indexNews` of the installer). In a small table, Aurora DSQL answers
 * a read of whole entries by the time with a read of every entry of the set.
 */
async function newsPage(
  table: AppSyncableTableInfo,
  { after, seen }: { readonly after: string; readonly seen: readonly string[] },
  count: number,
  { client, appId, qb }: { client: DatabaseClient; appId: string; qb: PostgresCompiler },
): Promise<{ readonly rows: readonly Row[]; readonly ended: boolean }> {
  const run = runWith(client);
  const name = sharedTableName(appId, table);
  const { pkColumns } = table;
  let times = qb
    .selectFrom(name)
    .select([...pkColumns, "updated_at"])
    .where("updated_at", ">", after);
  for (const time of seen) {
    const { nodeId } = deserializeHLC(time);
    times = times.where((eb) => eb.or([eb("node_id", "!=", nodeId), eb("updated_at", ">", time)]));
  }
  const found = await run(
    times
      .orderBy("updated_at")
      .limit(count + 1)
      .compile(),
  );
  const keys = found.rows.slice(0, count);
  const ended = found.rows.length <= count;
  if (keys.length === 0) return { rows: [], ended };
  const keyOf = (row: Row) => storedRowKey(appId, table.name, pkColumns, row);
  const stored = await run(buildStoredRowsRead(qb, name, table, keys, "all"));
  const byKey = new Map(stored.rows.map((row) => [keyOf(row), row]));
  const rows = keys.map((key) => {
    const row = byKey.get(keyOf(key));
    // The mark would pass over an entry that the answer lacks.
    if (row?.["updated_at"] !== key["updated_at"]) {
      throw new Error(`two reads of ${name} in one transaction differ`);
    }
    return row!;
  });
  return { rows, ended };
}

async function newsOfSet(
  { id, mark }: { readonly id: string; readonly mark: unknown },
  tables: readonly AppSyncableTableInfo[],
  room: NewsRoom,
  { client, appId, wall }: { client: DatabaseClient; appId: string; wall: number },
): Promise<NewsOfSet> {
  const qb = ownerScopedCompiler(id);
  const known = parseMark(mark, wall);
  const next = new Map<string, SharedMark>();
  const news: SharedEntry[] = [];
  let more = false;
  for (const table of tables) {
    const seen = markOf(known, table.name, table.data ?? FIRST_DATA_ID);
    const limit = room.entries;
    if (more || room.bytes <= 0 || limit <= 0) {
      next.set(table.name, seen);
      more = true;
      continue;
    }
    const sent: string[] = [];
    let cut = false;
    for (let ended = false; !ended && !cut; ) {
      const count = Math.min(limit - sent.length, NEWS_AT_ONCE);
      const from = { after: sent.at(-1) ?? seen.f, seen: seen.n };
      const { rows, ended: last } = await newsPage(table, from, count, { client, appId, qb });
      for (const row of rows) {
        const entry = entryOf(appId, table, row);
        const bytes = bytesInReply(entry);
        // One large entry travels alone, and never beside the news of another set.
        cut = bytes > room.bytes && room.entries < SHARED_EXCHANGE_MAX_NEWS;
        if (cut) break;
        room.bytes -= bytes;
        room.entries -= 1;
        news.push(entry);
        sent.push(String(entry.row["updated_at"]));
      }
      ended = last;
      cut ||= !ended && sent.length === limit;
    }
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
