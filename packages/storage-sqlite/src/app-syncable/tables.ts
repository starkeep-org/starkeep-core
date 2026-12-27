import type { RawDatabase } from "@starkeep/storage-adapter";
import { sql } from "kysely";
import {
  FILE_RECORDS_COLUMNS,
  FILE_RECORDS_TABLE,
  FILE_RECORDS_TABLE_INFO,
  appSyncableTableInfo,
  laterFields,
  syncableIndexName,
  type AppSyncableTableInfo,
  type DeclaredColumn,
} from "@starkeep/common-data-api";
import { FIELD_HLCS_COLUMN, sqliteColumnType } from "@starkeep/protocol-primitives";
import { compiler as k } from "../query-builder.js";
import { tableColumns } from "../schema/bootstrap.js";
import {
  appSyncableTableName,
  registerLaterFields,
  upsertAppSyncableNamespace,
} from "./namespace.js";

/**
 * One syncable table as an app's manifest declares it: the structural shape of
 * admin-manifest's `SyncableTable`, so this package needs no manifest schema
 * and a phone can pass the block straight from the manifest JSON.
 */
export interface SyncableTableDeclaration {
  readonly name: string;
  readonly columns: readonly DeclaredColumn[];
  readonly indexes?: readonly { readonly columns: readonly string[] }[];
}

/** A manifest's `infraRequirements.appSpecificSyncable` block. */
export interface AppSyncableDeclaration {
  readonly tables: readonly SyncableTableDeclaration[];
  readonly files?: boolean;
}

interface SyncableColumnDef {
  name: string;
  /** The emitted SQL type, from `sqliteColumnType`. */
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  /**
   * True when the app declared this column `boolean`.
   *
   * `sqliteColumnType` maps `boolean` onto INTEGER, since SQLite has no
   * boolean type, and the physical type is all the rest of this shape needs.
   * The domain constraint does need the distinction, so it is carried
   * separately rather than recovered by guessing which integers are flags.
   */
  boolean?: boolean;
}

/**
 * Emits the CREATE TABLE statement shared by manifest-declared syncable tables
 * and the reserved file-records table. updated_at, node_id
 * (denormalized from updated_at by the applier) and deleted_at are reserved by
 * the sync runtime for inline-HLC change tracking; they are appended
 * automatically and must not be declared in the manifest. `deleted_at` stays
 * the last one, because `laterFields` reads the order of the columns.
 */
function createSyncableTable(
  db: RawDatabase,
  fullName: string,
  columns: SyncableColumnDef[],
): void {
  let tb = k.schema.createTable(fullName).ifNotExists();
  for (const c of columns) {
    tb = tb.addColumn(c.name, sql.raw(c.type), (col) => {
      const withNull = c.notNull || c.primaryKey ? col.notNull() : col;
      // A declared `boolean` is physically an INTEGER here, so nothing but this
      // holds it to 0 and 1. The platform's own write path already checks the
      // value, but the sync-apply path does not: a wire row goes straight to the
      // applier, so a peer running different code can put anything in the
      // column. DSQL needs no equivalent — its native `boolean` *is* the domain
      // — and DSQL could not gain one later anyway, since it rejects
      // `ALTER TABLE ADD CONSTRAINT` (probed 2026-09-10).
      return c.boolean ? withNull.check(sql`${sql.ref(c.name)} in (0, 1)`) : withNull;
    });
  }
  tb = tb
    .addColumn("updated_at", "text", (col) => col.notNull())
    .addColumn("node_id", "text", (col) => col.notNull())
    .addColumn("deleted_at", "text");
  // `syncableTableSchema` refuses a table with no primary key
  // (`admin-manifest/src/schema.ts`), so this branch is now unreachable through
  // any manifest-driven install. It stays because a table created without a
  // constraint is *silently* wrong rather than loudly wrong: the applier's
  // UPSERT would have nothing to conflict on, so every replay of a wire entry —
  // a repair round, a re-ship after a lost response, a watermark reset —
  // inserts the row again, and a tombstone could never name the row it retracts.
  const pks = columns.filter((c) => c.primaryKey).map((c) => c.name);
  if (pks.length > 0) {
    tb = tb.addPrimaryKeyConstraint(`pk_${fullName}`, pks as never[]);
  }
  db.exec(tb.compile().sql);
}

