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
