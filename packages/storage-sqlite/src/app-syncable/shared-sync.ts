/**
 * The computer's half of a sync of shared entries (STA-463). It sends the
 * waiting changes, and lays the cloud's answer over the copy.
 *
 * A waiting change ends only by an answer that names it. The app may write while
 * a request is under way, so an answer ends no change that came after it.
 */
import {
  AUTHOR_COLUMN,
  COPY_SET_COLUMN,
  COPY_WAITING_COLUMN,
  EVERYONE_SET_ID,
  FIELD_HLCS_COLUMN,
  FIRST_DATA_ID,
  INVALID_SHARED_CHANGE,
  SHARED_ENTRY_MISSING,
  SHARED_EXCHANGE_MAX_CHANGES,
  authorsOfAnswer,
  deserializeHLC,
  isTooFarAhead,
  serializeHLC,
  utf8Encode,
  type AppGroup,
  type HLCClock,
  type SharedAnswer,
  type SharedChange,
  type SharedEntry,
  type SharedExchangeAnswer,
  type SharedExchangeRequest,
} from "@starkeep/protocol-primitives";
import type { AppSyncableTableInfo } from "@starkeep/common-data-api";
import {
  appRowFields,
  fieldHlcsOf,
  hlcOfEachField,
  keyedWhereFor,
  storedVersionOf,
  type RawDatabase,
} from "@starkeep/storage-adapter";
import { compiler as qb } from "../query-builder.js";
import { booleanColumnNames, fromSqliteRows } from "../row-values.js";
import { getAppSyncableNamespace } from "./namespace.js";
import {
  readHeldEntry,
  readWaiting,
  storeHeldEntry,
  writeWaiting,
  type HeldEntry,
  type WaitingChanges,
} from "./apply-shared.js";
import { noteAuthors, peopleToAsk, takePeople } from "./shared-people.js";
import {
  addSharedRefusal,
  copiedSets,
  copiedTables,
  emptyLog,
  endDeletedEntries,
  endSharedCopy,
  keepOnlyTables,
  readSharedCopy,
  removeSharedCopies,
  run,
  runAll,
  sharedCopyTableName,
  startSharedCopy,
  storeCopiedGroups,
  updateSharedCopy,
  whole,
  type SharedCopyOwner,
} from "./shared-copy.js";

/**
 * How many bytes of changes one request holds at most. One change always fits.
 * The cloud's function receives at most twice as many, because it escapes
 * quotation marks, and that stays below `MAX_REQUEST_BYTES` of the sync engine.
 */
const MAX_CHANGE_BYTES = 1024 * 1024;

/** What a request sent, which its answer needs again. */
export interface SentSharedRequest {
  /** The copy that sent it. An answer to an earlier copy changes nothing. */
  readonly copyId: string;
  /** What the request said that the copy has. */
  readonly mark: string | null;
  readonly changes: readonly SharedChange[];
  /** Whether more changes waited than the request holds. */
  readonly rest: boolean;
  /** Whether the request asked for the names of the people. */
  readonly people: boolean;
  /** The entries whose changes the cloud has put off in this sync. An answer adds its own. */
  readonly tried: Set<string>;
}

/**
 * The part of a sync request about the person's copy, or null for an app that
 * wants no copy here, and for another person than the owner of the copy.
 */
export function buildSharedRequest(
  db: RawDatabase,
  owner: SharedCopyOwner,
  { now = Date.now(), tried = new Set() }: { now?: number; tried?: Set<string> } = {},
): { readonly request: SharedExchangeRequest; readonly sent: SentSharedRequest } | null {
  const { appId, setId, personId } = owner;
  let copy = readSharedCopy(db, appId, setId);
  // An uninstalled app keeps its copy and what waits. `rescan()` cannot
  // wait for a sync under way, so a request can still come here.
  if (getAppSyncableNamespace(db, appId) === null) return null;
  const tables = copiedTables(db, appId);
  if (tables.length === 0) {
    // An update of the app took the last mark away.
    if (copy) removeSharedCopies(db, appId);
    emptyLog(db);
    return null;
  }
  if (copy === null) {
    startSharedCopy(db, owner);
    copy = readSharedCopy(db, appId, setId)!;
  }
  if (copy.personId !== personId) return null;
  const { mark, copyId } = copy;
  const { changes, rest } = waitingChanges(db, owner, tables, tried);
  const people = peopleToAsk(db, owner, copy, now);
  return {
    request: { sets: [{ id: setId, mark, changes, ...(people ? { people } : {}) }] },
    sent: { copyId, mark, changes, rest, people: people !== null, tried },
  };
}

