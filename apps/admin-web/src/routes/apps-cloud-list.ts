/**
 * Cloud install registry read endpoint.
 *
 * POST with the user's STS credentials in the body; returns the list of
 * currently-installed cloud apps from `platform.app_registry`, each with the
 * surfaces installed on top of its data side: the web app and the mobile app.
 * This is the single source of truth for "which apps are installed in this
 * cloud stack" — the orchestrator's register_app step writes to it on install
 * completion, and delete_app_registry removes the row on uninstall.
 *
 * The connection is `openInstallerPool` in `src/lib/installer-dsql.ts`.
 *
 * The cloud database's ledger is read first. A database behind this
 * checkout, or ahead of it by an upgrade that changed stored data, answers
 * 409 with the command that fixes it instead of a database error
 * (STA-295, MIGRATE-018, MIGRATE-019). A database ahead by upgrades that
 * only added tables lists as before (MIGRATE-020).
 */

import { listCloudApps } from "@starkeep/operator/cloud-registry";
import { readConfig } from "@starkeep/operator/config";
import { CLOUD_MIGRATION_CATALOG } from "@starkeep/admin-installer/dsql-migrations/catalog";
import { readCloudLedger } from "@starkeep/admin-installer/dsql-migrations/state";
import { aheadMessage, behindMessage, CLOUD_STORE, compareLedger } from "@starkeep/storage-adapter";
import { openInstallerPool } from "../lib/installer-dsql";

/** Why this checkout's admin-web cannot read the cloud database, or null. */
export function cloudDatabaseRefusal(
  ledger: Awaited<ReturnType<typeof readCloudLedger>>,
  catalog: ReadonlyArray<{ id: string; kind: "additive" | "breaking" }> = CLOUD_MIGRATION_CATALOG,
): string | null {
  const comparison = compareLedger([...catalog], ledger ?? []);
  if (comparison.unknownBreaking) {
    return aheadMessage(CLOUD_STORE, comparison.unknownBreaking.id, "this checkout");
  }
  if (comparison.pending.length > 0) {
    const newest = catalog[catalog.length - 1]!.id;
    return behindMessage(CLOUD_STORE, comparison.head, newest);
  }
  return null;
}

// The row shapes and the comparison with the folder live in
// `@starkeep/operator/cloud-registry`, which the CLI's `list` reads too.
export { behindFolder, registryApp, type RegistryDbRow } from "@starkeep/operator/cloud-registry";

export async function POST(req: Request) {
  const opened = await openInstallerPool(req);
  if (opened instanceof Response) return opened;
  const { pool } = opened;

  try {
    const refusal = cloudDatabaseRefusal(
      await readCloudLedger((text, values) => pool.query(text, values)),
    );
    if (refusal) return Response.json({ error: refusal, database: true }, { status: 409 });
    const apps = await listCloudApps(pool, readConfig() ?? {});
    return Response.json({ apps: apps.map(({ folder: _folder, ...app }) => app) });
  } catch (err) {
    return Response.json(
      { error: `DSQL query failed: ${err instanceof Error ? err.message : String(err)}` },
      { status: 502 },
    );
  } finally {
    await pool.end().catch(() => {});
  }
}