/**
 * The indexes of a syncable table. (node_id, updated_at) backs the responder's
 * per-node coverage watermark query.
 */
function createSyncableIndexes(
  db: RawDatabase,
  fullName: string,
  indexes: readonly { readonly columns: readonly string[] }[] = [],
): void {
  db.exec(
    k.schema
      .createIndex(`idx_${fullName}_updated_at`)
      .ifNotExists()
      .on(fullName)
      .column("updated_at")
      .compile().sql,
  );
  db.exec(
    k.schema
      .createIndex(`idx_${fullName}_node_watermark`)
      .ifNotExists()
      .on(fullName)
      .columns(["node_id", "updated_at"])
      .compile().sql,
  );
  // App-declared indexes. The query grammar makes an expensive question cheap
  // to ask; these are what make it cheap to answer, and without a matching one
  // a new filter or a grouped count is a full scan.
  //
  // Named the same way the DSQL side names them, so the two backends carry the
  // same index under the same name and a reader comparing them is comparing
  // like with like.
  for (const index of indexes) {
    db.exec(
      k.schema
        .createIndex(syncableIndexName(fullName, [...index.columns]))
        .ifNotExists()
        .on(fullName)
        .columns([...index.columns])
        .compile().sql,
    );
  }
}

/**
 * Give an app's table the column that records the HLC of each field. A table
 * that an earlier build created gains it here too, such as one that an earlier
 * uninstall kept. The file index never gets it: its rows change as a whole.
 */
function addFieldHlcsColumn(db: RawDatabase, fullName: string): void {
  if (tableColumns(db, fullName).includes(FIELD_HLCS_COLUMN)) return;
  db.exec(k.schema.alterTable(fullName).addColumn(FIELD_HLCS_COLUMN, "text").compile().sql);
}

/**
 * Give an app's table each declared field that it lacks. No row changes: a new
 * column is empty, and the registry says that nobody has set it.
 *
 * All of it lands or none. A column without its place in the registry would
 * read as a field that somebody emptied.
 *
 * SQLite takes no required column without a default, so a required field comes
 * as an optional one. An install refuses it before, and a browser's copy or a
 * phone opens with what it can add.
 */
function addMissingFields(
  db: RawDatabase,
  appId: string,
  table: string,
  columns: readonly SyncableColumnDef[],
): void {
  const fullName = appSyncableTableName(appId, table);
  // SQLite takes `Due` and `due` for one column.
  const have = new Set(tableColumns(db, fullName).map((name) => name.toLowerCase()));
  const missing = columns.filter((c) => !have.has(c.name.toLowerCase()));
  if (missing.length === 0) return;
  db.exec("SAVEPOINT add_fields");
  try {
    for (const c of missing) {
      db.exec(
        k.schema
          .alterTable(fullName)
          .addColumn(c.name, sql.raw(c.type), (col) =>
            c.boolean ? col.check(sql`${sql.ref(c.name)} in (0, 1)`) : col,
          )
          .compile().sql,
      );
      forgetTimesOf(db, fullName, c.name);
    }
    registerLaterFields(db, appId, table, laterFields(tableColumns(db, fullName)));
    db.exec("RELEASE add_fields");
  } catch (err) {
    db.exec("ROLLBACK TO add_fields");
    db.exec("RELEASE add_fields");
    throw err;
  }
}

/**
 * Remove the HLC that rows hold for a field which the table did not have. An
 * older platform dropped the value of such a field and kept its time, and the
 * empty column would then win over the value. The merge cannot tell in every
 * place: a cloud that always had the field does not read whether a row has a
 * value in it.
 */
function forgetTimesOf(db: RawDatabase, fullName: string, field: string): void {
  const hlcs = sql.ref(FIELD_HLCS_COLUMN);
  const path = sql.lit(`$.fields."${field}"`);
  db.exec(
    k
      .updateTable(fullName)
      .set({ [FIELD_HLCS_COLUMN]: sql`json_remove(${hlcs}, ${path})` })
      .where(
        sql<boolean>`case when json_valid(${hlcs}) then json_type(${hlcs}, ${path}) end`,
        "is not",
        null,
      )
      .compile().sql,
  );
}