/**
 * The changes that wait longest, as many as one request holds. Those that the
 * cloud put off in this sync come after the others, or they would hold back every
 * later change until the cloud takes them.
 */
function waitingChanges(
  db: RawDatabase,
  { appId, setId }: SharedCopyOwner,
  tables: readonly AppSyncableTableInfo[],
  tried: ReadonlySet<string>,
): Pick<SentSharedRequest, "changes" | "rest"> {
  return firstOf(waitingOfSet(db, { appId, setId }, tables, tried));
}

interface Waiting {
  readonly setId: string;
  readonly change: SharedChange;
  /** When the entry changed last. */
  readonly last: string;
  /** Whether the cloud put the change off in this sync. */
  readonly tried: boolean;
}

function waitingOfSet(
  db: RawDatabase,
  { appId, setId }: Omit<SharedCopyOwner, "personId">,
  tables: readonly AppSyncableTableInfo[],
  tried: ReadonlySet<string>,
): Waiting[] {
  return tables.flatMap((table) => {
    const query = qb
      .selectFrom(sharedCopyTableName(appId, table.name))
      .selectAll()
      .where(COPY_SET_COLUMN, "=", setId)
      .where(COPY_WAITING_COLUMN, "is not", null)
      .compile();
    return fromSqliteRows(runAll(db, query), booleanColumnNames(table.columns)).map((row) => {
      const { added, fields } = readWaiting(row[COPY_WAITING_COLUMN]);
      const change: SharedChange = {
        table: table.name,
        key: keyedWhereFor(row, table.pkColumns)!,
        added,
        fields: Object.fromEntries(
          [...fields].map(([name, at]) => [name, { value: row[name] ?? null, at }]),
        ),
      };
      const last = [...fields.values()].sort().at(-1)!;
      return { setId, change, last, tried: tried.has(triedText(setId, table, change.key)) };
    });
  });
}

/** The changes that go first, over all sets that the list names. */
function firstOf(waiting: Waiting[]): {
  readonly changes: readonly SharedChange[];
  readonly rest: boolean;
  readonly setIds: readonly string[];
} {
  waiting.sort((a, b) => {
    if (a.tried !== b.tried) return a.tried ? 1 : -1;
    return a.last < b.last ? -1 : a.last > b.last ? 1 : 0;
  });
  const changes: SharedChange[] = [];
  let bytes = 0;
  for (const { change } of waiting.slice(0, SHARED_EXCHANGE_MAX_CHANGES)) {
    bytes += utf8Encode(JSON.stringify(change)).length;
    if (bytes > MAX_CHANGE_BYTES && changes.length > 0) break;
    changes.push(change);
  }
  return {
    changes,
    rest: changes.length < waiting.length,
    setIds: waiting.slice(0, changes.length).map(({ setId }) => setId),
  };
}

export interface SharedAnswerOutcome {
  /** Whether an entry or the list of refused changes differs from before. */
  readonly changed: boolean;
  /** Whether the answer judged a change or brought an entry, or a later answer overtook it. */
  readonly moved: boolean;
  /**
   * Whether another request sends or fetches some of what waited when this one
   * was built. A later change starts a sync of its own, so an app that changes
   * a few entries without a pause keeps no sync going. A clock too far ahead,
   * more changes than one request holds, and a change that the cloud puts off
   * each keep it going until the app pauses.
   */
  readonly more: boolean;
  /** Set for an answer that tells this copy nothing, so nobody knows what the copy lacks. */
  readonly unanswered?: true;
}

const NOTHING: SharedAnswerOutcome = {
  changed: false,
  moved: false,
  more: false,
  unanswered: true,
};
/** The next request goes on from what the other answer brought. */
const OVERTAKEN: SharedAnswerOutcome = { changed: false, moved: true, more: true };

/**
 * Lay an answer over the copy, whole or not at all. An answer for another copy
 * or for an app that was uninstalled meanwhile, one that a later answer overtook,
 * and one that says that the cloud failed, change nothing.
 */
