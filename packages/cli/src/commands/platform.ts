/**
 * `starkeep update --platform`: bring the platform up to this checkout's
 * upstream, or to the commit `--to` names, here and in the cloud.
 *
 * 1. Pull the checkout, or move it with `--to`, under the same refusal rules
 *    as an app's repository.
 * 2. Install the new dependencies and rebuild, then rerun the update in a new
 *    process, so the new code runs the remaining steps. The running CLI's
 *    files changed under it. A checkout that changed since its last install,
 *    such as one pulled by hand, takes this step too, though the pull
 *    brought nothing.
 * 3. Restart the local services that were running. A pull whose restart
 *    never happened, because the continued process stopped first, leaves a
 *    marker, so the next update restarts them. What the rest of the update
 *    needs is then checked (`beforeCloud`), such as a data server for the apps.
 * 4. Preview the bootstrap stack's update, and under `--bootstrap` apply it
 *    after confirmation, with this terminal's AWS credentials. Without
 *    `--bootstrap`, a pending change waits for the owner, and so do the cloud
 *    redeploys, since the change may grant what they need. After `--to`
 *    without `--bootstrap`, the stack keeps the template it runs.
 * 5. Refuse a bootstrap stack older than this checkout needs. Read the
 *    cloud database's ledger and maintenance flag, and before an upgrade
 *    that changes stored data, ask, hold the cloud upgrading, and back up its
 *    database. The move to the common data layout then copies the stored
 *    files and refreshes the apps' roles (`cloud-upgrade.ts`). An earlier
 *    update that stopped mid-upgrade is finished without asking.
 * 6. Redeploy the cloud data server when its deployed record differs from
 *    this checkout or the cloud database lacks a migration, and Drive when
 *    its manifest differs. The install runs the database's migrations first.
 *    The deploy refuses to remove commits the cloud runs, unless `--force`.
 *    After `--to`, commits the branch held before the move, or its upstream
 *    holds, may go. A held cloud serves again once it answers.
 *
 * The platform goes before the apps, because an app may need a newer
 * platform but a platform never needs a newer app.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { starkeepDir } from "@starkeep/app-client";
import { assertNotBackward, withoutHeld } from "@starkeep/admin-installer/operations/deploy-guard";
import { readConfig } from "@starkeep/operator/config";
import { bootstrapVersionRefusal } from "@starkeep/admin-installer/bootstrap-version";
import { sourceCommitOf } from "@starkeep/admin-installer/deployed-source";
import {
  CLOUD_MIGRATION_CATALOG,
  COMMON_DATA_MIGRATION_ID,
} from "@starkeep/admin-installer/dsql-migrations/catalog";
import { aheadMessage, CLOUD_STORE, compareLedger, currentLine } from "@starkeep/storage-adapter";
import type { EnsureBackupsOpResult } from "@starkeep/admin-installer/operations";
import { PLATFORM_RUN_OWNERS } from "@starkeep/operator/operation-runs";
import {
  platformLine,
  platformNeedsDeploy,
  readCloudBootstrapVersion,
  type PlatformComparison,
} from "@starkeep/operator/deployment-state";
import { repoRoot } from "@starkeep/operator/repo-root";
import { serviceStatus } from "@starkeep/operator/service-control";
import { staleInCheckout } from "@starkeep/operator/service-freshness";
import { stopById } from "@starkeep/operator/daemons";
import { adminCredentialsOrSignIn, BUSY, cloudInstalled, runCloud } from "../cloud";
import { CliError } from "../errors";
import type { Io } from "../io";
import { displayName, PLATFORM_SERVICES } from "../names";
import { backupBeforeUpgradeExists } from "./backup";
import {
  checkBootstrapAccount,
  readCloudDrive,
  readCloudPlatform,
  ReplacementRefused,
  runBootstrapUpdate,
  updateTarget,
} from "./cloud";
import {
  clearCloudUpgrading,
  cloudAwaitsUpgrade,
  cloudCodeReadsFlag,
  cloudHeld,
  cloudServes,
  readCloudDatabase,
  HELD_ELSEWHERE,
  setCloudUpgrading,
  takeOverCloudUpgrading,
  whyUpgradesCannotRun,
} from "./cloud-database";
import {
  announceMove,
  backUpHeldCloud,
  moveObjects,
  ORIGINALS_KEPT,
  refreshAppRoles,
  upgradeStep,
  wantsBackup,
} from "./cloud-upgrade";
import { startOne } from "./services";
import { offerSharedAddress, type UnusableOwnAddress } from "../own-address-offer";

/**
 * The environment variable that carries the checkout's commit before a
 * `--to` move to the process that continues the update.
 */
