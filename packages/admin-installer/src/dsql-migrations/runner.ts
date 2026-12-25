/**
 * The cloud database's migration runner (STA-295, plan D4, D7).
 *
 * Runs over the installer's `admin` connection inside the cloud data server
 * install. Aurora DSQL allows one DDL statement per transaction and 3,000
 * rows per transaction, so every statement runs on its own, and row updates
 * run in batches. A migration's ledger row is written with `started_at`
 * first and `finished_at` after its last step, so a run that stopped shows,
 * and the next run repeats the migration's idempotent steps.
 *
 * - A new cluster (no Starkeep tables) runs every migration in order, the
 *   breaking ones without a question, because it holds nothing they could
 *   change. Before the first one it records `cleanup/<id>` for each breaking
 *   migration. The rows also tell a later run that a first run stopped
 *   partway: `initializeCloudSchema` replays the whole run after a transient
 *   conflict.
 * - A cluster with tables and no ledger is adopted: the runner checks that
 *   `shared.records` holds its key columns, then runs the baseline, whose
 *   guards add the columns earlier builds added, and stamps `0001_baseline`.
 *   A cluster that matches no layout is refused before any change.
 * - A cluster whose ledger holds a breaking migration this build does not
 *   know is refused before any change, and so is a pending breaking
 *   migration the caller did not allow (CLOUD-SETUP-218).
 * - A pending migration that moves stored files is refused before any change
 *   unless the caller copied them, because this connection reaches no file.
 * - A migration with `afterDeploy` waits for the run after the deploy, unless a
 *   pending breaking migration comes after it: the cloud then serves nobody
 *   until the new code is live.
 */
import { CompiledQuery, type Kysely } from "kysely";
import type { AppSyncableTableInfo } from "@starkeep/common-data-api";
import { cloudAppTable } from "@starkeep/protocol-primitives";
import {
  BASELINE_ID,
  CLOUD_STORE,
  MigrationError,
  NEEDS_UPDATE_COMMAND_MESSAGE,
  aheadMessage,
  cannotRunMessage,
  compareLedger,
  createdLine,
  currentLine,
  failedMessage,
  isBreaking,
  kindOf,
  movesObjects,
  newestKnown,
  objectsNotMovedMessage,
  ranLine,
  recordedLine,
  refuseStepKinds,
  unknownLayoutMessage,
  upgradedLine,
  type Migration,
  type MigrationStep,
  type MigrationStepKind,
} from "@starkeep/storage-adapter";
import { CLOUD_LEDGER_TABLE, CLOUD_MAINTENANCE_TABLE, cleanupId } from "./catalog";
import { quotedAppTable } from "../cloud-app-tables";
import { USER_DATA_OWNER_APP_ID } from "../temp-policies";
import { appRolePrefix, gatherAppTables, whyTablesCannotGather } from "./gather-app-tables";
import { readCloudLedger, type SqlRunner } from "./state";
import { CLOUD_MIGRATIONS } from "./migrations";

export type CloudMigrationEvent =
  | { type: "upgrading"; migration: string }
  | { type: "line"; message: string };

export interface CloudMigrateOptions {
  /** The build that runs the migrations, recorded in the ledger. */
  build?: string;
  /** The cloud's migrations. Defaults to `CLOUD_MIGRATIONS`; tests inject others. */
  migrations?: readonly Migration[];
  /** Run a pending breaking migration. Only `starkeep update --platform` passes it. */
  allowBreaking?: boolean;
  /**
   * Run the pending migrations before the first breaking one, and stop there
   * without refusing. `starkeep update --platform` passes it for a cloud
   * from before the ledger, whose code never reads the maintenance flag: the
   * install then deploys code that holds the cloud, and a second install
   * runs the breaking migration (R59, CLOUD-SETUP-228).
   */
  stopBeforeBreaking?: boolean;
  /** The run comes before the deploy, and leaves the `afterDeploy` migrations to the one after it. */
  beforeDeploy?: boolean;
  /** The migrations whose stored files the caller already copied to their new keys. */
  objectsMoved?: readonly string[];
  onEvent?: (event: CloudMigrationEvent) => void;
  /** Rows per transaction in a batched step; 1,000 keeps under DSQL's 3,000-row limit. */
  batchSize?: number;
}

