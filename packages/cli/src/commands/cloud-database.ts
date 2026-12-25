/**
 * The cloud database's ledger and maintenance flag, as `starkeep update
 * --platform` reads and writes them (STA-295, plan D11).
 *
 * Every call opens the installer's one-connection pool with the admin
 * session, as the cloud registry's reads do, so no AWS credentials are
 * needed. The installer reads the ledger and writes the flag; only the
 * install's `admin` connection writes the ledger.
 */
import { readConfig } from "@starkeep/operator/config";
import { installerPgUser, installerPool } from "@starkeep/operator/cloud-registry";
import {
  clearMaintenance,
  readCloudLedger,
  readMaintenance,
  setMaintenance,
  takeOverMaintenance,
  type CloudLedgerRow,
  type MaintenanceRow,
  type SqlRunner,
} from "@starkeep/admin-installer/dsql-migrations/state";
import { SYNC_PROTOCOL_VERSION, CLOUD_TABLES } from "@starkeep/protocol-primitives";
import {
  COMMON_DATA_MIGRATION_ID,
  FIELD_HLCS_MIGRATION_ID,
  cleanupId,
} from "@starkeep/admin-installer/dsql-migrations/catalog";
import { BASELINE_ID } from "@starkeep/storage-adapter";
import { adminCredentials, type AdminCredentials } from "@starkeep/operator/admin-session";
import { adminCredentialsOrSignIn, cloudInstalled } from "../cloud";
import { filesAt } from "../git";
import { CliError } from "../errors";
import type { Io } from "../io";

export interface CloudDatabaseState {
  /** The ledger's rows, or null for a cloud from before the ledger. */
  ledger: CloudLedgerRow[] | null;
  /** The maintenance flag an earlier update left, or null. */
  maintenance: MaintenanceRow | null;
}

async function withInstaller<T>(io: Io, body: (run: SqlRunner) => Promise<T>): Promise<T> {
  return withPool(() => adminCredentialsOrSignIn(io), body);
}

async function withPool<T>(
  credentials: () => Promise<AdminCredentials>,
  body: (run: SqlRunner) => Promise<T>,
): Promise<T> {
  const config = readConfig() ?? {};
  const hostname = config.auroraEndpoint;
  const stackPrefix = config.stackPrefix;
  if (typeof hostname !== "string" || typeof stackPrefix !== "string") {
    throw new CliError("This computer has no cloud. Run `starkeep setup --cloud` first.");
  }
  const admin = await credentials();
  const pool = await installerPool({
    hostname,
    region: admin.region,
    stackPrefix,
    credentials: admin.stsCredentials,
  });
  try {
    return await body((text, values) => pool.query(text, values));
  } finally {
    await pool.end().catch(() => {});
  }
}

/** The reads and writes below, which tests replace with a stand-in database. */
export interface CloudDatabaseAccess {
  read(io: Io): Promise<CloudDatabaseState>;
  setUpgrading(io: Io, migrationId: string, build: string): Promise<string | null>;
  takeOver(io: Io, since: string): Promise<string | null>;
  clearUpgrading(io: Io, since: string): Promise<boolean>;
  whyUpgradesCannotRun(io: Io, ids: readonly string[]): Promise<string | null>;
  serves(io: Io): Promise<boolean>;
  codeReadsFlag(io: Io): Promise<boolean>;
  codeNeeds(io: Io): Promise<string | null>;
}

/**
 * The key under which the CLI's test setup places a stand-in database on
 * `globalThis`. A global, rather than a setter, keeps the setup from loading
 * this module before a test file mocks the modules it imports.
 */
export const CLOUD_DATABASE_TEST_KEY = Symbol.for("starkeep.cli.cloud-database");

function replacedAccess(): CloudDatabaseAccess | undefined {
  return (globalThis as Record<symbol, CloudDatabaseAccess | undefined>)[CLOUD_DATABASE_TEST_KEY];
}

/** Where the cloud stands in the move to the common data layout. */
export interface CommonDataMove {
  /** The upgrade that moved the files finished, and no update is under way. */
  finished: boolean;
  /** The cleanup of the originals under `shared/` ran, or none was ever needed. */
  cleanedUp: boolean;
}

export function commonDataMove(state: CloudDatabaseState): CommonDataMove {
  const done = (id: string) =>
    state.ledger?.some((row) => row.id === id && row.finishedAt !== null) ?? false;
  return {
    finished: done(COMMON_DATA_MIGRATION_ID) && state.maintenance === null,
    cleanedUp: done(cleanupId(COMMON_DATA_MIGRATION_ID)),
  };
}

