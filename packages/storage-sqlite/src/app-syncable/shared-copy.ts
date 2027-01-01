/**
 * The copy of an app's shared entries on a computer (STA-463): its tables, its
 * own record, and the changes that the cloud refused.
 *
 * A copy belongs to one person and one set. Its random ID tells an answer for
 * this copy from one that was under way to an earlier copy.
 */
import {
  COPY_SET_COLUMN,
  COPY_WAITING_COLUMN,
  EVERYONE_SET_ID,
  LOCAL_TABLES,
  sharedTableStoredAs,
  type AppGroup,
} from "@starkeep/protocol-primitives";
import {
  sharedTableToCreate,
  type AppSyncableTableInfo,
  type DeclaredSharedTable,
} from "@starkeep/common-data-api";
import type { RawDatabase } from "@starkeep/storage-adapter";
import type { CompiledQuery } from "kysely";
import { compiler as qb } from "../query-builder.js";
import { toSqliteParam } from "../row-values.js";
import { appSyncableTableName, getAppSyncableNamespace, getSharedNamespace } from "./namespace.js";
import { createAppSyncableTables, type SyncableTableDeclaration } from "./tables.js";

/** Whose copy a request means. */
export interface SharedCopyOwner {
  readonly appId: string;
  readonly setId: string;
  readonly personId: string;
}

/** What the computer knows about one copy. */
export interface SharedCopy {
  readonly personId: string;
  /** A new one for each new copy. */
  readonly copyId: string;
  /** What the cloud's last answer said that the copy has, or null. */
  readonly mark: string | null;
  /** The marked tables that the cloud named in its last answer. */
  readonly loaded: readonly string[];
  /** Whether the cloud's last answer refused the app to the person. */
  readonly notAllowed: boolean;
  /** Whether the person may delete another person's entry, by the cloud's last answer. */
  readonly mayDeleteAny: boolean;
  /** The last time that a change with a clock too far ahead got, or null. */
  readonly lastGivenTime: string | null;
  /** When the names of the people came, in ISO 8601 and UTC, or null without them. */
  readonly peopleAt: string | null;
  /** The ID of the cloud's data from which the entries of each table come. */
  readonly data: Readonly<Record<string, string>>;
}

export function runAll(db: RawDatabase, query: CompiledQuery): Record<string, unknown>[] {
  return db.prepare(query.sql).all(...query.parameters.map(toSqliteParam)) as Record<
    string,
    unknown
  >[];
}

export function run(db: RawDatabase, query: CompiledQuery): void {
  db.prepare(query.sql).run(...query.parameters.map(toSqliteParam));
}

/**
 * Run `work` whole or not at all, also inside a transaction of the caller. SQLite
 * overwrites what `work` deletes or replaces, so that no text of another person
 * stays in the free space of the file.
 */
export function whole<T>(db: RawDatabase, work: () => T): T {
  db.exec("PRAGMA secure_delete = ON");
  db.exec("SAVEPOINT copy_change");
  try {
    const result = work();
    db.exec("RELEASE copy_change");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO copy_change");
    db.exec("RELEASE copy_change");
    throw error;
  }
}

/** The databases whose log holds no removed text. Nothing is known about one just opened. */
const emptyLogs = new WeakSet<RawDatabase>();

/**
 * Write the log beside the database file back and empty it, because the text that
 * an end of a copy removed stays in the file or in the log until then. Call it
 * outside a transaction. False means that another program reads the database, or
 * that the disk is full, and that a later call has to do it.
 */
export function emptyLog(db: RawDatabase): boolean {
  if (emptyLogs.has(db)) return true;
  try {
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all()[0];
    if ((row as { busy?: unknown } | undefined)?.busy !== 0) return false;
  } catch {
    return false;
  }
  emptyLogs.add(db);
  return true;
}

/** A table that lasts for one call of {@link removeRows}. */
const STAYING_ROWS = "platform_app_shared_staying";

/**
 * Remove rows that hold text of other people, as part of a transaction. SQLite can
 * leave a copy of such a row in a page that it shares with rows that stay, so those
 * are written anew.
 */