export function takeSharedAnswer(
  db: RawDatabase,
  owner: SharedCopyOwner,
  sent: SentSharedRequest,
  answer: SharedExchangeAnswer,
  clock: HLCClock,
  now = Date.now(),
): SharedAnswerOutcome {
  if ("error" in answer) return NOTHING;
  const outcome = layAnswer(db, owner, sent, answer, clock, now);
  // It does nothing unless something left, now or before an attempt that failed.
  emptyLog(db);
  return outcome;
}

/** {@link takeSharedAnswer} without the log, which no transaction can empty. */
function layAnswer(
  db: RawDatabase,
  owner: SharedCopyOwner,
  sent: SentSharedRequest,
  answer: Exclude<SharedExchangeAnswer, { error: string }>,
  clock: HLCClock,
  now: number,
): SharedAnswerOutcome {
  const { appId, setId, personId } = owner;
  return whole(db, (): SharedAnswerOutcome => {
    const copy = readSharedCopy(db, appId, setId);
    if (copy?.copyId !== sent.copyId || copy.personId !== personId) return NOTHING;
    if (getAppSyncableNamespace(db, appId) === null) return NOTHING;
    // Another sync of this copy has got a later answer meanwhile, as after a quick
    // reinstall. This one would put older entries over newer ones for good. A mark
    // of null asks for every entry again, so nothing is lost then.
    if (copy.mark !== null && copy.mark !== sent.mark) return OVERTAKEN;
    const member = answer.member.find(({ id }) => id === setId);
    if (member === undefined) {
      endSharedCopy(db, appId, setId);
      return { changed: true, moved: false, more: false };
    }
    const mayDeleteAny = member.mayDeleteAny === true;
    if (mayDeleteAny !== copy.mayDeleteAny) updateSharedCopy(db, appId, setId, { mayDeleteAny });
    const part = answer.sets.find(({ id }) => id === setId);
    if (part === undefined) return NOTHING;

    const tables = new Map(
      copiedTables(db, appId, setId)
        .filter(({ name }) => part.tables.includes(name))
        .map((table) => [table.name, table]),
    );
    keepOnlyTables(db, appId, setId, [...tables.keys()]);
    // The mark alone would not do: an update of the app on this computer clears it.
    // An older cloud names no data, so its answer says nothing about a deletion.
    const { data = copy.data } = part;
    const deleted = [...tables.keys()].filter(
      (name) => (data[name] ?? FIRST_DATA_ID) !== (copy.data[name] ?? FIRST_DATA_ID),
    );
    for (const name of deleted) endDeletedEntries(db, appId, setId, name);
    const take = new AnswerTaker(db, owner, sent, clock, copy.lastGivenTime);
    for (const one of part.answers) {
      const table = tables.get(one.table);
      if (table) take.answer(table, one);
    }
    for (const entry of part.news) {
      const table = tables.get(entry.table);
      if (table) take.news(table, entry);
    }
    const newAuthor = noteAuthors(db, owner, authorsOfAnswer(part));
    const named = part.people !== undefined && takePeople(db, owner, part.people, now);
    const names = [...tables.keys()];
    updateSharedCopy(db, appId, setId, {
      // An update of the app since the request asks for every entry again.
      mark: copy.mark === sent.mark ? part.mark : copy.mark,
      notAllowed: false,
      lastGivenTime: take.lastGivenTime,
      // An app shows what has arrived, and hears of the rest.
      loaded: names,
      data: Object.fromEntries(names.flatMap((name) => (data[name] ? [[name, data[name]]] : []))),
    });
    return {
      changed:
        take.changed ||
        named ||
        deleted.length > 0 ||
        names.length !== copy.loaded.length ||
        copy.notAllowed,
      // Each waiting change gets one try in a sync, also when the cloud puts off all
      // changes of this request.
      moved: take.moved || part.news.length > 0 || (take.triedMore && (sent.rest || part.more)),
      // A new author's name comes in the same sync, unless the cloud could not send it.
      more: part.more || sent.rest || take.putOff || (newAuthor && !sent.people),
    };
  });
}

// ---- All sets of a person in one request -------------------------------------------

/** What a request about several sets sent: the part of each set. */
export type SentSharedSets = ReadonlyMap<string, SentSharedRequest>;

type PersonOfApp = Omit<SharedCopyOwner, "setId">;

/**
 * The part of a sync request about every set of the person. The changes of all
 * sets share the limits of one request, and the ones that wait longest go first.
 */