export const MOVED_FROM_ENV = "STARKEEP_UPDATE_MOVED_FROM";

/**
 * The one command named for the bootstrap stack's change outside an update
 * that names its own: it applies the change, then redeploys the cloud data
 * server and Drive.
 */
const APPLY_BOOTSTRAP = "starkeep update --platform --bootstrap";

/**
 * How long the cloud data server caches its platform state. A held cloud
 * refuses every request once the cache expires, so the update waits this
 * long after setting the flag before the upgrade starts (plan D11).
 */
export const PLATFORM_STATE_CACHE_MS = 10_000;

/** The redeploy's announcement, which the install prints after the database's line. */
const REDEPLOY_LINE = "Redeploying the cloud data server. This takes 10 to 20 minutes.";

export interface PlatformScope {
  local: boolean;
  cloud: boolean;
}

export interface PlatformOptions {
  scope: PlatformScope;
  yes: boolean;
  force: boolean;
  /** The checkout moved in an earlier process of this update. */
  pulled: boolean;
  /** `--bootstrap`: apply the bootstrap stack's update after a question, or only preview it. */
  bootstrap: boolean;
  /**
   * Under `--to`, the commits whose patches count as the checkout's own for
   * the backward-deploy guard: the commit before the move and the upstream.
   * Null without `--to`.
   */
  held: string[] | null;
  /**
   * The command that applies a pending bootstrap change and finishes the
   * rest of this update. Defaults to `starkeep update --platform --bootstrap`.
   */
  applyCommand?: string;
  /**
   * The cloud is a disposable test stack, installed with `--ephemeral`. Only
   * the cloud e2e harness passes it, as a value of its own call: the command
   * has no flag for it, so a real deployment never loses its protection here.
   */
  ephemeral?: boolean;
  /**
   * What the rest of the update needs, run after the local services restarted
   * and before the bootstrap stack or the cloud changes. A failure stops the
   * update there.
   */
  beforeCloud?: () => Promise<void>;
  /** Called once this update applied a change to the bootstrap stack. */
  bootstrapApplied?: () => void;
  /** How long to wait after holding the cloud upgrading. Tests shorten it. */
  upgradeWaitMs?: number;
}

export interface PlatformOutcome {
  restarted: string[];
  bootstrap: string;
  cloudDataServer: "redeployed" | "up to date" | "skipped";
  drive: "redeployed" | "up to date" | "skipped";
  /** The database's backups (STA-309): set up by this update, as they were, or not set up. */
  backups: "set up" | "unchanged" | "not set up" | "skipped";
}

/**
 * Rerun this update in a new process after the checkout moved, through the
 * wrapper, which installs first. `movedFrom` is the commit before a `--to`
 * move, or null after a pull. Returns the child's exit code.
 */
export function continueAfterPull(io: Io, argv: string[], movedFrom: string | null): number {
  io.event({
    type: "progress",
    message: "Installing the new platform code, then continuing the update with it…",
  });
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (movedFrom) env[MOVED_FROM_ENV] = movedFrom;
  else delete env[MOVED_FROM_ENV];
  const result = spawnSync(
    process.execPath,
    [
      join(repoRoot(), "scripts", "starkeep.mjs"),
      "--install-first",
      ...argv,
      "--after-platform-pull",
    ],
    { cwd: io.cwd, stdio: "inherit", env },
  );
  if (result.error) throw new CliError(`Could not continue the update: ${result.error.message}`);
  return result.status ?? 1;
}