function removeRows(
  db: RawDatabase,
  table: string,
  where: Readonly<Record<string, string | null>> = {},
): void {
  const some = (of: Readonly<Record<string, string | null>>) => {
    const query = qb
      .selectFrom(table)
      .select((eb) => eb.lit(1).as("one"))
      .where((eb) => eb.and(of))
      .limit(1);
    return runAll(db, query.compile()).length > 0;
  };
  if (!some(where)) return;
  emptyLogs.delete(db);
  run(
    db,
    qb
      .deleteFrom(table)
      .where((eb) => eb.and(where))
      .compile(),
  );
  if (!some({})) return;
  const staying = qb.selectFrom(table).selectAll();
  run(db, qb.schema.createTable(STAYING_ROWS).as(staying).compile());
  run(db, qb.deleteFrom(table).compile());
  run(db, qb.insertInto(table).expression(qb.selectFrom(STAYING_ROWS).selectAll()).compile());
  run(db, qb.schema.dropTable(STAYING_ROWS).compile());
}

// ---- The tables ---------------------------------------------------------------

/** The table of a computer behind a shared table's name. */
export function sharedCopyTableName(appId: string, table: string): string {
  return appSyncableTableName(appId, sharedTableStoredAs(table));
}

/**
 * Create the table of the copy for each shared table that an app marks for
 * computers. The key starts with the set.
 */
export function createSharedCopyTables(
  db: RawDatabase,
  appId: string,
  tables: readonly (DeclaredSharedTable & Pick<SyncableTableDeclaration, "indexes">)[],
): void {
  // All sets share one table, those of groups too, so the name says nothing about groups.
  const marked = tables
    .filter((table) => table.offline === true)
    .map((table) => sharedTableToCreate({ ...table, in: undefined }));
  createAppSyncableTables(
    db,
    appId,
    marked.map((table) => ({
      ...table,
      columns: [
        { name: COPY_SET_COLUMN, type: "text", notNull: true, primaryKey: true },
        ...table.columns,
        { name: COPY_WAITING_COLUMN, type: "text" },
      ],
    })),
  );
}

/** The shared tables of which the installed version of the app wants a copy here. */
export function copiedTables(
  db: RawDatabase,
  appId: string,
  /** The set of all users holds no table of groups. */
  setId?: string,
): AppSyncableTableInfo[] {
  const tables = getSharedNamespace(db, appId)?.tables ?? [];
  return tables.filter(
    (table) => table.offline === true && (setId !== EVERYONE_SET_ID || table.in !== "groups"),
  );
}

// ---- The groups of the person ------------------------------------------------------

/** One value for each app, because each answer of the cloud brings the whole list. */
const GROUPS_TABLE = "platform_app_shared_groups";

/** The person's groups by the cloud's last answer, or null before the first one. */
export function readCopiedGroups(
  db: RawDatabase,
  { appId, personId }: Pick<SharedCopyOwner, "appId" | "personId">,
): readonly AppGroup[] | null {
  ensureGroups(db);
  const query = qb
    .selectFrom(GROUPS_TABLE)
    .select("groups_json")
    .where("app_id", "=", appId)
    .where("person_id", "=", personId)
    .compile();
  const row = runAll(db, query)[0];
  return row ? (JSON.parse(String(row["groups_json"])) as AppGroup[]) : null;
}

/** Store the list. True means that it differs from before. */
export function storeCopiedGroups(
  db: RawDatabase,
  owner: Pick<SharedCopyOwner, "appId" | "personId">,
  groups: readonly AppGroup[],
): boolean {
  const next = JSON.stringify(groups);
  if (JSON.stringify(readCopiedGroups(db, owner)) === next) return false;
  const columns = { person_id: owner.personId, groups_json: next };
  const query = qb
    .insertInto(GROUPS_TABLE)
    .values({ app_id: owner.appId, ...columns })
    .onConflict((oc) => oc.column("app_id").doUpdateSet(columns))
    .compile();
  run(db, query);
  return true;
}

function ensureGroups(db: RawDatabase): void {
  const query = qb.schema
    .createTable(GROUPS_TABLE)
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.primaryKey())
    .addColumn("person_id", "text", (c) => c.notNull())
    .addColumn("groups_json", "text", (c) => c.notNull())
    .compile();
  db.exec(query.sql);
}

/** The IDs of the sets of which the person has a copy here. */
export function copiedSets(db: RawDatabase, appId: string, personId: string): string[] {
  const query = qb
    .selectFrom(LOCAL_TABLES.appSharedCopies)
    .select("set_id")
    .where("app_id", "=", appId)
    .where("person_id", "=", personId)
    .orderBy("set_id")
    .compile();
  return runAll(db, query).map((row) => String(row["set_id"]));
}