/**
 * {@link commonDataMove} of the deployment `stackPrefix`, or null for a
 * deployment other than this computer's, no open admin session, or a database
 * that does not answer. A bootstrap update uses this terminal's AWS
 * credentials, so it never asks for a sign-in.
 */
export async function readCommonDataMove(stackPrefix: string): Promise<CommonDataMove | null> {
  if (!cloudInstalled() || readConfig()?.stackPrefix !== stackPrefix) return null;
  try {
    const replaced = replacedAccess();
    if (replaced) return commonDataMove(await replaced.read(null as never));
    return commonDataMove(await withPool(() => adminCredentials({ markUsed: false }), readState));
  } catch {
    return null;
  }
}

export async function readCloudDatabase(io: Io): Promise<CloudDatabaseState> {
  const replaced = replacedAccess();
  if (replaced) return replaced.read(io);
  return withInstaller(io, readState);
}

async function readState(run: SqlRunner): Promise<CloudDatabaseState> {
  const ledger = await readCloudLedger(run);
  return { ledger, maintenance: ledger === null ? null : await readMaintenance(run) };
}

/**
 * Why the cloud database cannot take the upgrades `ids`, or null when it can.
 * The upgrade itself refuses for the same reason; asked first, the operator
 * learns of it before the cloud goes down (MIGRATE-035).
 */
export async function whyUpgradesCannotRun(io: Io, ids: readonly string[]): Promise<string | null> {
  const replaced = replacedAccess();
  if (replaced) return replaced.whyUpgradesCannotRun(io, ids);
  const { CLOUD_MIGRATIONS, whyMigrationsCannotRun } =
    await import("@starkeep/admin-installer/dsql-migrations");
  const installer = installerPgUser(String(readConfig()?.stackPrefix));
  const migrations = CLOUD_MIGRATIONS.filter((m) => ids.includes(m.id));
  const refusal = await withInstaller(io, (run) =>
    whyMigrationsCannotRun(run, migrations, installer),
  );
  return refusal?.message ?? null;
}

/** Why an update leaves a cloud alone that an update elsewhere holds (CLOUD-SETUP-239). */
export const HELD_ELSEWHERE =
  "Another update holds the cloud, so the cloud stays upgrading until that update ends.";

function held(since: string | null): string {
  if (since === null) throw new CliError(HELD_ELSEWHERE);
  return since;
}

/**
 * Hold the cloud upgrading: every route but health answers 503 once its cache
 * expires. Answers the hold's time, which {@link clearCloudUpgrading} takes.
 */
export async function setCloudUpgrading(
  io: Io,
  migrationId: string,
  build: string,
): Promise<string> {
  const replaced = replacedAccess();
  if (replaced) return held(await replaced.setUpgrading(io, migrationId, build));
  return held(await withInstaller(io, (run) => setMaintenance(run, { migrationId, build })));
}

/** Whether an update holds the cloud upgrading. Only a flag that this reads counts. */
export async function cloudHeld(io: Io): Promise<boolean> {
  try {
    return (await readCloudDatabase(io)).maintenance !== null;
  } catch {
    return false;
  }
}

/** Take over the hold that an earlier update left at `since`, and answer the new one's time. */
export async function takeOverCloudUpgrading(io: Io, since: string): Promise<string> {
  const replaced = replacedAccess();
  if (replaced) return held(await replaced.takeOver(io, since));
  return held(await withInstaller(io, (run) => takeOverMaintenance(run, since)));
}

/**
 * Return the cloud to service, unless an update elsewhere took the hold of
 * `since` over. Answers whether the cloud is back.
 */
export async function clearCloudUpgrading(io: Io, since: string): Promise<boolean> {
  const replaced = replacedAccess();
  if (replaced) return replaced.clearUpgrading(io, since);
  return withInstaller(io, (run) => clearMaintenance(run, since));
}

