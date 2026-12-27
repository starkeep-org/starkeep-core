import { LOCAL_TABLES } from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { sql, type CompiledQuery } from "kysely";
import type { AppManifest, FileAccess, LabelKey } from "@starkeep/admin-manifest";
import { appSyncableTableName, sqliteCompiler as k } from "@starkeep/storage-sqlite";
import { parseAppSyncableTables, type AppSyncableTableInfo } from "@starkeep/common-data-api";

export type Operation = "install" | "uninstall";
export type StepStatus = "pending" | "done" | "failed";

type SqlParam = null | number | bigint | string | Uint8Array;

function run(db: RawDatabase, compiled: CompiledQuery): void {
  db.prepare(compiled.sql).run(...(compiled.parameters as SqlParam[]));
}

function all<T>(db: RawDatabase, compiled: CompiledQuery): T[] {
  return db.prepare(compiled.sql).all(...(compiled.parameters as SqlParam[])) as T[];
}

export function recordStep(
  db: RawDatabase,
  appId: string,
  operation: Operation,
  step: string,
  status: StepStatus,
  error?: string,
): void {
  run(
    db,
    k
      .insertInto(LOCAL_TABLES.appInstallSteps)
      .values({
        app_id: appId,
        operation,
        step,
        status,
        error: error ?? null,
        updated_at: sql`datetime('now')`,
      })
      .onConflict((oc) =>
        oc.columns(["app_id", "operation", "step"]).doUpdateSet((eb) => ({
          status: eb.ref("excluded.status"),
          error: eb.ref("excluded.error"),
          updated_at: sql`datetime('now')`,
        })),
      )
      .compile(),
  );
}

export function getCompletedSteps(
  db: RawDatabase,
  appId: string,
  operation: Operation,
): Set<string> {
  const rows = all<{ step: string }>(
    db,
    k
      .selectFrom(LOCAL_TABLES.appInstallSteps)
      .select("step")
      .where("app_id", "=", appId)
      .where("operation", "=", operation)
      .where("status", "=", "done")
      .compile(),
  );
  return new Set(rows.map((r) => r.step));
}

export function clearStepLedger(db: RawDatabase, appId: string): void {
  run(db, k.deleteFrom(LOCAL_TABLES.appInstallSteps).where("app_id", "=", appId).compile());
}

export interface InstallStepRow {
  operation: Operation;
  step: string;
  status: StepStatus;
  error: string | null;
  updatedAt: string;
}

export function listInstallSteps(db: RawDatabase, appId: string): InstallStepRow[] {
  const rows = all<{
    operation: string;
    step: string;
    status: string;
    error: string | null;
    updated_at: string;
  }>(
    db,
    k
      .selectFrom(LOCAL_TABLES.appInstallSteps)
      .select(["operation", "step", "status", "error", "updated_at"])
      .where("app_id", "=", appId)
      .orderBy("updated_at", "asc")
      .orderBy("operation", "asc")
      .orderBy("step", "asc")
      .compile(),
  );
  return rows.map((r) => ({
    operation: r.operation as Operation,
    step: r.step,
    status: r.status as StepStatus,
    error: r.error,
    updatedAt: r.updated_at,
  }));
}

const APP_REGISTRY_COLUMNS = [
  "app_id",
  "name",
  "version",
  "tier",
  "manifest",
  "status",
  "hmac_secret",
  "installed_at",
  "updated_at",
  "source_dir",
] as const;

export function appRegistryRow(db: RawDatabase, appId: string): RegisteredApp | null {
  const [row] = all<RegisteredAppRow>(
    db,
    k
      .selectFrom(LOCAL_TABLES.appRegistry)
      .select([...APP_REGISTRY_COLUMNS])
      .where("app_id", "=", appId)
      .compile(),
  );
  if (!row) return null;
  return toRegisteredApp(row);
}

export function listAppRegistry(db: RawDatabase): RegisteredApp[] {
  const rows = all<RegisteredAppRow>(
    db,
    k
      .selectFrom(LOCAL_TABLES.appRegistry)
      .select([...APP_REGISTRY_COLUMNS])
      .orderBy("installed_at", "asc")
      .compile(),
  );
  return rows.map(toRegisteredApp);
}

function toRegisteredApp(row: RegisteredAppRow): RegisteredApp {
  return {
    appId: row.app_id,
    name: row.name,
    version: row.version,
    tier: row.tier,
    manifest: JSON.parse(row.manifest) as AppManifest,
    status: row.status as RegisteredApp["status"],
    hmacSecret: row.hmac_secret,
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
    sourceDir: row.source_dir,
  };
}

export function insertAppRegistry(
  db: RawDatabase,
  appId: string,
  manifest: AppManifest,
  hmacSecret: string,
  sourceDir: string | null,
): void {
  run(
    db,
    k
      .insertInto(LOCAL_TABLES.appRegistry)
      .values({
        app_id: appId,
        name: manifest.name,
        version: manifest.version,
        tier: manifest.tier,
        manifest: JSON.stringify(manifest),
        status: "installing",
        hmac_secret: hmacSecret,
        source_dir: sourceDir,
      })
      .compile(),
  );
}

