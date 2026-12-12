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
import { installerPool } from "@starkeep/operator/cloud-registry";
import {
  clearMaintenance,
  readCloudLedger,
  readMaintenance,
  setMaintenance,
  type CloudLedgerRow,
  type MaintenanceRow,
  type SqlRunner,
} from "@starkeep/admin-installer/dsql-migrations/state";
import { SYNC_PROTOCOL_VERSION, CLOUD_TABLES } from "@starkeep/protocol-primitives";
import {
  COMMON_DATA_MIGRATION_ID,
  cleanupId,
} from "@starkeep/admin-installer/dsql-migrations/catalog";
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
  setUpgrading(io: Io, migrationId: string, build: string): Promise<void>;
  clearUpgrading(io: Io): Promise<void>;
  serves(io: Io): Promise<boolean>;
  codeReadsFlag(io: Io): Promise<boolean>;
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

/** Hold the cloud upgrading: every route but health answers 503 once its cache expires. */
export async function setCloudUpgrading(io: Io, migrationId: string, build: string): Promise<void> {
  const replaced = replacedAccess();
  if (replaced) return replaced.setUpgrading(io, migrationId, build);
  await withInstaller(io, (run) => setMaintenance(run, { migrationId, build }));
}

export async function clearCloudUpgrading(io: Io): Promise<void> {
  const replaced = replacedAccess();
  if (replaced) return replaced.clearUpgrading(io);
  await withInstaller(io, (run) => clearMaintenance(run));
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
  const base = readConfig()?.apiGatewayUrl;
  if (typeof base !== "string") return false;
  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/health`);
    if (!res.ok) return false;
    const health = (await res.json()) as { syncProtocolVersion?: unknown };
    return typeof health.syncProtocolVersion === "number";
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
  const base = readConfig()?.apiGatewayUrl;
  if (typeof base !== "string") return false;
  try {
    const res = await fetch(`${base.replace(/\/+$/, "")}/health`);
    if (!res.ok) return false;
    const health = (await res.json()) as { syncProtocolVersion?: unknown };
    if (health.syncProtocolVersion !== SYNC_PROTOCOL_VERSION) return false;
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

/**
 * Refuse a `--to` move to a commit that lacks a migration that changed the
 * cloud's stored data: that commit's code cannot read the cloud's layout,
 * and no migration runs backward (STA-295, CLOUD-SETUP-219). `named` is the
 * commit as the person typed it.
 */
export async function refuseMoveBeforeBreaking(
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
}
