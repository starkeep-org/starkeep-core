/**
 * Every app's own tables in the cloud database sit in one schema, `app_data`,
 * as `<app>__<table>` (`cloudAppTableName`). The install's `admin` connection
 * owns the schema and the tables, and each app's role holds its grants table
 * by table. `app_data` has no default privileges, so a role reaches no table
 * that its own install did not grant.
 */
import { createHash } from "node:crypto";
import { sql, type Kysely } from "kysely";
import {
  BYTE_COVERAGE_TABLE,
  FILE_RECORDS_TABLE,
  NODE_WATERMARKS_TABLE,
  SHARED_FILES_TABLE,
} from "@starkeep/common-data-api";
import {
  APP_DATA_SCHEMA,
  NUMBER_INDEX_SUFFIX,
  OWNER_COLUMN,
  cloudAppTableName,
  sharedTableStoredAs,
} from "@starkeep/protocol-primitives";
import {
  ACCOUNT_NAMES_MIGRATION_ID,
  APP_GROUPS_MIGRATION_ID,
  APP_GROUP_FILES_MIGRATION_ID,
  APP_SHARED_DATA_MIGRATION_ID,
  FIELD_HLCS_MIGRATION_ID,
} from "./dsql-migrations/catalog";

/** The longest name Postgres keeps; a longer one is cut off without an error. */
export const MAX_NAME_LENGTH = 63;

/** A table of `app_data` in raw SQL. An app ID may start with a digit, so the name needs its quotes. */
export function quotedAppTable(appId: string, table: string): string {
  return `${APP_DATA_SCHEMA}."${cloudAppTableName(appId, table)}"`;
}

/**
 * The name of a constraint or an index of `table`. Tables and indexes of a
 * schema share one set of names, so this one holds a `$`, which no app ID and
 * no table name may hold: no app's index takes the name of another app's
 * table. A hash keeps two long names apart.
 */
export function appTableObjectName(table: string, ...parts: string[]): string {
  return shortened([table, ...parts].join("$"), MAX_NAME_LENGTH);
}

function shortened(full: string, length: number): string {
  if (full.length <= length) return full;
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 12);
  return `${full.slice(0, length - hash.length - 1)}$${hash}`;
}

/** The unique index for the numbers in `field` of `table`. The end of the name stays in a long one. */
export function numberIndexName(table: string, field: string): string {
  const room = MAX_NAME_LENGTH - NUMBER_INDEX_SUFFIX.length;
  return `${shortened(`${table}$${field}`, room)}${NUMBER_INDEX_SUFFIX}`;
}

interface StoredIndex {
  readonly name: string;
  readonly unique: boolean;
  readonly keys: readonly string[];
  /** The columns that the index holds beside its keys. */
  readonly included: readonly string[];
}

/**
 * The indexes of a table of `app_data`, its primary key with them. DSQL lists every
 * column of the table in a primary key's `indkey`. The key columns come first.
 */
async function indexesOf<DB>(db: Kysely<DB>, table: string): Promise<StoredIndex[]> {
  const { rows: columns } = await sql<{ number: number; name: string }>`
    SELECT a.attnum AS number, a.attname AS name
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${APP_DATA_SCHEMA} AND c.relname = ${table} AND a.attnum > 0
  `.execute(db);
  const { rows: indexes } = await sql<{
    name: string;
    unique: boolean;
    columns: string;
    keys: number;
  }>`
    SELECT x.relname AS name, i.indisunique AS unique, i.indkey::text AS columns,
      i.indnkeyatts AS keys
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_class x ON x.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${APP_DATA_SCHEMA} AND c.relname = ${table}
  `.execute(db);
  const names = new Map(columns.map((c) => [String(c.number), c.name]));
  return indexes.map((index) => {
    const all = String(index.columns)
      .split(" ")
      .map((number) => names.get(number) ?? "");
    const keys = Number(index.keys);
    const { name, unique } = index;
    return { name, unique, keys: all.slice(0, keys), included: all.slice(keys) };
  });
}

const listed = (columns: readonly string[]) => columns.map((c) => `"${c}"`).join(", ");

/**
 * Give `table` an index on `keys` that also holds the columns of `beside`, so that
 * a question for these columns alone reads no entry. They stand outside the index's
 * own key, which takes 8 columns and 1 KiB at most on DSQL.
 *
 * The plain indexes of `replaced` go, because each index costs every write. A unique
 * one stays, because it also refuses a second entry. Until DSQL has built the new
 * index, a question gets the same answer and costs more.
 */