/** What the cloud's public health check answers, or null without an answer. */
async function readCloudHealth(): Promise<Record<string, unknown> | null> {
  const base = readConfig()?.apiGatewayUrl;
  if (typeof base !== "string") return null;
  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/health`);
    return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the code the cloud runs reads the maintenance flag. The cloud's
 * health reports its sync version exactly when its code checks the flag,
 * since both arrived in one change (STA-295). A probe that fails counts as
 * no, which takes the safe path: deploy this checkout's code first.
 */
export async function cloudCodeReadsFlag(io: Io): Promise<boolean> {
  const replaced = replacedAccess();
  if (replaced) return replaced.codeReadsFlag(io);
  return typeof (await readCloudHealth())?.syncProtocolVersion === "number";
}

/**
 * The newest upgrade that the code the cloud runs needs, or null when nobody
 * can tell. The code names it in its health. Release 1 reports sync version 1
 * and no upgrade, and knows the baseline alone.
 */
export async function cloudCodeNeeds(io: Io): Promise<string | null> {
  const replaced = replacedAccess();
  if (replaced) return replaced.codeNeeds(io);
  const health = await readCloudHealth();
  if (typeof health?.databaseUpgrade === "string") return health.databaseUpgrade;
  return health?.syncProtocolVersion === 1 ? BASELINE_ID : null;
}

/**
 * Whether the cloud serves its members as it is, without another upgrade. An
 * earlier step, or an earlier update, may have deployed code that refuses
 * every request until the database holds its newest upgrade, so this asks the
 * cloud and its ledger. No answer counts as no.
 */
export async function cloudServesWithoutUpgrade(io: Io): Promise<boolean> {
  try {
    const needs = await cloudCodeNeeds(io);
    const { ledger } = await readCloudDatabase(io);
    return ledger?.some((row) => row.id === needs && row.finishedAt !== null) ?? false;
  } catch {
    return false;
  }
}

/**
 * Whether the cloud refuses its members because its code needs an upgrade that
 * the database lacks, flag or not: the first of two installs deploys such
 * code. Only a cloud that says so counts. No answer counts as no, so an update
 * never takes a cloud that serves for one that an earlier update left down.
 */
export async function cloudAwaitsUpgrade(io: Io): Promise<boolean> {
  try {
    const needs = await cloudCodeNeeds(io);
    if (needs === null) return false;
    const { ledger } = await readCloudDatabase(io);
    return !ledger?.some((row) => row.id === needs && row.finishedAt !== null);
  } catch {
    return false;
  }
}

/**
 * Whether the redeployed cloud answers: its health reports this checkout's
 * sync version, and the installer reads the registry and the ledger back.
 */
export async function cloudServes(io: Io): Promise<boolean> {
  const replaced = replacedAccess();
  if (replaced) return replaced.serves(io);
  if ((await readCloudHealth())?.syncProtocolVersion !== SYNC_PROTOCOL_VERSION) return false;
  try {
    return await withInstaller(io, async (run) => {
      await run(`SELECT count(*) FROM ${CLOUD_TABLES.appRegistry}`);
      return (await readCloudLedger(run)) !== null;
    });
  } catch {
    return false;
  }
}

/** The checkout's folder of cloud migrations, one file per migration ID. */
const CLOUD_MIGRATIONS_FOLDER = "packages/admin-installer/src/dsql-migrations";

/** What a move to code before {@link FIELD_HLCS_MIGRATION_ID} costs (CLOUD-SETUP-581). */
const DEVICES_MISS_ROWS =
  "Devices with an older version get no changes to apps' own data until you update the cloud again. No data is lost.";

/**
 * Check a `--to` move of the cloud against the migrations it holds, since no
 * migration runs backward. `named` is the commit as the person typed it.
 *
 * - A commit that lacks a migration that changed stored data is refused: its
 *   code cannot read the cloud's layout (STA-295, CLOUD-SETUP-219).
 * - A commit that lacks the column for the HLC of each field gets a warning:
 *   its code sends the column inside each row, and a device whose tables lack
 *   the column refuses such a row.
 */
export async function checkMoveOfCloud(
  io: Io,
  root: string,
  commit: string,
  named: string,
): Promise<void> {
  const { ledger } = await readCloudDatabase(io);
  if (!ledger) return;
  const known = new Set(
    filesAt(root, commit, CLOUD_MIGRATIONS_FOLDER).map((name) => name.replace(/\.ts$/, "")),
  );
  const unknown = ledger.find((row) => row.kind === "breaking" && !known.has(row.id));
  if (unknown) {
    throw new CliError(
      `The cloud database holds upgrade ${unknown.id}, which ${named} does not know. Pick a later commit.`,
    );
  }
  const holds = ledger.some((row) => row.id === FIELD_HLCS_MIGRATION_ID);
  if (holds && !known.has(FIELD_HLCS_MIGRATION_ID)) io.warn(DEVICES_MISS_ROWS);
}
