/**
 * Per-prefix run state for the Tier-3 runner, kept outside every checkout at
 * `~/.local/state/starkeep-e2e/<prefix>/` (`STARKEEP_E2E_STATE_DIR` replaces the
 * root). A prefix names one cloud stack, so every worktree that runs the prefix
 * reads the same state. The directory doubles as STARKEEP_DIR for the install CLIs and
 * the booted LDS: they read AND rewrite `$STARKEEP_DIR/config.json` and the
 * registry `$STARKEEP_DIR/data.db`, so giving them a dedicated shared dir is what
 * keeps a test run from clobbering the operator's live ~/.starkeep.
 *
 * `admin.json` holds the generated Cognito test-admin password (0600). It is
 * deliberately not a managed secret: the user it unlocks only exists in the
 * disposable test stack.
 *
 * The dir holds two KINDS of state, and the difference matters:
 *
 *   - **Cross-run state** — `config.json` and `admin.json`. These tie to a
 *     kept-up cloud stack (its outputs; the password of a Cognito user that
 *     still exists), so they must survive between runs.
 *   - **Per-run local node state** — the registry `data.db`, `auth.json`,
 *     `cloud-credentials.json`, `objects/`, `app-creds/`, `app-local/`. These
 *     must be FRESH every run; see `resetLocalNodeState`.
 */

import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface RunPaths {
  /** The prefix's run-state folder, also the STARKEEP_DIR for spawned CLIs and the LDS. */
  dataDir: string;
  configPath: string;
  adminPath: string;
}

/**
 * The folder that holds every prefix's run state: `STARKEEP_E2E_STATE_DIR`, or
 * `~/.local/state/starkeep-e2e`. A relative variable resolves against this
 * process's working directory, because the installer CLIs get the folder as
 * `STARKEEP_DIR` and run in another one.
 */
export function runStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.STARKEEP_E2E_STATE_DIR;
  return root ? resolve(root) : join(homedir(), ".local", "state", "starkeep-e2e");
}

/**
 * Where a run keeps its state.
 *
 * Without `baseDir`, the state lives at `<runStateRoot()>/<prefix>`, outside
 * every checkout. A journey driven from another repository may pass its own
 * directory instead and gets `<baseDir>/.run/<prefix>`: the dir holds that
 * run's Cognito admin password and its registry database, and writing those
 * into a checkout the caller does not own would put one repository's cloud
 * credentials inside another's working tree.
 */
export function runPaths(stackPrefix: string, baseDir?: string): RunPaths {
  const dataDir =
    baseDir === undefined ? join(runStateRoot(), stackPrefix) : join(baseDir, ".run", stackPrefix);
  return {
    dataDir,
    configPath: join(dataDir, "config.json"),
    adminPath: join(dataDir, "admin.json"),
  };
}

/**
 * The copy command for a kept-up stack whose state still sits in this
 * checkout's old folder `e2e-aws/.run/<prefix>/`, or `undefined` when there is
 * nothing to move. Run state lived in the worktree that last ran the prefix
 * until STA-324. The harness never copies it by itself: several worktrees may
 * hold an old folder for one prefix, and the operator picks the current one.
 */
export function legacyRunStateNotice(
  stackPrefix: string,
  legacyBase: string = PACKAGE_ROOT,
  dataDir: string = runPaths(stackPrefix).dataDir,
): string | undefined {
  const legacyDir = join(legacyBase, ".run", stackPrefix);
  if (existsSync(join(dataDir, "config.json"))) return undefined;
  if (!existsSync(join(legacyDir, "config.json"))) return undefined;
  return (
    `[e2e-aws] ${stackPrefix}'s run state now lives in ${dataDir}, but only this checkout's old ` +
    `folder ${legacyDir} holds it. This run re-seeds the state from the stack and sets a new admin ` +
    `password. To reuse the old state instead, stop the run and copy it: ` +
    runStateCopyCommand(legacyDir, dataDir)
  );
}

/**
 * A shell command that copies `config.json` and `admin.json` from `fromDir`
 * into `toDir`, keeping admin.json's 0600 mode. The command copies nothing and
 * names the file when `toDir` already holds either file: a run that went on
 * after the notice has re-seeded the state and set a new admin password, and
 * the old files would replace them.
 */
export function runStateCopyCommand(fromDir: string, toDir: string): string {
  return (
    `(for f in config.json admin.json; do if [ -e "${toDir}/$f" ]; then ` +
    `echo "Not copying: ${toDir}/$f exists" >&2; exit 1; fi; done; ` +
    `mkdir -p "${toDir}" && cp -p "${fromDir}/config.json" "${fromDir}/admin.json" "${toDir}/")`
  );
}