async function indexWith<DB>(
  db: Kysely<DB>,
  table: string,
  name: string,
  keys: readonly string[],
  beside: readonly string[],
  replaced: ReadonlyArray<readonly string[]>,
): Promise<void> {
  const indexes = await indexesOf(db, table);
  const has = ({ keys: k, included }: StoredIndex) =>
    k.join(" ") === keys.join(" ") && beside.every((column) => included.includes(column));
  if (!indexes.some(has)) {
    await sql
      .raw(
        `CREATE INDEX ASYNC IF NOT EXISTS "${appTableObjectName(table, name)}" ` +
          `ON ${APP_DATA_SCHEMA}."${table}"(${listed(keys)}) INCLUDE (${listed(beside)})`,
      )
      .execute(db);
  }
  const old = replaced.map((list) => list.join(" "));
  for (const index of indexes) {
    if (index.unique || index.included.length > 0) continue;
    if (!old.includes(index.keys.join(" "))) continue;
    await sql.raw(`DROP INDEX IF EXISTS ${APP_DATA_SCHEMA}."${index.name}"`).execute(db);
  }
}

/**
 * Give a table of app shared data the index for the news of an exchange: the time
 * of each entry, with the key and the writer beside it. The two indexes that every
 * other table has go, because no read of the platform needs them here. One that the
 * app itself declares stays.
 */
export async function indexNews<DB>(
  db: Kysely<DB>,
  table: string,
  keyColumns: readonly string[],
  declared: ReadonlyArray<readonly string[]>,
): Promise<void> {
  const keys = [OWNER_COLUMN, "updated_at"];
  // The new index also serves an app that declares one by the time alone.
  const byWriter = [OWNER_COLUMN, "node_id", "updated_at"];
  const kept = declared.some((list) => list.join(" ") === byWriter.join(" "));
  const replaced = kept ? [keys] : [keys, byWriter];
  await indexWith(db, table, "news", keys, [...keyColumns, "node_id"], replaced);
}

/**
 * Give a table whose entries belong to others the index by which a deletion finds
 * them, for each of `fields`: the key of each entry, and whether it is deleted. The
 * primary key answers for the field that leads it, because DSQL keeps each column
 * of the table there. The index also serves an app that declares one on the field
 * alone. Without it, a deletion finds the same entries and costs more.
 */
export async function indexLinks<DB>(
  db: Kysely<DB>,
  table: string,
  keyColumns: readonly string[],
  fields: readonly string[],
): Promise<void> {
  for (const field of new Set(fields)) {
    if (field === keyColumns[0]) continue;
    const keys = [OWNER_COLUMN, field];
    const beside = [...keyColumns.filter((column) => column !== field), "deleted_at"];
    await indexWith(db, table, `${field}$parts`, keys, beside, [keys]);
  }
}

/**
 * Index `table` by each list of columns that no index of it has yet. The
 * check goes by columns, because a table from before `0003_app_data` keeps
 * its indexes under their old names.
 *
 * `ASYNC` because DSQL builds an index in the background and the statement
 * returns before it is usable. No `USING`: DSQL refuses the access method
 * (`0A000 USING not supported for CREATE INDEX`).
 */
export async function createMissingIndexes<DB>(
  db: Kysely<DB>,
  table: string,
  wanted: ReadonlyArray<readonly string[]>,
): Promise<void> {
  const have = new Set((await indexesOf(db, table)).map(({ keys }) => keys.join(" ")));
  for (const list of wanted) {
    if (have.has(list.join(" "))) continue;
    have.add(list.join(" "));
    await sql
      .raw(
        `CREATE INDEX ASYNC IF NOT EXISTS "${appTableObjectName(table, ...list)}" ` +
          `ON ${APP_DATA_SCHEMA}."${table}"(${listed(list)})`,
      )
      .execute(db);
  }
}

/** How long an install waits for the index of a new field, and how often it looks. */
const NUMBER_INDEX_WAIT_MS = 5 * 60 * 1000;
const NUMBER_INDEX_LOOK_MS = 500;

/**
 * Give `field` of `table` the unique index that keeps the numbers of each group,
 * or of all users, apart, and wait until the database enforces it. DSQL builds the
 * index in the background and refuses no number before the end, so no entry may get
 * a number earlier. An index that never gets ready goes, and the next install
 * builds it anew.
 */
export async function ensureNumberIndex<DB>(
  db: Kysely<DB>,
  table: string,
  field: string,
  waitMs = NUMBER_INDEX_WAIT_MS,
): Promise<void> {
  const name = numberIndexName(table, field);
  await sql
    .raw(
      `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS "${name}" ` +
        `ON ${APP_DATA_SCHEMA}."${table}"("${OWNER_COLUMN}", "${field}")`,
    )
    .execute(db);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { rows } = await sql<{ valid: boolean }>`
      SELECT i.indisvalid AS valid
      FROM pg_index i
      JOIN pg_class x ON x.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = x.relnamespace
      WHERE n.nspname = ${APP_DATA_SCHEMA} AND x.relname = ${name}
    `.execute(db);
    if (rows[0]?.valid === true) return;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, NUMBER_INDEX_LOOK_MS));
  }
  await sql
    .raw(`DROP INDEX IF EXISTS ${APP_DATA_SCHEMA}."${name}"`)
    .execute(db)
    .catch(() => {});
  throw new Error(
    `The cloud database did not finish the index for the numbers in "${field}" of ${table}. ` +
      `Nothing got a number yet. Install the app again.`,
  );
}