/** Every table of the copies that exists, also of an earlier version of the app. */
function storedCopyTables(db: RawDatabase, appId: string): string[] {
  const query = qb.selectFrom("sqlite_master").select("name").where("type", "=", "table").compile();
  const prefix = sharedCopyTableName(appId, "");
  return runAll(db, query)
    .map((row) => String(row["name"]))
    .filter((name) => name.startsWith(prefix));
}

// ---- The record of a copy -------------------------------------------------------

export function readSharedCopy(db: RawDatabase, appId: string, setId: string): SharedCopy | null {
  const query = qb
    .selectFrom(LOCAL_TABLES.appSharedCopies)
    .selectAll()
    .where("app_id", "=", appId)
    .where("set_id", "=", setId)
    .compile();
  const row = runAll(db, query)[0];
  if (row === undefined) return null;
  return {
    personId: String(row["person_id"]),
    copyId: String(row["copy_id"]),
    mark: row["mark"] as string | null,
    loaded: JSON.parse(String(row["loaded_json"])) as string[],
    notAllowed: row["not_allowed"] === 1,
    mayDeleteAny: row["may_delete_any"] === 1,
    lastGivenTime: row["last_given_time"] as string | null,
    peopleAt: row["people_at"] as string | null,
    data: JSON.parse(String(row["data_json"] ?? "{}")) as Record<string, string>,
  };
}

/** Start an empty copy. The caller has made sure that no other one exists. */
export function startSharedCopy(
  db: RawDatabase,
  { appId, setId, personId }: SharedCopyOwner,
  notAllowed = false,
): void {
  const query = qb
    .insertInto(LOCAL_TABLES.appSharedCopies)
    .values({
      app_id: appId,
      set_id: setId,
      person_id: personId,
      copy_id: globalThis.crypto.randomUUID(),
      mark: null,
      loaded_json: "[]",
      not_allowed: notAllowed ? 1 : 0,
      may_delete_any: 0,
      last_given_time: null,
      people_at: null,
      data_json: null,
    })
    .compile();
  run(db, query);
}

export function updateSharedCopy(
  db: RawDatabase,
  appId: string,
  setId: string,
  change: Partial<Omit<SharedCopy, "personId" | "copyId">>,
): void {
  const { mark, loaded, notAllowed, mayDeleteAny, lastGivenTime, peopleAt, data } = change;
  const query = qb
    .updateTable(LOCAL_TABLES.appSharedCopies)
    .set({
      ...(mark === undefined ? {} : { mark }),
      ...(loaded === undefined ? {} : { loaded_json: JSON.stringify(loaded) }),
      ...(notAllowed === undefined ? {} : { not_allowed: notAllowed ? 1 : 0 }),
      ...(mayDeleteAny === undefined ? {} : { may_delete_any: mayDeleteAny ? 1 : 0 }),
      ...(lastGivenTime === undefined ? {} : { last_given_time: lastGivenTime }),
      ...(peopleAt === undefined ? {} : { people_at: peopleAt }),
      ...(data === undefined ? {} : { data_json: JSON.stringify(data) }),
    })
    .where("app_id", "=", appId)
    .where("set_id", "=", setId)
    .compile();
  run(db, query);
}

/** What the computer keeps about a copy beside the entries. */
const RECORD_TABLES = [
  LOCAL_TABLES.appSharedCopies,
  LOCAL_TABLES.appSharedRefusals,
  LOCAL_TABLES.appSharedPeople,
];

/**
 * Remove the copies of all sets of one app with their waiting and their refused changes.
 * With `refusedTo`, the computer remembers that the cloud refused the app to
 * this person.
 */
export function removeSharedCopies(
  db: RawDatabase,
  appId: string,
  refusedTo?: SharedCopyOwner,
): void {
  whole(db, () => {
    for (const table of storedCopyTables(db, appId)) removeRows(db, table);
    for (const table of RECORD_TABLES) removeRows(db, table, { app_id: appId });
    if (refusedTo) startSharedCopy(db, refusedTo, true);
  });
}

/**
 * End the copy of one set: its entries, its waiting and refused changes, its
 * names and its record. The app's other sets stay as they are.
 */