function restartMarker(): string {
  return join(starkeepDir(), "platform-restart-pending");
}

/** Note that the platform checkout moved, so the local services need a restart. */
export function markRestartPending(): void {
  mkdirSync(starkeepDir(), { recursive: true });
  writeFileSync(restartMarker(), `${new Date().toISOString()}\n`, { mode: 0o600 });
}

/** Whether a platform move left the local services on older code. */
export function restartPending(): boolean {
  return existsSync(restartMarker());
}

/**
 * Restart the data server and Drive that run, so they run this checkout's
 * code, and clear the restart marker. Returns the services it restarted.
 * admin-web may run under the person's own watcher, so it stays running, and
 * the output says so.
 */
export async function restartPlatformServices(io: Io): Promise<string[]> {
  const running: string[] = [];
  for (const id of PLATFORM_SERVICES) if ((await serviceStatus(id)).running) running.push(id);
  for (const id of [...running].reverse()) {
    io.event({ type: "progress", message: `Stopping ${displayName(id)}…` });
    await stopById(id);
  }
  for (const id of running) {
    if (!(await startOne(io, id))) {
      throw new CliError(
        `${displayName(id)} did not start on the new code. Run \`starkeep logs ${id}\`.`,
      );
    }
  }
  rmSync(restartMarker(), { force: true });
  if ((await serviceStatus("admin-web")).running) {
    io.event({
      type: "progress",
      message: "admin-web keeps the old code until it restarts. Stop it and run `starkeep admin`.",
    });
  }
  return running;
}

/**
 * The platform services that run older code than this checkout, each named
 * in the output (STA-392, LDS-170). A service from another checkout, or one
 * the platform cannot judge, is left out: the pull and the restart marker
 * decide for those.
 */
function staleServices(io: Io): string[] {
  const root = repoRoot();
  const stale = PLATFORM_SERVICES.filter((id) => staleInCheckout(id, root));
  for (const id of stale) {
    io.event({
      type: "progress",
      message: `${displayName(id)} runs older code than the checkout.`,
    });
  }
  return stale;
}

/** What the platform install reports back to the update. */
interface InstalledPlatform {
  backups?: EnsureBackupsOpResult;
  ownAddressUnusable?: UnusableOwnAddress[];
}