/** Mirrors the StarkeepConfig the install CLIs read from config.json. */
export interface TestStackConfig {
  stackPrefix: string;
  accountId?: string;
  userPoolId: string;
  userPoolClientId: string;
  /** The client desktops sign in with to sync. */
  deviceUserPoolClientId: string;
  /** Host name of the managed login page. */
  cognitoDomain?: string;
  /** The deployment's name, which the cloud data server install draws on the sign-in page. */
  deploymentName?: string;
  /** Written by the cloud data server install: the client cloud apps sign in with. */
  cloudAppsUserPoolClientId?: string;
  /** Written by the cloud data server install: the client mobile apps sign in with. */
  mobileAppsUserPoolClientId?: string;
  identityPoolId: string;
  permissionsBoundaryArn?: string;
  foundationalPermissionsBoundaryArn?: string;
  userDataOwnerPermissionsBoundaryArn?: string;
  managerRoleArn?: string;
  pulumiStateBucket?: string;
  apiGatewayUrl?: string;
  /** Browser-facing base URL — the CloudFront distribution domain. */
  publicBaseUrl?: string;
  apiGatewayId?: string;
  apiGatewayExecutionArn?: string;
  authorizerId?: string;
  s3Bucket?: string;
  auroraEndpoint?: string;
  appParentDirs?: string[];
  nodeId?: string;
}

export function readConfig(paths: Pick<RunPaths, "configPath">): TestStackConfig | undefined {
  if (!existsSync(paths.configPath)) return undefined;
  return JSON.parse(readFileSync(paths.configPath, "utf-8")) as TestStackConfig;
}