/**
 * Refresh an installed app's manifest and the columns derived from it.
 *
 * The row's identity survives: `hmac_secret` because re-minting it would strand
 * every signer holding the old one — the cloud verifier reads the local secret
 * through SSM, so a new secret 401s every signed request until the mirror step
 * runs — and `installed_at` because it records when the app arrived, not when
 * it was last reconciled. `status` is left to `setAppStatus`. `source_dir`
 * changes only when the caller names a folder.
 */
export function updateAppRegistryManifest(
  db: RawDatabase,
  appId: string,
  manifest: AppManifest,
  sourceDir: string | undefined,
): void {
  run(
    db,
    k
      .updateTable(LOCAL_TABLES.appRegistry)
      .set({
        name: manifest.name,
        version: manifest.version,
        tier: manifest.tier,
        manifest: JSON.stringify(manifest),
        ...(sourceDir !== undefined ? { source_dir: sourceDir } : {}),
        updated_at: sql`datetime('now')`,
      })
      .where("app_id", "=", appId)
      .compile(),
  );
}

export function setAppStatus(
  db: RawDatabase,
  appId: string,
  status: RegisteredApp["status"],
): void {
  run(
    db,
    k
      .updateTable(LOCAL_TABLES.appRegistry)
      .set({ status, updated_at: sql`datetime('now')` })
      .where("app_id", "=", appId)
      .compile(),
  );
}

export function deleteAppRegistry(db: RawDatabase, appId: string): void {
  run(db, k.deleteFrom(LOCAL_TABLES.appRegistry).where("app_id", "=", appId).compile());
}

/**
 * Writes one `platform_access_grants` row per declared Starkeep type (type_id =
 * `<category>/<format>`). Apps with `fileAccessAll` (only Starkeep Drive) write
 * no rows — the local data-server grants Drive all-access by app id (it cannot
 * enumerate `other/*` types). Mirrors the cloud `runAppInstallDdl` rule.
 */
export function insertAccessGrants(db: RawDatabase, appId: string, fileAccess: FileAccess[]): void {
  for (const entry of fileAccess) {
    for (const type of entry.types) {
      run(
        db,
        k
          .insertInto(LOCAL_TABLES.accessGrants)
          .values({
            app_id: appId,
            type_id: type,
            access: entry.access,
            metadata_write: entry.metadataWrite ? 1 : 0,
          })
          .onConflict((oc) =>
            oc.columns(["app_id", "type_id"]).doUpdateSet((eb) => ({
              access: eb.ref("excluded.access"),
              metadata_write: eb.ref("excluded.metadata_write"),
            })),
          )
          .compile(),
      );
    }
  }
}

export function deleteAccessGrants(db: RawDatabase, appId: string): void {
  run(db, k.deleteFrom(LOCAL_TABLES.accessGrants).where("app_id", "=", appId).compile());
}

/**
 * Writes one `platform_app_label_keys` row per manifest-declared label key. The
 * label write path rejects any key not in this table, so this is where an app's
 * publishable schema is fixed.
 *
 * Deletes rows for keys the manifest no longer declares, so an upgrade that
 * drops a key stops new writes to it. The *label rows* themselves survive that
 * — see `deleteAppLabelKeys` for why an undeclared key with live rows is the
 * intended steady state rather than corruption.
 */
export function insertAppLabelKeys(db: RawDatabase, appId: string, labelKeys: LabelKey[]): void {
  for (const entry of labelKeys) {
    run(
      db,
      k
        .insertInto(LOCAL_TABLES.appLabelKeys)
        .values({ app_id: appId, key: entry.key, description: entry.description })
        .onConflict((oc) =>
          oc.columns(["app_id", "key"]).doUpdateSet((eb) => ({
            description: eb.ref("excluded.description"),
          })),
        )
        .compile(),
    );
  }

  // An upgrade that removes a key must revoke it, not just fail to re-add it.
  const declared = labelKeys.map((e) => e.key);
  let stale = k.deleteFrom(LOCAL_TABLES.appLabelKeys).where("app_id", "=", appId);
  if (declared.length > 0) {
    stale = stale.where("key", "not in", declared);
  }
  run(db, stale.compile());
}

/**
 * Drops an app's declared keys on uninstall. **The label rows it wrote survive**,
 * matching the existing "common data outlives uninstall" principle — a reader
 * shouldn't lose annotations because the producer was temporarily removed, and
 * reinstalling re-exposes them.
 *
 * So live label rows can reference an undeclared key, and that is the intended
 * steady state: reads and reverse queries return them normally, new writes to
 * the key are rejected, and **retraction stays legal** (it is scoped by primary
 * key, which contains `app_id`). Refusing retraction here would strand rows the
 * app can no longer clean up — which is what the obvious implementation, one
 * that validates the key on every write path including retraction, would do.
 */
