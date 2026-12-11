/**
 * Reads and writes of the cloud database's ledger and maintenance flag, over
 * any Postgres connection (STA-295, plan D7, D9). Dependency-free, so the
 * cloud data server's bundle, the operator's installer pool and the runner
 * share one set of statements.
 *
 * Grants (set by the runner before the first migration): `PUBLIC` reads both
 * tables; the installer role writes the flag; only `admin` writes the ledger.
 */
import { CLOUD_LEDGER_TABLE, CLOUD_MAINTENANCE_TABLE } from "./catalog";

/** One parameterised statement against Postgres: `pg.Pool.query` fits. */
export type SqlRunner = (
  text: string,
  values?: unknown[],
) => Promise<{ rows: Array<Record<string, unknown>> }>;

export interface CloudLedgerRow {
  id: string;
  kind: "additive" | "breaking";
  startedAt: string;
  finishedAt: string | null;
  build: string;
}

export interface MaintenanceRow {
  /** When the update set the flag, ISO 8601. */
  upgradingSince: string;
  /** The breaking migration the update runs, or null before it starts. */
  migrationId: string | null;
  build: string | null;
}

async function platformTableExists(run: SqlRunner, table: string): Promise<boolean> {
  const { rows } = await run(
    `SELECT count(*)::int AS n FROM information_schema.tables
     WHERE table_schema = 'platform' AND table_name = $1`,
    [table],
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

/** Whether the ledger exists: a cluster from before the ledger has none. */
export async function ledgerExists(run: SqlRunner): Promise<boolean> {
  return platformTableExists(run, "schema_migrations");
}

/** The ledger's rows by ID, or null when the cluster has no ledger. */
export async function readCloudLedger(run: SqlRunner): Promise<CloudLedgerRow[] | null> {
  if (!(await ledgerExists(run))) return null;
  const { rows } = await run(
    `SELECT id, kind, started_at, finished_at, build FROM ${CLOUD_LEDGER_TABLE} ORDER BY id`,
  );
  return rows.map((r) => ({
    id: String(r.id),
    kind: r.kind === "breaking" ? "breaking" : "additive",
    startedAt: String(r.started_at),
    finishedAt:
      r.finished_at === null || r.finished_at === undefined ? null : String(r.finished_at),
    build: String(r.build),
  }));
}

/** The maintenance flag, or null when the cloud serves normally or has no flag table yet. */
export async function readMaintenance(run: SqlRunner): Promise<MaintenanceRow | null> {
  // The flag's own table, not the ledger's: the runner creates them in two
  // transactions, so a first run that stopped between them leaves a ledger
  // without a flag table, which the next install's run completes.
  if (!(await platformTableExists(run, "maintenance"))) return null;
  const { rows } = await run(
    `SELECT upgrading_since, migration_id, build FROM ${CLOUD_MAINTENANCE_TABLE} WHERE id = 'upgrade'`,
  );
  const r = rows[0];
  if (!r) return null;
  return {
    upgradingSince: String(r.upgrading_since),
    migrationId:
      r.migration_id === null || r.migration_id === undefined ? null : String(r.migration_id),
    build: r.build === null || r.build === undefined ? null : String(r.build),
  };
}

/**
 * Set the flag: from now on the cloud data server answers every route but
 * its health checks with 503 "upgrading", once its cache expires.
 */
export async function setMaintenance(
  run: SqlRunner,
  flag: { migrationId: string | null; build: string },
): Promise<void> {
  await run(
    `INSERT INTO ${CLOUD_MAINTENANCE_TABLE} (id, upgrading_since, migration_id, build)
     VALUES ('upgrade', $1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET migration_id = EXCLUDED.migration_id, build = EXCLUDED.build`,
    [new Date().toISOString(), flag.migrationId, flag.build],
  );
}

/** Clear the flag: the cloud serves again once its cache expires. */
export async function clearMaintenance(run: SqlRunner): Promise<void> {
  await run(`DELETE FROM ${CLOUD_MAINTENANCE_TABLE} WHERE id = 'upgrade'`);
}

/**
 * The cloud database lacks a registry table, because the database is on an
 * older upgrade than this checkout. Only `starkeep update --platform` runs
 * the upgrade.
 */
export class CloudDatabaseBehindError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "The cloud database needs an upgrade before this checkout can use it. " +
        "Run `starkeep update --platform`.",
      options,
    );
    this.name = "CloudDatabaseBehindError";
  }
}
