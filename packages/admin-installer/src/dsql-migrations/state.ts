/**
 * Reads and writes of the cloud database's ledger and maintenance flag, over
 * any Postgres connection (STA-295, plan D7, D9). Dependency-free, so the
 * cloud data server's bundle, the operator's installer pool and the runner
 * share one set of statements.
 *
 * Grants (set by the runner before the first migration): `PUBLIC` reads both
 * tables; the installer role writes the flag; only `admin` writes the ledger.
 */
import { APP_DATA_MIGRATION_ID, CLOUD_LEDGER_TABLE, CLOUD_MAINTENANCE_TABLE } from "./catalog";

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
  /**
   * When an update set the flag, ISO 8601. The time also names the update that
   * holds the cloud: one that takes over adds a millisecond.
   */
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
 * its health checks with 503 "upgrading", once its cache expires. Answers the
 * flag's time, or null when another update holds the cloud already.
 */
export async function setMaintenance(
  run: SqlRunner,
  flag: { migrationId: string | null; build: string },
): Promise<string | null> {
  const { rows } = await run(
    `INSERT INTO ${CLOUD_MAINTENANCE_TABLE} (id, upgrading_since, migration_id, build)
     VALUES ('upgrade', $1, $2, $3)
     ON CONFLICT (id) DO NOTHING RETURNING upgrading_since`,
    [new Date().toISOString(), flag.migrationId, flag.build],
  );
  return rows[0] ? String(rows[0].upgrading_since) : null;
}

/**
 * Take over the flag that an earlier update set at `since`, so that update
 * can no longer clear it, should it still run on another computer. Answers
 * the flag's new time, one millisecond later, which still tells a backup from
 * before the hold from one after it. Null when the flag changed meanwhile.
 */
export async function takeOverMaintenance(run: SqlRunner, since: string): Promise<string | null> {
  const { rows } = await run(
    `UPDATE ${CLOUD_MAINTENANCE_TABLE} SET upgrading_since = $2
     WHERE id = 'upgrade' AND upgrading_since = $1 RETURNING upgrading_since`,
    [since, new Date(Date.parse(since) + 1).toISOString()],
  );
  return rows[0] ? String(rows[0].upgrading_since) : null;
}

/**
 * Clear the flag while it still carries `since`: the cloud serves again once
 * its cache expires. One statement checks and clears, so no other update can
 * take over in between. Answers false while another update holds the cloud.
 */
export async function clearMaintenance(run: SqlRunner, since: string): Promise<boolean> {
  const { rows } = await run(
    `DELETE FROM ${CLOUD_MAINTENANCE_TABLE}
     WHERE id = 'upgrade' AND upgrading_since = $1 RETURNING id`,
    [since],
  );
  return rows.length > 0 || (await readMaintenance(run)) === null;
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

/**
 * Throws until every app's tables are in `app_data` (MIGRATE-036). The schema
 * alone says too little: while the move runs, or after one that stopped, it
 * holds some of the tables. An install would then make the others, empty,
 * under the names that the move still needs, and a count would miss their rows.
 */
export async function requireAppDataMoved(run: SqlRunner): Promise<void> {
  const ledger = await readCloudLedger(run);
  if (!ledger?.some((row) => row.id === APP_DATA_MIGRATION_ID && row.finishedAt !== null))
    throw new CloudDatabaseBehindError();
}