export function writeConfig(paths: RunPaths, config: TestStackConfig): void {
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(paths.configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
}

/**
 * Per-run local node state that must NOT survive between runs. `config.json`
 * and `admin.json` are deliberately left alone — they tie to the kept-up cloud
 * stack (see the module header).
 *
 * Two independent reasons this has to happen, both learned the hard way:
 *
 *   - **Stale schema.** There is no migration system, by design: the local
 *     schema bootstrap is fresh-start and states the precondition outright
 *     ("the local-data-server's STARKEEP_DIR is fresh" — see
 *     storage-sqlite/src/schema/bootstrap.ts). Because the DDL is
 *     `CREATE TABLE IF NOT EXISTS`, a `data.db` written before a column was
 *     added can never gain it; boot then dies on the first index that
 *     references the new column. Reusing the dir across runs quietly violated
 *     that precondition, so ANY local schema change broke the next run.
 *
 *   - **Stale sign-in.** The local-data-server WRITES `device-session.json`
 *     itself when the machine signs in. Left behind, the next run boots already
 *     signed in and its sync supervisor starts before the sign-in step —
 *     defeating that step's whole point, which is that signing in is what starts
 *     sync. The later `shipped > 0` then passes for the wrong reason. The old
 *     admin sign-in's `auth.json` and `cloud-credentials.json` go too.
 *
 *   - **Stale app-local state.** `app-local/<appId>/` holds what an app knows
 *     about *this node* rather than about the library: Photos keeps its sweep
 *     cursor and its per-record derivation verdicts there. Record ids are new
 *     every run, so a cursor left behind points into a library that no longer
 *     exists and the sweep resumes past the record the run is about to create.
 *     The platform never creates or cleans this tree, so the runner must.
 */
export function resetLocalNodeState(paths: RunPaths): void {
  const perRun = [
    "data.db",
    "data.db-wal",
    "data.db-shm",
    "auth.json",
    "cloud-credentials.json",
    "device-session.json",
    "cloud-config.json",
    "objects",
    "app-creds",
    "app-local",
  ];
  for (const entry of perRun) {
    rmSync(join(paths.dataDir, entry), { recursive: true, force: true });
  }
}

/** What `run.lock` in a prefix's run-state folder records about the run that holds it. */
interface RunLock {
  pid: number;
  checkout: string;
  startedAt: string;
}

function lockPath(paths: Pick<RunPaths, "dataDir">): string {
  return join(paths.dataDir, "run.lock");
}

/** True while a process with this pid exists, ours to signal or not. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Create `file` with `text` only if no file of that name exists. The text goes
 * to a private file first and then gets its name by a hard link, which fails
 * when the name exists, so no other run ever reads a half-written lock.
 */
function createExclusive(file: string, text: string): boolean {
  const draft = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(draft, text);
  try {
    linkSync(draft, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(draft, { force: true });
  }
}

/** How often, and how many milliseconds apart, a run tries the takeover file another run holds. */
const TAKEOVER_TRIES = 50;
const TAKEOVER_WAIT_MS = 20;

/**
 * Remove the stale file `file` if it still holds `text`, the content the run
 * judged. Only the run that holds `<file>.takeover` removes a stale file, so
 * no other run can remove it and create its own between this check and the
 * removal. A run that finds the takeover file held waits for it briefly. A
 * takeover file whose run has ended is itself a stale file: the run removes
 * it the same way, under `<file>.takeover.takeover`, and tries again. Each
 * takeover file holds its run's pid and a random token, so a later run that
 * reuses the pid never writes the content another run judged.
 */
function removeStaleFile(file: string, text: string): void {
  const guard = `${file}.takeover`;
  for (let tries = 0; tries < TAKEOVER_TRIES; tries++) {
    if (createExclusive(guard, `${process.pid} ${randomBytes(8).toString("hex")}`)) {
      try {
        if (readFileSync(file, "utf-8") === text) rmSync(file, { force: true });
      } catch {
        // Gone already.
      } finally {
        rmSync(guard, { force: true });
      }
      return;
    }
    let held: string;
    try {
      held = readFileSync(guard, "utf-8");
    } catch {
      continue; // Released between the two calls: try again.
    }
    const holder = Number(held.split(" ")[0]);
    if (Number.isInteger(holder) && holder > 0 && !processAlive(holder)) {
      removeStaleFile(guard, held);
      continue;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TAKEOVER_WAIT_MS);
  }
  throw new Error(
    `Another run held ${guard} for over a second. If no run is starting on this prefix, ` +
      `delete ${guard} and start the run again.`,
  );
}

/**
 * Hold the prefix for this run. Every worktree reads one run-state folder per
 * prefix, so a second run on the prefix would reset the first run's live
 * `data.db` and sign it out. A second run therefore refuses, naming the run
 * that holds the lock. Of several runs that start at once, exactly one wins.
 * A lock whose process has ended, or that cannot be read, is taken over, and
 * the returned note says so; of several runs that take over one stale lock,
 * exactly one wins too, and a run that ended midway through a takeover blocks
 * no later run (see `removeStaleFile`).
 *
 * A pid that an unrelated process reuses after a crash keeps the lock held:
 * the refusal names the file to delete, which is safer than guessing.
 */
export function acquireRunLock(
  paths: RunPaths,
  checkout: string,
  options: { readonly pid?: number } = {},
): string | undefined {
  const pid = options.pid ?? process.pid;
  const file = lockPath(paths);
  mkdirSync(paths.dataDir, { recursive: true });
  const lock: RunLock = { pid, checkout, startedAt: new Date().toISOString() };
  let note: string | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (createExclusive(file, JSON.stringify(lock, null, 2))) return note;
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch {
      continue; // Released between the two calls: try again.
    }
    let held: RunLock | undefined;
    try {
      held = JSON.parse(text) as RunLock;
    } catch {
      held = undefined;
    }
    if (held === undefined || !Number.isInteger(held.pid)) {
      note = `[e2e-aws] took over ${file}, which could not be read`;
    } else if (held.pid !== pid && processAlive(held.pid)) {
      throw new Error(
        `Another run holds this prefix's run state: pid ${held.pid} from ${held.checkout}, ` +
          `since ${held.startedAt}. Wait for it to end, or use another prefix. ` +
          `If that process is no longer a run, delete ${file}.`,
      );
    } else if (held.pid !== pid) {
      note =
        `[e2e-aws] took over ${file} from pid ${held.pid} (${held.checkout}), ` +
        "which is no longer running";
    }
    removeStaleFile(file, text);
  }
  throw new Error(`Could not take ${file}: other runs kept replacing it. Try again.`);
}

/** Whether a live process holds the run lock of this run-state folder. */
export function runLockHeld(paths: Pick<RunPaths, "dataDir">): boolean {
  try {
    const held = JSON.parse(readFileSync(lockPath(paths), "utf-8")) as RunLock;
    return Number.isInteger(held.pid) && processAlive(held.pid);
  } catch {
    return false; // No lock, or one that cannot be read.
  }
}

/** Give the prefix back, if this process holds it. */
export function releaseRunLock(paths: RunPaths, options: { readonly pid?: number } = {}): void {
  const file = lockPath(paths);
  try {
    const held = JSON.parse(readFileSync(file, "utf-8")) as RunLock;
    if (held.pid === (options.pid ?? process.pid)) rmSync(file, { force: true });
  } catch {
    // No lock, or one this run cannot read: not ours to remove.
  }
}

export interface AdminCredentials {
  email: string;
  password: string;
  /**
   * The pool the password was minted against.
   *
   * A user pool is destroyed and recreated by every teardown, and the new one
   * knows nothing of the old one's passwords. A run-state dir that outlived a
   * pool therefore holds a password for an account that no longer exists —
   * under the same email, in a pool with the same name. Recording which pool
   * issued it is what lets `ensureAdminUser` tell "already set up" apart from
   * "set up against something that is gone".
   *
   * Optional because a file written before this field existed has none, and a
   * credential that cannot name its pool is exactly the one not to trust.
   */
  userPoolId?: string;
}

export function readAdminCredentials(paths: RunPaths): AdminCredentials | undefined {
  if (!existsSync(paths.adminPath)) return undefined;
  return JSON.parse(readFileSync(paths.adminPath, "utf-8")) as AdminCredentials;
}

export function writeAdminCredentials(paths: RunPaths, creds: AdminCredentials): void {
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(paths.adminPath, JSON.stringify(creds, null, 2), { mode: 0o600 });
}

/** A password satisfying the bootstrap pool's policy (only length ≥ 8). */
export function generatePassword(): string {
  return `Sk3!${randomBytes(18).toString("base64url")}`;
}