/**
 * The fields of the app's tables that can hold no number twice, by the name of the
 * table in `app_data`. The index says so, and not the registry, because a version
 * of the app without the field leaves the index. Only a unique one counts, because
 * the name of an app's own index on a field `number` ends alike.
 */
export async function numberedFields<DB>(
  db: Kysely<DB>,
  appId: string,
): Promise<ReadonlyMap<string, string[]>> {
  const { rows } = await sql<{
    table: string;
    field: string;
    number: number;
    columns: string;
    keys: number;
  }>`
    SELECT c.relname AS table, a.attname AS field, a.attnum AS number,
      i.indkey::text AS columns, i.indnkeyatts AS keys
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_class x ON x.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = ${APP_DATA_SCHEMA} AND c.relname LIKE ${`${cloudAppTableName(appId, "")}%`}
      AND i.indisunique AND x.relname LIKE ${`%${NUMBER_INDEX_SUFFIX}`}
      AND a.attname <> ${OWNER_COLUMN} AND a.attnum > 0
  `.execute(db);
  const fields = new Map<string, string[]>();
  for (const { table, field, number, columns, keys } of rows) {
    // As in `indexesOf`, the key columns come first.
    if (!String(columns).split(" ").slice(0, Number(keys)).includes(String(number))) continue;
    fields.set(table, [...(fields.get(table) ?? []), field]);
  }
  return fields;
}

/** A table of `app_data`, with the roles that may insert into it. */
export interface CloudAppTable {
  name: string;
  writers: string[];
}

/** Counts every table of the database; the system's own schemas hold none that count. */
export const TABLE_COUNT_SQL = `SELECT count(*)::int AS n
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND n.nspname NOT LIKE 'pg\\_%'
    AND n.nspname NOT IN ('information_schema', 'sys')`;

/** The `app_data` tables as `pg_class` rows with `name` and `acl`. */
export const APP_TABLES_SQL = `SELECT c.relname AS name, c.relacl::text AS acl
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = '${APP_DATA_SCHEMA}' AND c.relkind = 'r' ORDER BY 1`;

/**
 * Reads a table's access list, such as `{admin=arwdDxt/admin,p_app_x=arwd/admin}`.
 * Only an app's own role may insert into its tables, so the writers say whose
 * table it is, also for one that the app's manifest no longer declares.
 */