export function endSharedCopy(db: RawDatabase, appId: string, setId: string): void {
  whole(db, () => {
    // First, because `keepOnlyTables` deletes the refused changes too, and
    // `removeRows` does nothing for rows that are gone.
    for (const table of RECORD_TABLES) removeRows(db, table, { app_id: appId, set_id: setId });
    keepOnlyTables(db, appId, setId, []);
  });
}

/**
 * End the copies on a computer where nobody is signed in. A copy with a waiting
 * change stays, closed, because nobody else has the change, and so does the copy
 * of an app that is not installed. Comes back with the installed apps that have
 * had a copy.
 */
export function endClosedCopies(db: RawDatabase): string[] {
  const query = qb.selectFrom(LOCAL_TABLES.appSharedCopies).select(["app_id", "set_id"]).compile();
  const copies = runAll(db, query)
    .map((row) => ({ appId: String(row["app_id"]), setId: String(row["set_id"]) }))
    .filter(({ appId }) => getAppSyncableNamespace(db, appId) !== null);
  whole(db, () => {
    for (const { appId, setId } of copies) {
      if (!hasWaiting(db, appId, setId)) endSharedCopy(db, appId, setId);
    }
  });
  // Also without a copy: the program may have ended between a removal and this step,
  // and a second instance of this module in the program keeps its own `emptyLogs`.
  emptyLogs.delete(db);
  emptyLog(db);
  return [...new Set(copies.map(({ appId }) => appId))];
}

function hasWaiting(db: RawDatabase, appId: string, setId: string): boolean {
  return storedCopyTables(db, appId).some((table) => {
    const query = qb
      .selectFrom(table)
      .select(COPY_SET_COLUMN)
      .where(COPY_SET_COLUMN, "=", setId)
      .where(COPY_WAITING_COLUMN, "is not", null)
      .limit(1)
      .compile();
    return runAll(db, query).length > 0;
  });
}

/** Remove the copies of an app with their tables. A new install creates the tables again. */
export function dropSharedCopies(db: RawDatabase, appId: string): void {
  whole(db, () => {
    removeSharedCopies(db, appId);
    for (const table of storedCopyTables(db, appId)) {
      run(db, qb.schema.dropTable(table).compile());
    }
  });
  emptyLog(db);
}

/** What the copies of an app hold, also after its uninstall. */
export interface SharedCopyCounts {
  /** Whether a person has a copy here. */
  readonly kept: boolean;
  /** Each table with its entries that nobody deleted. */
  readonly tables: readonly { readonly name: string; readonly rowCount: number }[];
  /** The entries with a change that has not reached the cloud. */
  readonly waiting: number;
}

export function countSharedCopies(db: RawDatabase, appId: string): SharedCopyCounts {
  const copies = qb
    .selectFrom(LOCAL_TABLES.appSharedCopies)
    .select("copy_id")
    .where("app_id", "=", appId)
    .where("not_allowed", "=", 0)
    .compile();
  const count = (table: string, column: string, is: "is" | "is not") => {
    const query = qb
      .selectFrom(table)
      .select((eb) => eb.fn.countAll().as("n"))
      .where(column, is, null)
      .compile();
    return Number(runAll(db, query)[0]!["n"]);
  };
  const stored = storedCopyTables(db, appId);
  const prefix = sharedCopyTableName(appId, "");
  return {
    kept: runAll(db, copies).length > 0,
    tables: stored.map((table) => ({
      name: table.slice(prefix.length),
      rowCount: count(table, "deleted_at", "is"),
    })),
    waiting: stored.reduce((sum, table) => sum + count(table, COPY_WAITING_COLUMN, "is not"), 0),
  };
}

/**
 * Remove the entries of one set from a table whose data somebody deleted in the
 * cloud. An entry with a waiting change stays until the cloud has judged the change.
 */
export function endDeletedEntries(
  db: RawDatabase,
  appId: string,
  setId: string,
  table: string,
): void {
  removeRows(db, sharedCopyTableName(appId, table), {
    [COPY_SET_COLUMN]: setId,
    [COPY_WAITING_COLUMN]: null,
  });
}

/** Remove the entries and the refused changes of one set from every table but these. */
export function keepOnlyTables(
  db: RawDatabase,
  appId: string,
  setId: string,
  tables: readonly string[],
): void {
  const kept = tables.map((table) => sharedCopyTableName(appId, table));
  for (const table of storedCopyTables(db, appId)) {
    if (kept.includes(table)) continue;
    removeRows(db, table, { [COPY_SET_COLUMN]: setId });
  }
  const refusals = qb
    .deleteFrom(LOCAL_TABLES.appSharedRefusals)
    .where("app_id", "=", appId)
    .where("set_id", "=", setId)
    .$if(tables.length > 0, (query) => query.where("table_name", "not in", [...tables]));
  run(db, refusals.compile());
}