export function buildSharedSetsRequest(
  db: RawDatabase,
  { appId, personId }: PersonOfApp,
  { now = Date.now(), tried = new Set() }: { now?: number; tried?: Set<string> } = {},
): { readonly request: SharedExchangeRequest; readonly sent: SentSharedSets } | null {
  if (getAppSyncableNamespace(db, appId) === null) return null;
  if (copiedTables(db, appId).length === 0) return null;
  const everyone = copiedTables(db, appId, EVERYONE_SET_ID).length > 0;
  if (everyone && readSharedCopy(db, appId, EVERYONE_SET_ID) === null) {
    startSharedCopy(db, { appId, setId: EVERYONE_SET_ID, personId });
  }
  const setIds = copiedSets(db, appId, personId);
  const first = firstOf(
    setIds.flatMap((setId) =>
      waitingOfSet(db, { appId, setId }, copiedTables(db, appId, setId), tried),
    ),
  );
  const sent = new Map<string, SentSharedRequest>();
  const sets = setIds.map((setId) => {
    const copy = readSharedCopy(db, appId, setId)!;
    const changes = first.changes.filter((_, i) => first.setIds[i] === setId);
    const people = peopleToAsk(db, { appId, setId }, copy, now);
    const { mark, copyId } = copy;
    sent.set(setId, { copyId, mark, changes, rest: first.rest, people: people !== null, tried });
    return { id: setId, mark, changes, ...(people ? { people } : {}) };
  });
  return { request: { sets, groups: true }, sent };
}

/** Lay an answer about every set over the copies, whole or not at all. */
export function takeSharedSetsAnswer(
  db: RawDatabase,
  { appId, personId }: PersonOfApp,
  sent: SentSharedSets,
  answer: SharedExchangeAnswer,
  clock: HLCClock,
  now = Date.now(),
): SharedAnswerOutcome {
  if ("error" in answer) return NOTHING;
  const outcome = whole(db, () => {
    const outcomes = [...sent].map(([setId, part]) =>
      layAnswer(db, { appId, setId, personId }, part, answer, clock, now),
    );
    const groups = answer.member.flatMap(({ id, group }): AppGroup[] =>
      group ? [{ id, ...group }] : [],
    );
    const other = storeCopiedGroups(db, { appId, personId }, groups);
    // A set that the request did not name has no part, so the same sync asks again.
    const fresh = groups.filter(({ id }) => readSharedCopy(db, appId, id) === null);
    for (const { id } of fresh) startSharedCopy(db, { appId, setId: id, personId });
    return {
      changed: other || outcomes.some(({ changed }) => changed),
      moved: fresh.length > 0 || outcomes.some(({ moved }) => moved),
      more: fresh.length > 0 || outcomes.some(({ more }) => more),
      ...(outcomes.some(({ unanswered }) => unanswered) ? { unanswered: true as const } : {}),
    };
  });
  emptyLog(db);
  return outcome;
}

/** The cloud refused the app to the person, so the copies of all its sets leave the computer. */
export function takeSharedRefusal(db: RawDatabase, owner: SharedCopyOwner): boolean {
  if (copiedTables(db, owner.appId).length === 0) return false;
  if (readSharedCopy(db, owner.appId, owner.setId)?.notAllowed) return false;
  removeSharedCopies(db, owner.appId, owner);
  emptyLog(db);
  return true;
}

const keyText = (table: AppSyncableTableInfo, key: Readonly<Record<string, unknown>>) =>
  JSON.stringify([table.name, ...table.pkColumns.map((column) => key[column])]);

/** The name of an entry among those that the cloud put off. Two sets can hold one key. */
const triedText = (setId: string, ...entry: Parameters<typeof keyText>) =>
  `${setId} ${keyText(...entry)}`;

class AnswerTaker {
  changed = false;
  moved = false;
  /** Whether a change of the request goes on waiting. */
  putOff = false;
  /** Whether the cloud put a change off that it had not put off before in this sync. */
  triedMore = false;

  constructor(
    private readonly db: RawDatabase,
    private readonly owner: SharedCopyOwner,
    private readonly sent: SentSharedRequest,
    private readonly clock: HLCClock,
    /** The last time that a change with a clock too far ahead got. */
    public lastGivenTime: string | null,
  ) {}