export function cloudAppTablesFrom(rows: ReadonlyArray<Record<string, unknown>>): CloudAppTable[] {
  return rows.map((row) => ({
    name: String(row.name),
    writers: String(row.acl ?? "")
      .replace(/^\{|\}$/g, "")
      .split(",")
      .flatMap((entry) => {
        const [, role, rights] = /^"?\\?"?([^"=\\]+)\\?"?=([A-Za-z*]*)\//.exec(entry) ?? [];
        return role && rights!.includes("a") ? [role] : [];
      }),
  }));
}

/** The database role of an app, which holds the rights on its tables. */
export function appPgRole(stackPrefix: string, appId: string): string {
  return `${stackPrefix}_app_${appId}`.toLowerCase().replace(/-/g, "_");
}

/** The most tables that one DSQL database holds. */
const MAX_TABLES = 1000;

/** What an install checks before its first change. */
export interface CloudTableState {
  /** Every table of the database, the platform's included. */
  tableCount: number;
  /** Every app's tables. */
  appTables: CloudAppTable[];
  /** The apps that are installed, or whose data an uninstall kept. */
  appIds: string[];
  /** The upgrades of the database that have finished. */
  upgrades: string[];
}

/**
 * What shared tables need: the HLC of each field from the first entry on, the
 * names of the people, and the registry's columns.
 */
const UPGRADES_FOR_SHARED_TABLES = [
  FIELD_HLCS_MIGRATION_ID,
  ACCOUNT_NAMES_MIGRATION_ID,
  APP_SHARED_DATA_MIGRATION_ID,
];

/** What tables with groups need beside {@link UPGRADES_FOR_SHARED_TABLES}. */
const UPGRADES_FOR_GROUPS = [APP_GROUPS_MIGRATION_ID];

/** What files in groups need beside {@link UPGRADES_FOR_GROUPS}. */
const UPGRADES_FOR_GROUP_FILES = [APP_GROUP_FILES_MIGRATION_ID];

/**
 * Every table that the install creates for an app with these personal tables,
 * beside the shared tables that the app declares. `sharedFiles` says whether the
 * app keeps files for all its users or in groups. One table holds both kinds.
 */
export function tablesOfApp(
  syncable: { tables: ReadonlyArray<{ name: string }>; files: boolean },
  sharedFiles = false,
): string[] {
  return [
    ...syncable.tables.map((t) => t.name),
    ...(syncable.files ? [FILE_RECORDS_TABLE] : []),
    ...(sharedFiles ? [SHARED_FILES_TABLE] : []),
    BYTE_COVERAGE_TABLE,
    NODE_WATERMARKS_TABLE,
  ];
}

/**
 * Why the cloud cannot hold the app's tables, or null when it can:
 * another app has a table's name or the whole app's, a name or the ID is too
 * long, or the database has too little room. An app with shared tables also
 * waits for the upgrades that they need.
 *
 * A table never changes whether its entries belong to one person, to all users or
 * to groups, because its rows would have the wrong owner. The stored tables decide,
 * not the last manifest, so a table that a version in between no longer declared
 * counts too.
 */
export function appTablesRefusal(
  app: {
    appId: string;
    stackPrefix: string;
    /** {@link tablesOfApp} of the app. */
    personal: readonly string[];
    /** The names of the tables that all users of the app keep together. */
    shared: readonly string[];
    /** The names of the shared tables whose entries belong to groups. */
    groups?: readonly string[];
    /** Whether the app keeps files in groups. */
    groupFiles?: boolean;
  },
  state: CloudTableState,
): string | null {
  const { appId, groups = [] } = app;
  const missing = [
    ...(app.shared.length + groups.length > 0 ? UPGRADES_FOR_SHARED_TABLES : []),
    ...(groups.length > 0 ? UPGRADES_FOR_GROUPS : []),
    ...(app.groupFiles ? UPGRADES_FOR_GROUP_FILES : []),
  ].filter((id) => !state.upgrades.includes(id));
  if (missing.length > 0)
    return (
      `${appId} has data that all its users keep together, and the cloud database needs an upgrade for it ` +
      `(${missing.join(", ")}). Run \`starkeep update --platform\`, then install ${appId} again.`
    );
  const sameName = (a: string, b: string) => a.replace(/-/g, "_") === b.replace(/-/g, "_");
  const other = state.appIds.includes(appId)
    ? undefined
    : state.appIds.find((id) => sameName(id, appId));
  if (other)
    return `The cloud cannot hold ${appId} beside ${other}, because it gives both the same table names.`;
  // Every app gets the platform's own tables, and this is the longest of their names.
  const longestId = MAX_NAME_LENGTH - "__".length - NODE_WATERMARKS_TABLE.length;
  if (appId.length > longestId)
    return `The app ID ${appId} is too long for the cloud, which allows ${longestId} characters.`;
  const role = appPgRole(app.stackPrefix, appId);
  const existing = new Map(state.appTables.map((t) => [t.name, t.writers]));
  const kinds = [
    {
      names: app.personal,
      storedAs: (t: string) => t,
      rows: "each row belongs to one person",
      becomes: "a personal table",
    },
    {
      names: app.shared,
      storedAs: (t: string) => sharedTableStoredAs(t),
      rows: "all users of the app keep its rows together",
      becomes: "a shared table",
    },
    {
      names: groups,
      storedAs: (t: string) => sharedTableStoredAs(t, "groups"),
      rows: "each row belongs to a group",
      becomes: "a table with groups",
    },
  ];
  const tables = kinds.flatMap((kind) =>
    kind.names.map((table) => ({ table, kind, stored: kind.storedAs(table) })),
  );
  let needed = 0;
  for (const { table, kind, stored } of tables) {
    const name = cloudAppTableName(appId, stored);
    if (name.length > MAX_NAME_LENGTH)
      return `${appId}'s table ${table} has a name too long for the cloud database.`;
    for (const other of kinds.filter((k) => k !== kind)) {
      const before = existing.get(cloudAppTableName(appId, other.storedAs(table)));
      if (before && (before.length === 0 || before.includes(role)))
        return `The cloud already holds ${appId}'s table ${table}, where ${other.rows}, so it cannot become ${kind.becomes}. Give the new table another name.`;
    }
    const writers = existing.get(name);
    if (writers === undefined) needed += 1;
    else if (writers.length > 0 && !writers.includes(role))
      return `${appId}'s table ${table} has the same name as another app's in the cloud.`;
  }
  const room = Math.max(0, MAX_TABLES - state.tableCount);
  if (needed <= room) return null;
  return (
    `The cloud database has room for ${room} more ${room === 1 ? "table" : "tables"}, and ${appId} needs ${needed}. ` +
    "Delete an uninstalled app's data first."
  );
}