/**
 * Whether the person may read and change the copy of a table here, or why not:
 *
 * - `cloud-required`: the app wants no copy of the table on computers.
 * - `sign-in`: nobody is signed in, or somebody else than the owner of the copy.
 * - `not-allowed`: the cloud refused the app to the person.
 * - `not-loaded`: the cloud has not answered about the table yet.
 */
export type SharedCopyAccess = "open" | "cloud-required" | "sign-in" | "not-allowed" | "not-loaded";

type MaybeOwner = Omit<SharedCopyOwner, "personId"> & { readonly personId: string | null };

/** Why the whole copy is closed to the person, or the copy. */
export function copyFor(
  db: RawDatabase,
  owner: MaybeOwner,
): SharedCopy | Exclude<SharedCopyAccess, "open" | "cloud-required"> {
  if (owner.personId === null) return "sign-in";
  const copy = readSharedCopy(db, owner.appId, owner.setId);
  if (copy === null) return "not-loaded";
  if (copy.personId !== owner.personId) return "sign-in";
  return copy.notAllowed ? "not-allowed" : copy;
}

export function sharedCopyAccess(
  db: RawDatabase,
  owner: MaybeOwner,
  table: string,
): SharedCopyAccess {
  if (!copiedTables(db, owner.appId, owner.setId).some(({ name }) => name === table))
    return "cloud-required";
  const copy = copyFor(db, owner);
  if (typeof copy === "string") return copy;
  return copy.loaded.includes(table) ? "open" : "not-loaded";
}

// ---- The refused changes ----------------------------------------------------------

/** A change of the person that the cloud refused. */
export interface SharedRefusal {
  readonly id: string;
  readonly table: string;
  readonly key: Readonly<Record<string, unknown>>;
  /** The values that the entry did not take. `deleted_at` stands for a deletion. */
  readonly changes: Readonly<Record<string, unknown>>;
  readonly code: string;
  /** When the refusal arrived, in ISO 8601 and UTC. */
  readonly refusedAt: string;
}

export function addSharedRefusal(
  db: RawDatabase,
  { appId, setId }: SharedCopyOwner,
  refusal: Omit<SharedRefusal, "id">,
): void {
  const query = qb
    .insertInto(LOCAL_TABLES.appSharedRefusals)
    .values({
      id: globalThis.crypto.randomUUID(),
      app_id: appId,
      set_id: setId,
      table_name: refusal.table,
      key_json: JSON.stringify(refusal.key),
      changes_json: JSON.stringify(refusal.changes),
      code: refusal.code,
      refused_at: refusal.refusedAt,
    })
    .compile();
  run(db, query);
}

/** The refused changes of the person's copy, the oldest first. */
export function listSharedRefusals(db: RawDatabase, owner: SharedCopyOwner): SharedRefusal[] {
  if (readSharedCopy(db, owner.appId, owner.setId)?.personId !== owner.personId) return [];
  const query = qb
    .selectFrom(LOCAL_TABLES.appSharedRefusals)
    .selectAll()
    .where("app_id", "=", owner.appId)
    .where("set_id", "=", owner.setId)
    .orderBy("refused_at")
    .orderBy("id")
    .compile();
  return runAll(db, query).map((row) => ({
    id: String(row["id"]),
    table: String(row["table_name"]),
    key: JSON.parse(String(row["key_json"])) as Record<string, unknown>,
    changes: JSON.parse(String(row["changes_json"])) as Record<string, unknown>,
    code: String(row["code"]),
    refusedAt: String(row["refused_at"]),
  }));
}

/** Take one change off the person's list. One that is gone already changes nothing. */
export function removeSharedRefusal(db: RawDatabase, owner: SharedCopyOwner, id: string): void {
  if (readSharedCopy(db, owner.appId, owner.setId)?.personId !== owner.personId) return;
  const query = qb
    .deleteFrom(LOCAL_TABLES.appSharedRefusals)
    .where("app_id", "=", owner.appId)
    .where("set_id", "=", owner.setId)
    .where("id", "=", id)
    .compile();
  run(db, query);
}