export interface CloudMigrateResult {
  outcome: "created" | "recorded" | "upgraded" | "current";
  head: string | null;
  ran: string[];
  /** The pending migrations that wait for the run after the deploy. */
  deferred: string[];
}

interface RunnerInput extends CloudMigrateOptions {
  /** The installer's Postgres role, which may write the flag. */
  installer: string;
  /** Migration `0001_baseline`'s DDL. */
  baseline: () => Promise<void>;
}

const SQLITE_ONLY: ReadonlySet<MigrationStepKind> = new Set(["renameIndex"]);

/** The tables whose presence marks a cluster as Starkeep's, in the schemas the baseline creates. */
const STARKEEP_SCHEMAS = ["shared", "public_sharing", "delegation", "platform"];

/** The columns every layout of `shared.records` has held. */
const RECORDS_KEY_COLUMNS = [
  "user_id",
  "id",
  "type",
  "object_storage_key",
  "updated_at",
  "node_id",
];

const IDENT = /^[a-z_][a-z0-9_]*$/;

function quoted(name: string): string {
  return name
    .split(".")
    .map((part) => {
      if (!IDENT.test(part)) throw new Error(`${name} is not a plain SQL identifier.`);
      return `"${part}"`;
    })
    .join(".");
}

function splitName(name: string): { schema: string; table: string } {
  const [schema, table] = name.includes(".") ? name.split(".") : ["public", name];
  return { schema: schema!, table: table! };
}

/** A {@link SqlRunner} over a Kysely connection. */
export function kyselyRunner(db: Kysely<never>): SqlRunner {
  return async (text, values = []) => {
    const result = await db.executeQuery(CompiledQuery.raw(text, values));
    return { rows: result.rows as Array<Record<string, unknown>> };
  };
}

async function affected(db: Kysely<never>, text: string, values: unknown[]): Promise<number> {
  const result = await db.executeQuery(CompiledQuery.raw(text, values));
  return Number(result.numAffectedRows ?? 0n);
}

export async function columnsOf(run: SqlRunner, name: string): Promise<string[]> {
  const { schema, table } = splitName(name);
  const { rows } = await run(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
    [schema, table],
  );
  return rows.map((r) => String(r.column_name));
}

async function starkeepTableCount(run: SqlRunner): Promise<number> {
  const { rows } = await run(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = ANY($1)`,
    [STARKEEP_SCHEMAS],
  );
  return Number(rows[0]?.n ?? 0);
}

async function schemaExists(run: SqlRunner, schema: string): Promise<boolean> {
  const { rows } = await run(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1`, [
    schema,
  ]);
  return Number(rows[0]?.n ?? 0) > 0;
}

/**
 * Record that the cluster holds nothing from before these migrations: a new
 * cluster never did, and a cleanup deleted it.
 */
export async function recordNothingToCleanUp(
  run: SqlRunner,
  migrationIds: readonly string[],
  build: string,
): Promise<void> {
  const ids = migrationIds.map(cleanupId);
  if (ids.length === 0) return;
  // One statement, so a stop leaves every row or none. Additive, because the
  // row itself changes no stored data, and a `--to` guard refuses only
  // breaking rows it does not know.
  const values = ids.map((_, i) => `($${i + 3}, 'additive', $1, $1, $2)`).join(", ");
  await run(
    `INSERT INTO ${CLOUD_LEDGER_TABLE} (id, kind, started_at, finished_at, build)
     VALUES ${values} ON CONFLICT (id) DO NOTHING`,
    [new Date().toISOString(), build, ...ids],
  );
}

