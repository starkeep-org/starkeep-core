import { LOCAL_TABLES } from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { compiler as qb } from "../query-builder.js";
import type {
  AppSyncableNamespace,
  AppSyncableTableInfo,
  AppSyncableNamespaceStore,
} from "@starkeep/common-data-api";
import { parseAppSyncableTables } from "@starkeep/common-data-api";

export type { AppSyncableNamespace, AppSyncableTableInfo };

// `<appId>_syncable_<table>` is what the manifest convention pins, but appIds
// may contain dashes (e.g. "cloud-data-server") which aren't legal SQLite
// identifiers. Normalize the same way as cloud-side PG roles.
function normalizeAppId(appId: string): string {
  return appId.toLowerCase().replace(/-/g, "_");
}

export function appSyncableTableName(appId: string, tableName: string): string {
  return `${normalizeAppId(appId)}_syncable_${tableName}`;
}

function rowToNamespace(r: {
  app_id: string;
  tables_json: string;
  files_enabled: number;
}): AppSyncableNamespace {
  const tables = parseAppSyncableTables(r.app_id, r.tables_json);
  return {
    appId: r.app_id,
    tables,
    filesEnabled: r.files_enabled === 1,
    tableNames: tables.map((t) => t.name),
  };
}

export function upsertAppSyncableNamespace(
  db: RawDatabase,
  appId: string,
  tables: AppSyncableTableInfo[],
  filesEnabled: boolean,
  sharedTables: readonly AppSyncableTableInfo[] = [],
): void {
  const shared = sharedTables.length > 0 ? JSON.stringify(sharedTables) : null;
  if (shared !== sharedTablesJson(db, appId)) reloadSharedCopies(db, appId);
  const query = qb
    .insertInto(LOCAL_TABLES.appSyncableNamespaces)
    .values({
      app_id: appId,
      tables_json: JSON.stringify(tables),
      files_enabled: filesEnabled ? 1 : 0,
      shared_tables_json: shared,
    })
    .onConflict((oc) =>
      oc.column("app_id").doUpdateSet((eb) => ({
        tables_json: eb.ref("excluded.tables_json"),
        files_enabled: eb.ref("excluded.files_enabled"),
        shared_tables_json: eb.ref("excluded.shared_tables_json"),
      })),
    )
    .compile();
  db.prepare(query.sql).run(...(query.parameters as (string | number | null)[]));
}

/** What the registry holds about the tables that all users of the app keep together. */
export function sharedTablesJson(db: RawDatabase, appId: string): string | null {
  const query = qb
    .selectFrom(LOCAL_TABLES.appSyncableNamespaces)
    .select("shared_tables_json")
    .where("app_id", "=", appId)
    .compile();
  const row = db.prepare(query.sql).get(...(query.parameters as string[])) as
    | { shared_tables_json: string | null }
    | undefined;
  return row?.shared_tables_json ?? null;
}

/**
 * Let every entry of the app's copies come again. The mark says what a copy has
 * for the tables and fields of the earlier version of the app alone.
 */
function reloadSharedCopies(db: RawDatabase, appId: string): void {
  const query = qb
    .updateTable(LOCAL_TABLES.appSharedCopies)
    .set({ mark: null })
    .where("app_id", "=", appId)
    .compile();
  db.prepare(query.sql).run(...(query.parameters as (string | null)[]));
}

/**
 * The tables that all users of one app keep together, or null for an app that
 * declares none. They come from a column of their own, so a request for a
 * person's own rows never learns them, and the reverse.
 */
export function getSharedNamespace(db: RawDatabase, appId: string): AppSyncableNamespace | null {
  const json = sharedTablesJson(db, appId);
  const tables = json === null ? [] : parseAppSyncableTables(appId, json);
  if (tables.length === 0) return null;
  return { appId, tables, filesEnabled: false, tableNames: tables.map((t) => t.name) };
}

/**
 * Set the later fields of one table in the app's registry row. A database
 * without the row, as in a first install, has nothing to set. The row stays as
 * it is otherwise, also one that is too old for {@link getAppSyncableNamespace}.
 */
export function registerLaterFields(
  db: RawDatabase,
  appId: string,
  table: string,
  added: readonly string[],
): void {
  const read = qb
    .selectFrom(LOCAL_TABLES.appSyncableNamespaces)
    .select("tables_json")
    .where("app_id", "=", appId)
    .compile();
  const row = db.prepare(read.sql).get(...(read.parameters as string[])) as
    | { tables_json: string }
    | undefined;
  if (!row) return;
  const tables = JSON.parse(row.tables_json) as AppSyncableTableInfo[];
  const write = qb
    .updateTable(LOCAL_TABLES.appSyncableNamespaces)
    .set({
      tables_json: JSON.stringify(tables.map((t) => (t.name === table ? { ...t, added } : t))),
    })
    .where("app_id", "=", appId)
    .compile();
  db.prepare(write.sql).run(...(write.parameters as string[]));
}

export function deleteAppSyncableNamespace(db: RawDatabase, appId: string): void {
  const query = qb
    .deleteFrom(LOCAL_TABLES.appSyncableNamespaces)
    .where("app_id", "=", appId)
    .compile();
  db.prepare(query.sql).run(...(query.parameters as string[]));
}

export function getAppSyncableNamespace(
  db: RawDatabase,
  appId: string,
): AppSyncableNamespace | null {
  const query = qb
    .selectFrom(LOCAL_TABLES.appSyncableNamespaces)
    .select(["app_id", "tables_json", "files_enabled"])
    .where("app_id", "=", appId)
    .compile();
  const row = db.prepare(query.sql).get(...(query.parameters as string[])) as
    | { app_id: string; tables_json: string; files_enabled: number }
    | undefined;
  if (!row) return null;
  return rowToNamespace(row);
}

export function listAppSyncableNamespaces(db: RawDatabase): AppSyncableNamespace[] {
  const query = qb
    .selectFrom(LOCAL_TABLES.appSyncableNamespaces)
    .select(["app_id", "tables_json", "files_enabled"])
    .compile();
  const rows = db.prepare(query.sql).all() as Array<{
    app_id: string;
    tables_json: string;
    files_enabled: number;
  }>;
  return rows.map(rowToNamespace);
}

/**
 * Object-oriented wrapper over the free functions above — implements the
 * `AppSyncableNamespaceStore` interface required by `createAppSpecificFactory`
 * and the sync applier.
 */
export class SqliteAppSyncableNamespaceStore implements AppSyncableNamespaceStore {
  constructor(private readonly db: RawDatabase) {}

  get(appId: string): AppSyncableNamespace | null {
    return getAppSyncableNamespace(this.db, appId);
  }

  list(): AppSyncableNamespace[] {
    return listAppSyncableNamespaces(this.db);
  }
}