/** Steps 3 to 5, on the code this process runs. */
export async function applyPlatform(io: Io, options: PlatformOptions): Promise<PlatformOutcome> {
  const outcome: PlatformOutcome = {
    restarted: [],
    bootstrap: "skipped",
    cloudDataServer: "skipped",
    drive: "skipped",
    backups: "skipped",
  };

  if (options.scope.local && (options.pulled || restartPending() || staleServices(io).length > 0)) {
    outcome.restarted = await restartPlatformServices(io);
  }

  if (!options.bootstrap && !options.scope.cloud) return outcome;
  // Without a bootstrap stack, nothing here deploys the cloud.
  if (!readConfig()?.userPoolId) {
    if (options.bootstrap) await updateBootstrap(io, { apply: true, yes: options.yes });
    return outcome;
  }
  await options.beforeCloud?.();
  if (options.held !== null && !options.bootstrap) {
    io.event({
      type: "progress",
      message:
        "The bootstrap stack keeps the template it runs. Add --bootstrap to return it to this commit's template too.",
    });
  } else {
    outcome.bootstrap = await updateBootstrap(io, {
      apply: options.bootstrap,
      yes: options.yes,
      applyCommand: options.applyCommand ?? APPLY_BOOTSTRAP,
    });
    if (outcome.bootstrap === "previewed") return outcome;
    if (outcome.bootstrap === "applied") options.bootstrapApplied?.();
  }
  // `--bootstrap` reaches the cloud under `--local` too, but nothing else does.
  if (!options.scope.cloud) return outcome;

  if (!cloudInstalled()) return outcome;
  // A checkout that needs a newer bootstrap stack stops before the cloud's
  // database and the cloud data server (CLOUD-SETUP-217). The stack reports
  // its version, because another admin may have updated it (CLOUD-SETUP-232).
  const bootstrapRefusal = bootstrapVersionRefusal(
    await readCloudBootstrapVersion(readConfig() ?? {}, await adminCredentialsOrSignIn(io)),
  );
  if (bootstrapRefusal) throw new CliError(bootstrapRefusal);
  const platform = await readCloudPlatform(io);
  io.event({ type: "progress", message: `Cloud data server: ${platformLine(platform)}.` });

  const database = await readCloudDatabase(io);
  const migrations = compareLedger([...CLOUD_MIGRATION_CATALOG], database.ledger ?? []);
  if (migrations.unknownBreaking) {
    // A later checkout changed stored data that this one cannot read (MIGRATE-018).
    throw new CliError(aheadMessage(CLOUD_STORE, migrations.unknownBreaking.id, "this checkout"));
  }
  // Pending migrations force the install, though the deployed record may
  // match: an earlier run may have stopped between a migration and the deploy.
  const pending = database.ledger === null || migrations.pending.length > 0;
  // A held cloud forces it too: the first of two installs records this
  // checkout's code, so after a stop in the second one, behind its migration,
  // neither the record nor the ledger shows what that install left undone.
  const needsDeploy = platformNeedsDeploy(platform) || pending || database.maintenance !== null;
  if (needsDeploy && !options.force) {
    // Refuse before the long redeploy is announced; the deploy checks again.
    refuseBackward(platform, options.held ?? []);
  }
  const breaking = migrations.pending.filter((m) => m.kind === "breaking").map((m) => m.id);
  // The files move before the migration that renames their keys, and once more
  // after it, for what arrived meanwhile.
  const moves = breaking.includes(COMMON_DATA_MIGRATION_ID);
  const catchesUp = moves || database.maintenance?.migrationId === COMMON_DATA_MIGRATION_ID;
  let ensured: Partial<EnsureBackupsOpResult> | null = null;
  // Whether members meet a cloud that refuses them, with the flag or without.
  let holding = false;
  // The flag's time, which lets this update alone clear it (CLOUD-SETUP-239).
  let hold = "";
  const setFlag = () =>
    setCloudUpgrading(io, breaking[0]!, sourceCommitOf(repoRoot()).commit ?? "unknown");
  const step = <T>(run: () => Promise<T>) => upgradeStep(holding, run);
  // The two-install path announces its redeploy once, at the first install.
  let announced = false;
  // An earlier update may have stopped behind the first of two installs, before
  // the flag: the cloud then refuses its members without one (MIGRATE-033).
  const down =
    database.maintenance !== null || (breaking.length > 0 && (await cloudAwaitsUpgrade(io)));
  if (breaking.length > 0) {
    const refusal = await upgradeStep(down, () => whyUpgradesCannotRun(io, breaking));
    if (refusal) await upgradeStep(down, () => Promise.reject(new CliError(refusal)));
  }
  if (down) {
    // An earlier update stopped during an upgrade that changes stored data;
    // its question was answered then (CLOUD-SETUP-216).
    const flagged = database.maintenance?.migrationId;
    const id = breaking[0] ?? flagged ?? migrations.pending[0]?.id ?? "unknown";
    io.event({
      type: "progress",
      message: `The cloud is still upgrading from an earlier update. Finishing upgrade ${id}.`,
    });
    holding = true;
    const left = database.maintenance?.upgradingSince;
    hold = await step(() => (left ? takeOverCloudUpgrading(io, left) : setFlag()));
    // That update may have stopped before its backup. A backup from before the
    // cloud was held lacks what members wrote in between, and one of a
    // migration that already started would not hold the data from before it.
    // The flag names the first of one update's upgrades, so once that one
    // started, its backup covers the ones after it: members wrote nothing since.
    const next = breaking[0];
    const started = database.ledger?.some((row) => row.id === next || row.id === flagged);
    const since = left ?? hold;
    if (next && !started && !(await step(() => backupBeforeUpgradeExists(io, next, since)))) {
      ensured = await step(() => setUpHeldBackups(io));
      // That update may have gone further than its backup.
      await backUpHeldCloud(io, next, { release: null, yes: options.yes });
    }
  } else if (breaking.length > 0) {
    if (moves) await announceMove(io);
    io.event({
      type: "progress",
      message:
        breaking.length === 1
          ? `Upgrade ${breaking[0]} changes stored data. The cloud answers no requests while it runs.`
          : `Upgrades ${breaking.join(" and ")} change stored data. The cloud answers no requests while they run.`,
    });
    if (!(await io.confirm("Continue?", { yes: options.yes }))) {
      throw new CliError("The upgrade was declined. Nothing was changed.");
    }
    ensured = await setUpBackups(io);
    const backUp = await wantsBackup(io, ensured, options.yes);
    if (database.ledger === null || !(await cloudCodeReadsFlag(io))) {
      // A cloud from before the ledger runs code that never reads the flag,
      // and may have no flag table yet. A first install stamps the database,
      // runs the upgrades before the breaking one, and deploys this
      // checkout's code, which holds the cloud while its database is behind
      // (MIGRATE-021). The flag then holds it through the second install,
      // which runs the breaking upgrade (R59, CLOUD-SETUP-228). The choice
      // follows the deployed code, not the ledger, because a first install
      // that stopped before its deploy leaves a ledger beside the old code
      // (CLOUD-SETUP-230).
      await runCloud(io, {
        name: "install-cloud-data-server",
        input: {
          ...(options.force ? { allowBackward: true } : {}),
          ...(options.held ? { heldCommits: options.held } : {}),
          ...(options.ephemeral ? { ephemeral: true } : {}),
          stopBeforeBreaking: true,
          redeployLine: REDEPLOY_LINE,
        },
        owner: PLATFORM_RUN_OWNERS.installCloudDataServer,
        lock: "platform",
        command: "starkeep update --platform",
      }).catch(async (err: unknown) => {
        // The new code may run already, and then refuses members (MIGRATE-034).
        const refusing = await cloudAwaitsUpgrade(io);
        return upgradeStep(refusing, () => Promise.reject(err));
      });
      announced = true;
      holding = true;
    }
    hold = await setFlag().catch(async (err: unknown) => {
      // A lost answer may follow a flag that was set (CLOUD-SETUP-270).
      const refusing = holding || (await cloudHeld(io));
      return upgradeStep(refusing, () => Promise.reject(err));
    });
    io.event({ type: "progress", message: "The cloud is upgrading." });
    await new Promise((resolve) =>
      setTimeout(resolve, options.upgradeWaitMs ?? PLATFORM_STATE_CACHE_MS),
    );
    holding = true;
    if (backUp) await backUpHeldCloud(io, breaking[0]!, { release: hold, yes: options.yes });
  }
  if (moves) {
    await step(() => moveObjects(io, {}));
    await step(() => refreshAppRoles(io));
  }

  let installed: InstalledPlatform | null = null;
  if (needsDeploy) {
    installed = (await step(() =>
      runCloud(io, {
        name: "install-cloud-data-server",
        input: {
          ...(options.force ? { allowBackward: true } : {}),
          ...(options.held ? { heldCommits: options.held } : {}),
          ...(options.ephemeral ? { ephemeral: true } : {}),
          ...(holding ? { allowBreaking: true } : {}),
          ...(moves ? { objectsMoved: [COMMON_DATA_MIGRATION_ID] } : {}),
          ...(announced ? {} : { redeployLine: REDEPLOY_LINE }),
        },
        owner: PLATFORM_RUN_OWNERS.installCloudDataServer,
        lock: "platform",
        command: "starkeep update --platform",
      }),
    )) as InstalledPlatform | null;
    outcome.cloudDataServer = "redeployed";
  } else {
    // Nothing to run: say so, as the install's migrations would (CLOUD-SETUP-212).
    io.event({
      type: "progress",
      message: currentLine(CLOUD_STORE, migrations.head ?? "no upgrade"),
    });
    outcome.cloudDataServer = "up to date";
  }
  if (catchesUp) await step(() => moveObjects(io, { catchUp: true }));
  if (holding) {
    // The cloud serves again once it answers; Drive and the backups need no
    // window, so the flag clears before them (CLOUD-SETUP-214).
    if (!(await cloudServes(io))) {
      throw new CliError(
        "The cloud did not answer after the upgrade, so it stays upgrading. Run `starkeep update --platform` again.",
      );
    }
    if (!(await step(() => clearCloudUpgrading(io, hold)))) throw new CliError(HELD_ELSEWHERE);
    io.event({ type: "progress", message: "The cloud is back in service." });
    if (catchesUp) io.event({ type: "progress", message: ORIGINALS_KEPT });
  }
  const drive = await readCloudDrive(io);
  if (drive === false || (drive === null && outcome.cloudDataServer === "redeployed")) {
    io.event({ type: "progress", message: "Redeploying Drive…" });
    await runCloud(io, {
      name: "install-drive",
      input: {},
      owner: PLATFORM_RUN_OWNERS.installDrive,
      lock: "platform",
      command: "starkeep update --platform",
    });
    outcome.drive = "redeployed";
  } else if (drive === true) {
    outcome.drive = "up to date";
  }
  outcome.backups = ensured
    ? ensured.setUpLine
      ? "set up"
      : "unchanged"
    : await ensureBackupsStep(io, installed?.backups);
  // Apps left on an own address their code cannot serve (APP-LIFE-342).
  await offerSharedAddress(io, installed?.ownAddressUnusable ?? [], options.yes);
  return outcome;
}