export function deleteAppLabelKeys(db: RawDatabase, appId: string): void {
  run(db, k.deleteFrom(LOCAL_TABLES.appLabelKeys).where("app_id", "=", appId).compile());
}

// The syncable tables themselves are created by storage-sqlite
// (`createAppSyncableTables`, `createReservedFileRecordsTable`), so a phone
// that holds an app's private data creates the same tables the desktop does.

export function dropAppSyncableTables(db: RawDatabase, appId: string, tableNames: string[]): void {
  for (const name of tableNames) {
    const fullName = appSyncableTableName(appId, name);
    db.exec(k.schema.dropTable(fullName).ifExists().compile().sql);
  }
}

export interface RegisteredApp {
  appId: string;
  name: string;
  version: string;
  tier: string;
  manifest: AppManifest;
  status: "installing" | "active" | "uninstalling";
  hmacSecret: string;
  installedAt: string;
  updatedAt: string;
  /**
   * The folder the app was installed from, pinned at Install. Null for a
   * built-in app, and for an app installed before the column existed until
   * it is reinstalled.
   */
  sourceDir: string | null;
}

interface RegisteredAppRow {
  app_id: string;
  name: string;
  version: string;
  tier: string;
  manifest: string;
  status: string;
  hmac_secret: string;
  installed_at: string;
  updated_at: string;
  source_dir: string | null;
}

/**
 * App data that outlived its app's uninstall.
 *
 * Uninstall keeps an app's syncable tables and its `apps/<appId>/` files, and
 * this row records them once the namespace row is gone. The table list comes
 * from the namespace at uninstall time, so deleting the data later does not
 * depend on a manifest that may no longer exist. The row exists only while no
 * app with this id is installed: a reinstall adopts the data and deletes it.
 */
export interface RetainedAppData {
  appId: string;
  name: string;
  /** Physical tables are `appSyncableTableName(appId, name)`. */
  tables: AppSyncableTableInfo[];
  filesEnabled: boolean;
  retainedAt: string;
}

interface RetainedAppDataRow {
  app_id: string;
  name: string;
  tables_json: string;
  files_enabled: number;
  retained_at: string;
}

const RETAINED_COLUMNS = ["app_id", "name", "tables_json", "files_enabled", "retained_at"] as const;

function toRetained(row: RetainedAppDataRow): RetainedAppData {
  return {
    appId: row.app_id,
    name: row.name,
    tables: parseAppSyncableTables(row.app_id, row.tables_json),
    filesEnabled: row.files_enabled === 1,
    retainedAt: row.retained_at,
  };
}

export function upsertRetainedAppData(
  db: RawDatabase,
  entry: Omit<RetainedAppData, "retainedAt">,
): void {
  run(
    db,
    k
      .insertInto(LOCAL_TABLES.retainedAppData)
      .values({
        app_id: entry.appId,
        name: entry.name,
        tables_json: JSON.stringify(entry.tables),
        files_enabled: entry.filesEnabled ? 1 : 0,
      })
      .onConflict((oc) =>
        oc.column("app_id").doUpdateSet((eb) => ({
          name: eb.ref("excluded.name"),
          tables_json: eb.ref("excluded.tables_json"),
          files_enabled: eb.ref("excluded.files_enabled"),
          retained_at: sql`datetime('now')`,
        })),
      )
      .compile(),
  );
}

export function getRetainedAppData(db: RawDatabase, appId: string): RetainedAppData | null {
  const [row] = all<RetainedAppDataRow>(
    db,
    k
      .selectFrom(LOCAL_TABLES.retainedAppData)
      .select([...RETAINED_COLUMNS])
      .where("app_id", "=", appId)
      .compile(),
  );
  return row ? toRetained(row) : null;
}

/** The text that describes an app's tables, of the installed app or of data that an uninstall kept. */
export function registeredTables(db: RawDatabase, appId: string): string | undefined {
  const textIn = (table: string) =>
    all<{ tables_json: string }>(
      db,
      k.selectFrom(table).select("tables_json").where("app_id", "=", appId).compile(),
    )[0]?.tables_json;
  return textIn(LOCAL_TABLES.appSyncableNamespaces) ?? textIn(LOCAL_TABLES.retainedAppData);
}

export function listRetainedAppData(db: RawDatabase): RetainedAppData[] {
  return all<RetainedAppDataRow>(
    db,
    k
      .selectFrom(LOCAL_TABLES.retainedAppData)
      .select([...RETAINED_COLUMNS])
      .orderBy("retained_at", "asc")
      .compile(),
  ).map(toRetained);
}

export function deleteRetainedAppData(db: RawDatabase, appId: string): void {
  run(db, k.deleteFrom(LOCAL_TABLES.retainedAppData).where("app_id", "=", appId).compile());
}

/**
 * Run `fn` in one SQLite transaction. The local installer's steps are
 * synchronous, so a step that must not stop half-way wraps itself in this.
 */
export function inTransaction(db: RawDatabase, fn: () => void): void {
  db.exec("BEGIN");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