  /** What one change of the request became. */
  answer(table: AppSyncableTableInfo, answer: SharedAnswer): void {
    const text = keyText(table, answer.key);
    const change = this.sent.changes.find(
      (one) => one.table === table.name && keyText(table, one.key) === text,
    );
    if (change === undefined) return;
    const held = this.read(table, change.key);
    const waited = (name: string) => held.waiting.fields.has(name);
    // An earlier answer ended the change, so this one tells nothing new.
    if (!Object.keys(change.fields).some(waited)) return;
    if (answer.result === "clock" && typeof answer.now === "number") {
      this.moved = this.putOff = true;
      return this.giveTimes(table, change, held, answer.now);
    }
    // `later`, and a result that this version does not know, leave the change waiting.
    if (answer.result !== "kept" && answer.result !== "refused") {
      this.putOff = true;
      const name = triedText(this.owner.setId, table, change.key);
      this.triedMore ||= !this.sent.tried.has(name);
      this.sent.tried.add(name);
      return;
    }

    const sentAt = (field: string) =>
      Object.hasOwn(change.fields, field) ? change.fields[field]!.at : "";
    const fields = new Map([...held.waiting.fields].filter(([name, at]) => at > sentAt(name)));
    const entry = answer.entry ?? null;
    const { code = INVALID_SHARED_CHANGE } = answer;
    // The cloud holds no entry, and the person has changed the new one since. The
    // whole entry goes again, because its later part alone would be half an entry.
    if (entry === null && held.waiting.added && fields.size > 0 && code !== SHARED_ENTRY_MISSING) {
      return;
    }
    this.moved = true;
    if (answer.result === "refused") {
      const refused = answer.refused ?? Object.keys(change.fields);
      this.refuse(
        table,
        change,
        refused.filter((name) => sentAt(name) !== "" && waited(name) && !fields.has(name)),
        code,
      );
    }
    if (entry !== null) {
      const refused = answer.result === "refused";
      this.lay(table, change.key, entry, held, { added: false, fields }, refused);
    } else if (fields.size === 0) {
      const name = sharedCopyTableName(this.owner.appId, table.name);
      const whole = { [COPY_SET_COLUMN]: this.owner.setId, ...change.key };
      run(
        this.db,
        qb
          .deleteFrom(name)
          .where((eb) => eb.and(whole))
          .compile(),
      );
      this.changed = true;
    } else {
      this.store(table, change.key, held, { added: false, fields }, {});
    }
  }

  /** An entry of the cloud that the copy lacked. Changes that still wait stay on top. */
  news(table: AppSyncableTableInfo, entry: SharedEntry): void {
    const key = keyedWhereFor(entry.row, table.pkColumns);
    if (key === null) return;
    const held = this.read(table, key);
    this.lay(table, key, entry, held, held.waiting);
  }

  private read(table: AppSyncableTableInfo, key: Readonly<Record<string, unknown>>): HeldEntry {
    const { appId, setId } = this.owner;
    return readHeldEntry(this.db, sharedCopyTableName(appId, table.name), setId, key);
  }

  private store(
    table: AppSyncableTableInfo,
    key: Readonly<Record<string, unknown>>,
    held: HeldEntry,
    waiting: WaitingChanges,
    columns: Readonly<Record<string, unknown>>,
  ): void {
    const { appId, setId } = this.owner;
    storeHeldEntry(
      this.db,
      sharedCopyTableName(appId, table.name),
      setId,
      key,
      held.row === undefined,
      { ...columns, [COPY_WAITING_COLUMN]: writeWaiting(waiting) },
    );
  }