/** Set the database's backups up, create-if-missing, and say so when this run did. */
async function setUpBackups(io: Io): Promise<Partial<EnsureBackupsOpResult>> {
  const ensured = ((await runCloud(io, {
    name: "ensure-backups",
    input: {},
    owner: PLATFORM_RUN_OWNERS.ensureBackups,
    // The platform lock, as the install's own setup step holds: the backup
    // lock belongs to a backup on demand, which may run for many minutes.
    lock: "platform",
    command: "starkeep update --platform",
  })) ?? {}) as Partial<EnsureBackupsOpResult>;
  if (ensured.setUpLine) io.event({ type: "progress", message: ensured.setUpLine });
  return ensured;
}

/**
 * Set backups up for a cloud that answers no requests, or say why not and
 * return null. The backup that follows then fails too, and offers the way
 * back to service that this failure alone would not (CLOUD-SETUP-235).
 */
async function setUpHeldBackups(io: Io): Promise<Partial<EnsureBackupsOpResult> | null> {
  return setUpBackups(io).catch((err: unknown) => {
    if (err instanceof CliError && err.code === BUSY) throw err;
    io.warn((err instanceof Error ? err.message : String(err)).split("\n")[0]!);
    return null;
  });
}

/**
 * Set the database's backups up, create-if-missing, after the cloud data
 * server step, whether or not it redeployed (STA-309, plan D8). The update
 * says so once, when it set them up (CLOUD-SETUP-241), and names the command
 * that sets them up when the bootstrap's grants are missing (BACKUP-004);
 * otherwise it says nothing about backups.
 */