export function createAppSyncableTables(
  db: RawDatabase,
  appId: string,
  tables: readonly SyncableTableDeclaration[],
): void {
  for (const table of tables) {
    const fullName = appSyncableTableName(appId, table.name);
    const columns = table.columns.map((c) => ({
      name: c.name,
      type: sqliteColumnType(c.type),
      notNull: Boolean(c.notNull),
      primaryKey: Boolean(c.primaryKey),
      boolean: c.type === "boolean",
    }));
    createSyncableTable(db, fullName, columns);
    addFieldHlcsColumn(db, fullName);
    addMissingFields(db, appId, table.name, columns);
    createSyncableIndexes(db, fullName, table.indexes);
  }
}

/**
 * Create the framework-owned `_starkeep_sync_records` table for an app that
 * opted into `filesEnabled`. Same column shape as the manifest-declared
 * syncable tables (plus the standard updated_at/deleted_at HLC columns) so
 * the LWW applier can treat it uniformly.
 */
export function createReservedFileRecordsTable(db: RawDatabase, appId: string): void {
  const fullName = appSyncableTableName(appId, FILE_RECORDS_TABLE);
  createSyncableTable(
    db,
    fullName,
    // Through the one mapping, like `createAppSyncableTables` above. This was a
    // hand-written ternary whose Postgres twin in `dsql-ddl.ts` answered
    // `bigint` where this one answered `integer`, for one declared type.
    FILE_RECORDS_COLUMNS.map((c) => ({
      name: c.name,
      type: sqliteColumnType(c.type),
      notNull: Boolean(c.notNull),
      primaryKey: Boolean(c.primaryKey),
    })),
  );
  createSyncableIndexes(db, fullName);
}

/**
 * The namespace registry's description of an app's tables: the declared ones,
 * plus the reserved file-records table when files are enabled. Derived from
 * the declaration rather than read back from SQLite, because a declared type
 * is not recoverable from a physical column, and it runs in the data server,
 * which never sees a manifest.
 *
 * The mark `fieldHlcs` and the later fields come from the database. The applier
 * writes the column of a marked table, so a table without the column must have
 * no mark, and only the table knows which fields it gained.
 */
export function appSyncableNamespaceTables(
  db: RawDatabase,
  appId: string,
  syncable: AppSyncableDeclaration,
): AppSyncableTableInfo[] {
  const declared = syncable.tables.map((t): AppSyncableTableInfo => {
    const info = appSyncableTableInfo(t.name, t.columns);
    const stored = tableColumns(db, appSyncableTableName(appId, t.name));
    const recordsHlcs =
      !t.columns.some((c) => c.name === FIELD_HLCS_COLUMN) && stored.includes(FIELD_HLCS_COLUMN);
    const added = laterFields(stored);
    return {
      ...info,
      ...(recordsHlcs ? { fieldHlcs: true } : {}),
      ...(added.length > 0 ? { added } : {}),
    };
  });
  return syncable.files ? [...declared, FILE_RECORDS_TABLE_INFO] : declared;
}

/**
 * Create an app's syncable tables and register its namespace, from its
 * manifest's `appSpecificSyncable` block. Idempotent, so a node may run it on
 * every start.
 *
 * The desktop's local installer runs the same two halves as separate ledger
 * steps; a node that holds an app's private data without installing the app,
 * as Photos Mobile does, calls this once at bring-up. Both therefore create
 * identical tables.
 */
export function registerAppSyncableNamespace(
  db: RawDatabase,
  appId: string,
  syncable: AppSyncableDeclaration,
): void {
  createAppSyncableTables(db, appId, syncable.tables);
  if (syncable.files) createReservedFileRecordsTable(db, appId);
  upsertAppSyncableNamespace(
    db,
    appId,
    appSyncableNamespaceTables(db, appId, syncable),
    syncable.files === true,
  );
}