  /** Take the cloud's entry, and lay the fields that still wait over it. */
  private lay(
    table: AppSyncableTableInfo,
    key: Readonly<Record<string, unknown>>,
    { row, fieldHlcs }: SharedEntry,
    held: HeldEntry,
    waiting: WaitingChanges,
    refused = false,
  ): void {
    const cloudTime = String(row["updated_at"]);
    const hlcs = hlcOfEachField({ row, updatedAt: cloudTime, fieldHlcs }, table, table.name);
    for (const [name, at] of waiting.fields) hlcs.set(name, at);
    // The same times mean the same values, so `updated_at` stays, and a condition
    // of the app on the entry that it read still holds. The copy may only lack the
    // value of a field that its table gained after the entry came. After a refusal
    // the cloud's values count alone, because a changed program may alter no time.
    if (held.row && !refused && held.row[AUTHOR_COLUMN] === row[AUTHOR_COLUMN]) {
      const { row: here } = held;
      const now = hlcOfEachField(storedVersionOf(here), table, table.name);
      if ([...hlcs].every(([name, at]) => now.get(name) === at)) {
        const lacking = appRowFields(table).filter(
          (name) =>
            !waiting.fields.has(name) &&
            (here[name] ?? null) === null &&
            (row[name] ?? null) !== null,
        );
        this.changed ||= lacking.length > 0;
        const values = Object.fromEntries(lacking.map((name) => [name, row[name]]));
        return this.store(table, key, held, waiting, values);
      }
    }
    const time =
      waiting.fields.size === 0
        ? deserializeHLC(cloudTime)
        : // One `updated_at` names one content, and this content exists here alone.
          this.clock.receive(
            deserializeHLC([cloudTime, String(held.row!["updated_at"])].sort().at(-1)!),
          );
    const updatedAt = serializeHLC(time);
    const values = appRowFields(table).map((name) => [
      name,
      (waiting.fields.has(name) ? held.row![name] : row[name]) ?? null,
    ]);
    this.store(table, key, held, waiting, {
      ...Object.fromEntries(values),
      updated_at: updatedAt,
      node_id: time.nodeId,
      [AUTHOR_COLUMN]: row[AUTHOR_COLUMN],
      [FIELD_HLCS_COLUMN]: fieldHlcsOf(hlcs, updatedAt),
    });
    this.changed = true;
  }

  /**
   * Give the sent fields with a time too far ahead the cloud's time, under a name
   * that only this copy uses. The cloud has stored nothing. The new times keep
   * the order of the changes, and fields of one write stay together.
   */
  private giveTimes(
    table: AppSyncableTableInfo,
    change: SharedChange,
    held: HeldEntry,
    now: number,
  ): void {
    const fields = new Map(held.waiting.fields);
    const given = new Map<string, string>();
    const sent = [...fields]
      .filter(([name, at]) => Object.hasOwn(change.fields, name) && at <= change.fields[name]!.at)
      .sort(([, a], [, b]) => (a < b ? -1 : 1));
    const far = sent.filter(([, at]) => isTooFarAhead(at, now));
    // `now` lies after the entry's last change, which can be minutes ahead of the
    // cloud's clock. No field then looks too far ahead, and the later ones are.
    const late = far.length > 0 ? far : sent.filter(([, at]) => deserializeHLC(at).wallTime > now);
    for (const [name, at] of late) {
      if (!given.has(at)) given.set(at, this.nextTime(now));
      fields.set(name, given.get(at)!);
    }
    const hlcs = hlcOfEachField(storedVersionOf(held.row!), table, table.name);
    for (const [name, at] of fields) hlcs.set(name, at);
    const updatedAt = [...hlcs.values()].sort().at(-1)!;
    this.store(
      table,
      change.key,
      held,
      { ...held.waiting, fields },
      {
        updated_at: updatedAt,
        node_id: deserializeHLC(updatedAt).nodeId,
        [FIELD_HLCS_COLUMN]: fieldHlcsOf(hlcs, updatedAt),
      },
    );
  }

  private nextTime(now: number): string {
    const last = this.lastGivenTime === null ? null : deserializeHLC(this.lastGivenTime);
    const next =
      last !== null && last.wallTime >= now
        ? { wallTime: last.wallTime, counter: last.counter + 1 }
        : { wallTime: now, counter: 0 };
    this.lastGivenTime = serializeHLC({ ...next, nodeId: `copy-${this.sent.copyId}` });
    return this.lastGivenTime;
  }

  private refuse(
    table: AppSyncableTableInfo,
    change: SharedChange,
    names: readonly string[],
    code: string,
  ): void {
    const changes = Object.fromEntries(
      names
        .map((name) => [name, change.fields[name]!.value] as const)
        // A new entry says that it is not deleted, which is no change of the person.
        .filter(([name, value]) => name !== "deleted_at" || value !== null || names.length === 1),
    );
    if (Object.keys(changes).length === 0) return;
    this.changed = true;
    addSharedRefusal(this.db, this.owner, {
      table: table.name,
      key: change.key,
      changes,
      code,
      refusedAt: new Date().toISOString(),
    });
  }
}