async function ensureBackupsStep(
  io: Io,
  fromInstall: EnsureBackupsOpResult | undefined,
): Promise<PlatformOutcome["backups"]> {
  const ensured = await setUpBackups(io);
  if (ensured.setUpLine) return "set up";
  if (fromInstall?.setUpLine) {
    io.event({ type: "progress", message: fromInstall.setUpLine });
    return "set up";
  }
  if (ensured.state === "not-set-up" && ensured.line) {
    // A redeploy's install summary already holds the same line.
    if (ensured.line !== fromInstall?.line) io.event({ type: "progress", message: ensured.line });
    return "not set up";
  }
  return "unchanged";
}

const noDeployment = () =>
  new CliError("This computer has no cloud deployment, so there is no bootstrap stack to update.");

/** Why AWS turned the terminal's credentials down, or null when `err` says something else. */
function credentialsReason(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err);
  return /no working AWS credentials/.test(message) ? message.split(". Sign in")[0]! : null;
}

const credentialsNeeded = (reason: string) =>
  new CliError(
    `The bootstrap stack needs the account's AWS credentials: ${reason}.\n` +
      "Sign in to the deployment's AWS account in this terminal, then run the update again.",
  );

/**
 * What `--bootstrap` needs, checked before an update with other parts changes
 * anything (CLOUD-SETUP-1046).
 */
