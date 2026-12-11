/**
 * The installed apps' recorded manifests, on either side of the migration
 * that moves the registry (STA-295, plan C6). `registry.ts` reads the
 * checkout's layout alone, and the platform update refreshes the apps' roles
 * before that migration runs.
 */
import type { AppManifest } from "@starkeep/admin-manifest";
import type { SqlRunner } from "./dsql-migrations/state";

export interface RecordedApp {
  appId: string;
  /** Null for a row that predates the stored manifest. */
  manifest: AppManifest | null;
}

/**
 * The registry's schema after `0002_common_data`, before it, and between its
 * steps: a run that stopped there finishes at the next update.
 */
const REGISTRY_SCHEMAS = ["platform", "shared", "common_data"] as const;

export async function readRecordedApps(run: SqlRunner): Promise<RecordedApp[]> {
  const { rows: tables } = await run(
    `SELECT table_schema FROM information_schema.tables
     WHERE table_name = 'app_registry' AND table_schema = ANY($1)`,
    [[...REGISTRY_SCHEMAS]],
  );
  const found = new Set(tables.map((r) => String(r.table_schema)));
  const schema = REGISTRY_SCHEMAS.find((s) => found.has(s));
  if (!schema) throw new Error("The cloud database holds no app registry.");
  const { rows } = await run(`SELECT app_id, manifest FROM ${schema}.app_registry ORDER BY app_id`);
  return rows.map((r) => ({
    appId: String(r.app_id),
    manifest:
      typeof r.manifest === "string"
        ? (JSON.parse(r.manifest) as AppManifest)
        : ((r.manifest as AppManifest | null | undefined) ?? null),
  }));
}
