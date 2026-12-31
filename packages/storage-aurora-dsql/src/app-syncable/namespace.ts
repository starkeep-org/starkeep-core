import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import type {
  AppSyncableNamespace,
  AppSyncableNamespaceStore,
  AppSyncableTableInfo,
} from "@starkeep/sync-engine";
import { parseAppSyncableTables } from "@starkeep/sync-engine";
import type { DatabaseClient } from "../types.js";
import { withOccRetry } from "../occ-retry.js";
import { compiler as qb } from "../query-builder.js";

/**
 * DSQL-backed implementation of `AppSyncableNamespaceStore`.
 * Reads `platform.app_syncable_namespaces` which is populated by `runAppInstallDdl`.
 */
export class DsqlAppSyncableNamespaceStore implements AppSyncableNamespaceStore {
  private cache: Map<string, AppSyncableNamespace> | null = null;

  constructor(private readonly client: DatabaseClient) {}

  get(appId: string): AppSyncableNamespace | null {
    return this.getCache().get(appId) ?? null;
  }

  list(): AppSyncableNamespace[] {
    return Array.from(this.getCache().values());
  }

  /** Force a re-read from DSQL (call after an install/uninstall). */
  invalidate(): void {
    this.cache = null;
  }

  private getCache(): Map<string, AppSyncableNamespace> {
    if (!this.cache) {
      throw new Error("DsqlAppSyncableNamespaceStore: load() must be called before get/list");
    }
    return this.cache;
  }

  async load(): Promise<void> {
    const query = qb
      .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
      .select(["app_id", "tables_json", "files_enabled"])
      .compile();
    const result = await withOccRetry("namespaces.load", () =>
      this.client.query(query.sql, [...query.parameters]),
    );
    this.cache = new Map();
    for (const row of result.rows) {
      const tables = parseAppSyncableTables(row["app_id"] as string, row["tables_json"] as string);
      const ns: AppSyncableNamespace = {
        appId: row["app_id"] as string,
        tables,
        filesEnabled: Boolean(row["files_enabled"]),
        tableNames: tables.map((t) => t.name),
      };
      this.cache.set(ns.appId, ns);
    }
  }
}

/**
 * The tables that all users of one app keep together. They come from a column
 * of their own, so a request for a person's own rows never learns them, and the
 * reverse. Null means that the registry has no entry for the app. An uninstall
 * removes the entry before the app's credential, and a reinstall writes the
 * credential first, so such an app can still get requests.
 */
export function loadSharedTables(
  client: DatabaseClient,
  appId: string,
): Promise<AppSyncableTableInfo[] | null> {
  return registeredTables(client, appId, "shared_tables_json");
}

async function registeredTables(
  client: DatabaseClient,
  appId: string,
  column: "shared_tables_json" | "group_tables_json",
): Promise<AppSyncableTableInfo[] | null> {
  const query = qb
    .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
    .select(column)
    .where("app_id", "=", appId)
    .compile();
  const { rows } = await withOccRetry("namespaces.shared", () =>
    client.query(query.sql, [...query.parameters]),
  );
  if (rows.length === 0) return null;
  const json = rows[0]![column];
  return typeof json === "string" ? parseAppSyncableTables(appId, json) : [];
}

/** The same tables as a namespace, or null for an app that declares none. */
export async function loadSharedNamespace(
  client: DatabaseClient,
  appId: string,
): Promise<AppSyncableNamespace | null> {
  return namespaceOf(appId, await loadSharedTables(client, appId));
}

/**
 * The tables whose entries belong to groups, or null for an app that declares
 * none. No table stands both here and in {@link loadSharedNamespace}.
 */
export async function loadGroupNamespace(
  client: DatabaseClient,
  appId: string,
): Promise<AppSyncableNamespace | null> {
  return namespaceOf(appId, await registeredTables(client, appId, "group_tables_json"));
}

function namespaceOf(
  appId: string,
  tables: AppSyncableTableInfo[] | null,
): AppSyncableNamespace | null {
  if (tables === null || tables.length === 0) return null;
  return { appId, tables, filesEnabled: false, tableNames: tables.map((t) => t.name) };
}

/**
 * Whether the app's installed version declares files that all its users keep
 * together. A version without them leaves the table of the files, so the table
 * alone says nothing.
 */
export function keepsSharedFiles(client: DatabaseClient, appId: string): Promise<boolean> {
  return declaresFiles(client, appId, "shared_files_enabled");
}

/** The same for files that belong to groups. Neither answer says anything about the other. */
export function keepsGroupFiles(client: DatabaseClient, appId: string): Promise<boolean> {
  return declaresFiles(client, appId, "group_files_enabled");
}

async function declaresFiles(
  client: DatabaseClient,
  appId: string,
  column: "shared_files_enabled" | "group_files_enabled",
): Promise<boolean> {
  const query = qb
    .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
    .select(column)
    .where("app_id", "=", appId)
    .compile();
  const { rows } = await withOccRetry("namespaces.sharedFiles", () =>
    client.query(query.sql, [...query.parameters]),
  );
  return rows[0]?.[column] === true;
}