export async function checkBootstrapNeeds(): Promise<void> {
  if (!readConfig()?.userPoolId) throw noDeployment();
  try {
    await checkBootstrapAccount();
  } catch (err) {
    const reason = credentialsReason(err);
    throw reason === null ? err : credentialsNeeded(reason);
  }
}

/**
 * The bootstrap stack's step, in the owner lane. `apply` is `--bootstrap`:
 * apply the change after a question, and stop when the terminal has no AWS
 * credentials. Without it, only preview: a pending change waits for the
 * owner, and so do the cloud redeploys, and missing credentials skip the step.
 */
export async function updateBootstrap(
  io: Io,
  options: { apply: boolean; yes: boolean; applyCommand?: string },
): Promise<string> {
  if (!readConfig()?.userPoolId) {
    if (options.apply) throw noDeployment();
    return "skipped";
  }
  if (!options.apply) {
    io.event({
      type: "progress",
      message: "Checking the bootstrap stack for changes (preview only)…",
    });
  }
  let result: string;
  try {
    result = await runBootstrapUpdate(io, {
      target: updateTarget({}),
      apply: options.apply,
      yes: options.yes,
      allowReplacement: false,
      verbose: false,
      // The warning below names the update's own command instead.
      rerunHint: false,
      // A new output such as CognitoDomain must reach the sign-in that the
      // update's cloud step, or the next command, starts.
      recordOutputs: true,
    });
  } catch (err) {
    // `update` has no --allow-replacement, so name the command that does.
    if (err instanceof ReplacementRefused) {
      throw new CliError(
        `Error: the change set removes or replaces ${err.risky} resource(s). Nothing was applied.\n` +
          "Review it with `starkeep cloud bootstrap-update`. If the change is intended, apply it with\n" +
          "`starkeep cloud bootstrap-update --apply --allow-replacement`, then run the update again.",
      );
    }
    const reason = credentialsReason(err);
    if (reason === null) throw err;
    // The person asked for the bootstrap update by name, so the update stops.
    if (options.apply) throw credentialsNeeded(reason);
    io.warn(
      `Skipped the bootstrap stack: ${reason}.\n` +
        `Sign in to the deployment's AWS account in this terminal, then run \`${options.applyCommand ?? APPLY_BOOTSTRAP}\`.`,
    );
    return "skipped";
  }
  // A pending change: the stack's change may grant what the new cloud data
  // server needs, so the cloud redeploys wait for it too. The update reports
  // that as its failure, once, with what else it held back.
  if (result === "declined") {
    throw new CliError(
      "The bootstrap update was declined, so the update stopped before the cloud data server.",
    );
  }
  return result;
}

/**
 * The deploy guard's refusal, for a cloud data server that runs commits this
 * checkout lacks, apart from the ones `held` carries.
 */
export function refuseBackward(platform: PlatformComparison, held: string[]): void {
  if (platform.kind !== "ahead" && platform.kind !== "diverged") return;
  const missing = withoutHeld(
    repoRoot(),
    platform.record.commit ?? "",
    platform.checkoutLacks,
    held,
  );
  if (missing.length === 0) return;
  try {
    assertNotBackward(
      {
        kind: "backward",
        recorded: platform.record.commit ?? "",
        dirty: platform.record.dirty,
        missing,
      },
      "The cloud data server",
      "`starkeep update --platform --force`",
    );
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err));
  }
}