async function ensurePlatformTables(run: SqlRunner, installer: string): Promise<void> {
  // The probe, because a database that holds all 10 schemas may refuse the
  // statement even for one that it has.
  if (!(await schemaExists(run, "platform"))) await run(`CREATE SCHEMA IF NOT EXISTS platform`);
  for (const statement of [
    `CREATE TABLE IF NOT EXISTS ${CLOUD_LEDGER_TABLE} (
       id text PRIMARY KEY,
       kind text NOT NULL CHECK (kind IN ('additive', 'breaking')),
       started_at text NOT NULL,
       finished_at text,
       build text NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS ${CLOUD_MAINTENANCE_TABLE} (
       id text PRIMARY KEY CHECK (id = 'upgrade'),
       upgrading_since text NOT NULL,
       migration_id text,
       build text
     )`,
    `GRANT USAGE ON SCHEMA platform TO PUBLIC`,
    `GRANT SELECT ON ${CLOUD_LEDGER_TABLE} TO PUBLIC`,
    `GRANT SELECT ON ${CLOUD_MAINTENANCE_TABLE} TO PUBLIC`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLOUD_MAINTENANCE_TABLE} TO ${quoted(installer)}`,
  ]) {
    await run(statement);
  }
}

/**
 * The database roles that a `grant` step may name by a placeholder. Their names
 * start with the stack's prefix, and a released migration never changes.
 */
function rolesOfStack(installer: string): Record<string, string> {
  return {
    "{installer}": installer,
    "{drive}": `${appRolePrefix(installer)}${USER_DATA_OWNER_APP_ID.replace(/-/g, "_")}`,
  };
}

/** Every `{…}` of a grant statement. */
const placeholdersOf = (sql: string): string[] => sql.match(/\{[^}]*\}/g) ?? [];

/**
 * Run a `grant` step. A new cluster has no role of Drive's yet, so the step
 * leaves that grant to Drive's install, which repeats it (`runAppInstallDdl`).
 */
async function applyGrant(run: SqlRunner, sql: string, installer: string): Promise<void> {
  const roles = rolesOfStack(installer);
  let statement = sql;
  for (const placeholder of placeholdersOf(sql)) {
    const role = roles[placeholder]!;
    if (placeholder === "{drive}") {
      const { rows } = await run(`SELECT rolname FROM pg_roles WHERE rolname = $1`, [role]);
      if (rows.length === 0) return;
    }
    statement = statement.replace(placeholder, quoted(role));
  }
  await run(statement);
}

/** How often an install may change an app's entry while the migration adds the app's columns. */
const REGISTRY_ATTEMPTS = 5;

/**
 * Run an `addFieldHlcs` step for one app: each table gains the column in a
 * transaction of its own, and one update then sets the marks. The update lands
 * only on the entry that was read, because an install of the app may write
 * another one meanwhile.
 */
async function addFieldHlcsOfApp(
  db: Kysely<never>,
  run: SqlRunner,
  step: Extract<MigrationStep, { kind: "addFieldHlcs" }>,
  appId: string,
): Promise<void> {
  const registry = quoted(step.registry);
  for (let attempt = 1; attempt <= REGISTRY_ATTEMPTS; attempt += 1) {
    const { rows } = await run(`SELECT tables_json FROM ${registry} WHERE app_id = $1`, [appId]);
    // An uninstall removed the app since the step listed it.
    if (!rows[0]) return;
    const before = String(rows[0].tables_json);
    const tables: AppSyncableTableInfo[] = [];
    for (const info of JSON.parse(before) as AppSyncableTableInfo[]) {
      const declares = !info.columns || info.columns.some((c) => c.name === step.column);
      const have =
        declares || step.except.includes(info.name)
          ? []
          : await columnsOf(run, cloudAppTable(appId, info.name));
      if (have.length === 0) {
        tables.push(info);
        continue;
      }
      if (!have.includes(step.column)) {
        await run(
          `ALTER TABLE ${quotedAppTable(appId, info.name)} ADD COLUMN IF NOT EXISTS ${quoted(step.column)} text`,
        );
      }
      tables.push({ ...info, fieldHlcs: true });
    }
    const after = JSON.stringify(tables);
    if (after === before) return;
    const landed = await affected(
      db,
      `UPDATE ${registry} SET tables_json = $1 WHERE app_id = $2 AND tables_json = $3`,
      [after, appId, before],
    );
    if (landed > 0) return;
  }
  throw new Error(`the tables of the app ${appId} kept changing`);
}

async function applyStep(
  db: Kysely<never>,
  run: SqlRunner,
  step: MigrationStep,
  input: RunnerInput,
): Promise<void> {
  const batch = input.batchSize ?? 1000;
  switch (step.kind) {
    case "baseline":
      await input.baseline();
      return;
    case "createTable":
      await run(step.sql);
      return;
    case "grant":
      await applyGrant(run, step.sql, input.installer);
      return;
    case "moveObjects":
      // The caller copied the files; `migrateCloudDatabase` checked that it said so.
      return;
    case "renameIndex":
      throw new Error("the cloud database renames no index");
    case "addFieldHlcs": {
      if ((await columnsOf(run, step.registry)).length === 0) return;
      const { rows } = await run(`SELECT app_id FROM ${quoted(step.registry)} ORDER BY app_id`);
      for (const row of rows) await addFieldHlcsOfApp(db, run, step, String(row.app_id));
      return;
    }
    case "renameSchema": {
      if (!(await schemaExists(run, step.from))) return;
      if (await schemaExists(run, step.to)) {
        throw new Error(`the schemas ${step.from} and ${step.to} both exist`);
      }
      await run(`ALTER SCHEMA ${quoted(step.from)} RENAME TO ${quoted(step.to)}`);
      return;
    }
    case "gatherAppTables":
      await gatherAppTables(run, step, input.installer);
      return;
    case "createIndex":
      if ((await columnsOf(run, step.table)).length === 0) return;
      await run(
        `CREATE INDEX ASYNC IF NOT EXISTS ${quoted(step.name)} ON ${quoted(step.table)} (${step.columns
          .map(quoted)
          .join(", ")})`,
      );
      return;
    case "addColumn":
      if ((await columnsOf(run, step.table)).length === 0) return;
      await run(
        `ALTER TABLE ${quoted(step.table)} ADD COLUMN IF NOT EXISTS ${quoted(step.column)} ${step.type}`,
      );
      return;
    case "backfill": {
      if ((await columnsOf(run, step.table)).length === 0) return;
      const key = step
        .key!.split(",")
        .map((k) => quoted(k.trim()))
        .join(", ");
      const t = quoted(step.table);
      while (
        (await affected(
          db,
          `UPDATE ${t} SET ${step.set} WHERE (${key}) IN (SELECT ${key} FROM ${t} WHERE ${step.where} LIMIT ${batch})`,
          [],
        )) > 0
      );
      return;
    }
    case "renameTable": {
      const from = splitName(step.from);
      const target = step.toSchema ?? from.schema;
      let current = step.from;
      if (step.to !== from.table) {
        const renamed = `${from.schema}.${step.to}`;
        if (
          (await columnsOf(run, step.from)).length > 0 &&
          (await columnsOf(run, renamed)).length === 0
        ) {
          await run(`ALTER TABLE ${quoted(step.from)} RENAME TO ${quoted(step.to)}`);
        }
        current = renamed;
      }
      if (target !== from.schema) {
        const moved = `${target}.${step.to}`;
        if (
          (await columnsOf(run, current)).length > 0 &&
          (await columnsOf(run, moved)).length === 0
        ) {
          await run(`ALTER TABLE ${quoted(current)} SET SCHEMA ${quoted(target)}`);
        }
      }
      return;
    }
    case "renameColumn": {
      const have = await columnsOf(run, step.table);
      if (!have.includes(step.from) || have.includes(step.to)) return;
      await run(
        `ALTER TABLE ${quoted(step.table)} RENAME COLUMN ${quoted(step.from)} TO ${quoted(step.to)}`,
      );
      return;
    }
    case "rewriteKeyPrefix": {
      if (!(await columnsOf(run, step.table)).includes(step.column)) return;
      const key = step.key
        .split(",")
        .map((k) => quoted(k.trim()))
        .join(", ");
      const t = quoted(step.table);
      const c = quoted(step.column);
      while (
        (await affected(
          db,
          `UPDATE ${t} SET ${c} = $1 || substr(${c}, $2) WHERE (${key}) IN (SELECT ${key} FROM ${t} WHERE left(${c}, $3) = $4 LIMIT ${batch})`,
          [step.to, step.from.length + 1, step.from.length, step.from],
        )) > 0
      );
      return;
    }
  }
}

async function runMigration(
  db: Kysely<never>,
  run: SqlRunner,
  migration: Migration,
  input: RunnerInput,
): Promise<void> {
  input.onEvent?.({ type: "upgrading", migration: migration.id });
  try {
    await run(
      `INSERT INTO ${CLOUD_LEDGER_TABLE} (id, kind, started_at, finished_at, build)
       VALUES ($1, $2, $3, NULL, $4)
       ON CONFLICT (id) DO UPDATE SET finished_at = NULL, build = EXCLUDED.build`,
      [migration.id, kindOf(migration), new Date().toISOString(), input.build ?? "unknown"],
    );
    for (const step of migration.steps) await applyStep(db, run, step, input);
    await run(`UPDATE ${CLOUD_LEDGER_TABLE} SET finished_at = $1 WHERE id = $2`, [
      new Date().toISOString(),
      migration.id,
    ]);
  } catch (err) {
    throw new MigrationError(
      "FAILED",
      failedMessage(migration.id, err instanceof Error ? err.message : String(err)),
      migration.id,
      { cause: err },
    );
  }
}

/**
 * What in the database stops one of `migrations`, found before any change, so
 * that the operator's update can say so before it asks, backs up or takes the
 * cloud down. Reads the catalog only, which every role may.
 */
export async function whyMigrationsCannotRun(
  run: SqlRunner,
  migrations: readonly Migration[],
  installer: string,
): Promise<{ migrationId: string; message: string } | null> {
  for (const { id, steps } of migrations) {
    for (const step of steps) {
      if (step.kind !== "gatherAppTables") continue;
      const reason = await whyTablesCannotGather(run, step, installer);
      if (reason) return { migrationId: id, message: cannotRunMessage(id, reason) };
    }
  }
  return null;
}

/**
 * Bring the cloud database to the newest migration this build knows. Throws
 * a {@link MigrationError}: `UNKNOWN_LAYOUT`, `AHEAD_BREAKING`,
 * `NEEDS_CONFIRMATION`, `OBJECTS_NOT_MOVED` and `CANNOT_RUN` before any change,
 * and `FAILED` once a migration failed, with its ledger row left unfinished
 * for the next run.
 */
export async function migrateCloudDatabase(
  db: Kysely<never>,
  input: RunnerInput,
): Promise<CloudMigrateResult> {
  const run = kyselyRunner(db);
  const migrations = input.migrations ?? CLOUD_MIGRATIONS;
  const ledger = await readCloudLedger(run);
  let adopt = false;
  if (ledger === null && (await starkeepTableCount(run)) > 0) {
    const have = await columnsOf(run, "shared.records");
    if (RECORDS_KEY_COLUMNS.some((c) => !have.includes(c))) {
      throw new MigrationError("UNKNOWN_LAYOUT", unknownLayoutMessage(CLOUD_STORE));
    }
    adopt = true;
  }
  const rows = ledger ?? [];
  const comparison = compareLedger([...migrations], rows);
  if (comparison.unknownBreaking) {
    throw new MigrationError(
      "AHEAD_BREAKING",
      aheadMessage(CLOUD_STORE, comparison.unknownBreaking.id, "this checkout"),
    );
  }
  // An empty ledger is what a run that stopped before its first row left.
  const created =
    !adopt && rows.length === 0 && (await columnsOf(run, "shared.records")).length === 0;
  const recorded = new Set(rows.filter((r) => r.finishedAt !== null).map((r) => r.id));
  /** Whether the migration finds data of an older layout, which needs the operator's yes. */
  const changesData = (m: Migration) => isBreaking(m) && !created && !recorded.has(cleanupId(m.id));
  let pending = comparison.pending.map((p) => migrations.find((m) => m.id === p.id)!);
  if (pending.some(changesData) && !input.allowBreaking && !input.stopBeforeBreaking) {
    throw new MigrationError("NEEDS_CONFIRMATION", NEEDS_UPDATE_COMMAND_MESSAGE);
  }
  const stopped = input.stopBeforeBreaking === true && !input.allowBreaking;
  if (stopped) {
    const first = pending.findIndex(changesData);
    if (first >= 0) pending = pending.slice(0, first);
  }
  const lastBreaking = pending.map(isBreaking).lastIndexOf(true);
  const deferred = input.beforeDeploy
    ? pending.filter((m, i) => m.afterDeploy && i > lastBreaking)
    : [];
  pending = pending.filter((m) => !deferred.includes(m));
  refuseStepKinds(pending, SQLITE_ONLY, "a SQLite store");
  const unmoved = pending.find(
    (m) => movesObjects(m) && changesData(m) && !input.objectsMoved?.includes(m.id),
  );
  if (unmoved) {
    throw new MigrationError("OBJECTS_NOT_MOVED", objectsNotMovedMessage(unmoved.id), unmoved.id);
  }
  const reason = await whyMigrationsCannotRun(run, pending, input.installer);
  if (reason) throw new MigrationError("CANNOT_RUN", reason.message, reason.migrationId);
  for (const migration of pending) {
    for (const step of migration.steps) {
      if (step.kind === "backfill" && !step.key) {
        throw new Error(
          `${migration.id} backfills ${step.table} without its key, which DSQL needs.`,
        );
      }
      const unknown =
        step.kind === "grant" &&
        placeholdersOf(step.sql).find((p) => !(p in rolesOfStack(input.installer)));
      if (unknown) {
        throw new Error(
          `${migration.id} grants to ${unknown}, which the cloud's runner does not know.`,
        );
      }
    }
  }
  if (pending.length > 0) await ensurePlatformTables(run, input.installer);
  if (created) {
    const breaking = migrations.filter(isBreaking).map((m) => m.id);
    await recordNothingToCleanUp(run, breaking, input.build ?? "unknown");
  }
  for (const migration of pending) await runMigration(db, run, migration, input);

  const partial = stopped || deferred.length > 0;
  const reached = [...pending, ...(comparison.head === null ? [] : [{ id: comparison.head }])];
  const newest = newestKnown(partial ? reached : [...migrations]) ?? BASELINE_ID;
  const line = (message: string) => input.onEvent?.({ type: "line", message });
  let outcome: CloudMigrateResult["outcome"];
  if (ledger === null && !adopt) {
    outcome = "created";
    line(createdLine(CLOUD_STORE, newest));
  } else if (adopt) {
    outcome = "recorded";
    line(recordedLine(CLOUD_STORE));
    if (newest !== BASELINE_ID) line(upgradedLine(CLOUD_STORE, BASELINE_ID, newest));
  } else if (pending.length > 0) {
    outcome = "upgraded";
    const ids = pending.map((m) => m.id);
    line(ranLine(CLOUD_STORE, comparison.head, newest, ids));
  } else {
    outcome = "current";
    // With deferred migrations, the run after the deploy reports the upgrade.
    if (deferred.length === 0) line(currentLine(CLOUD_STORE, comparison.head ?? newest));
  }
  return {
    outcome,
    head: pending.length > 0 ? newest : comparison.head,
    ran: pending.map((m) => m.id),
    deferred: deferred.map((m) => m.id),
  };
}
