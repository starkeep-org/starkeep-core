import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import type { AppSyncableNamespace, AppSyncableNamespaceStore } from "@starkeep/sync-engine";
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
 * The tables that all users of one app keep together, or null for an app that
 * declares none. They come from a column of their own, so a request for a
 * person's own rows never learns them, and the reverse.
 */
export async function loadSharedNamespace(
  client: DatabaseClient,
  appId: string,
): Promise<AppSyncableNamespace | null> {
  const query = qb
    .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
    .select("shared_tables_json")
    .where("app_id", "=", appId)
    .compile();
  const { rows } = await withOccRetry("namespaces.shared", () =>
    client.query(query.sql, [...query.parameters]),
  );
  const json = rows[0]?.["shared_tables_json"];
  if (typeof json !== "string") return null;
  const tables = parseAppSyncableTables(appId, json);
  if (tables.length === 0) return null;
  return { appId, tables, filesEnabled: false, tableNames: tables.map((t) => t.name) };
}

/**
 * Whether the app's installed version declares files that all its users keep
 * together. A version without them leaves the table of the files, so the table
 * alone says nothing.
 */
export async function keepsSharedFiles(client: DatabaseClient, appId: string): Promise<boolean> {
  const query = qb
    .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
    .select("shared_files_enabled")
    .where("app_id", "=", appId)
    .compile();
  const { rows } = await withOccRetry("namespaces.sharedFiles", () =>
    client.query(query.sql, [...query.parameters]),
  );
  return rows[0]?.["shared_files_enabled"] === true;
}
