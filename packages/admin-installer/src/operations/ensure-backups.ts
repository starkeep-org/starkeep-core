/**
 * Set the cloud database's backups up, create-if-missing (STA-309, plan D8).
 * The cloud data server install runs the same step; a platform update runs
 * this operation after the cloud data server step, whether or not the cloud
 * data server redeployed, so a bootstrap update applied after a redeploy
 * still sets backups up.
 */
import {
  clusterIdOf,
  createBackupClient,
  ensureBackups,
  type BackupAws,
  type BackupSetup,
} from "../backups";
import { OFF_LINE, notSetUpLine, setUpOnceLine, settingsLine } from "../backups-text";
import type { Operation, OperationContext } from "./context";
import {
  loadInstallerConfig,
  regionOf,
  resolveAccountId,
  type InstallerFileConfig,
} from "./config";

/**
 * The Backup client for an operation: the admin lane's, unless a test passes
 * one. `inLane` says the caller already applied the admin lane.
 */
export async function backupAwsFor(
  ctx: OperationContext,
  config: InstallerFileConfig,
  options: { inLane?: boolean } = {},
): Promise<BackupAws> {
  const region = regionOf(config);
  if (!options.inLane) await ctx.adminLane(region);
  const accountId = await resolveAccountId(ctx, config, region);
  return {
    client: ctx.overrides?.backupClient ?? createBackupClient(region),
    target: {
      stackPrefix: config.stackPrefix,
      region,
      accountId,
      clusterId: clusterIdOf(config.auroraEndpoint),
    },
    ...(ctx.overrides?.sleep ? { sleep: ctx.overrides.sleep } : {}),
  };
}

/** The settings as one line: "Backups: daily, kept 30 days.", "Backups: off." or "not set up". */
export function setupLine(setup: BackupSetup): string {
  if (setup.state === "not-set-up") return setup.reason ?? notSetUpLine(setup.command);
  if (setup.state === "off") return OFF_LINE;
  return settingsLine(setup.frequency, setup.keepDays);
}

export interface EnsureBackupsOpResult {
  /** Whether this run set backups up for the first time. */
  created: boolean;
  state: BackupSetup["state"];
  /** The settings as one line. */
  line: string;
  /** The update's one-time line, when this run set backups up (CLOUD-SETUP-241). */
  setUpLine?: string;
}

/** The operation's result for an ensured setup. */
export function ensureResult(created: boolean, setup: BackupSetup): EnsureBackupsOpResult {
  return {
    created,
    state: setup.state,
    line: setupLine(setup),
    ...(created && setup.state !== "not-set-up"
      ? { setUpLine: setUpOnceLine(setup.frequency, setup.keepDays) }
      : {}),
  };
}

export const ensureBackupsOp: Operation<Record<string, never>, EnsureBackupsOpResult> = async (
  ctx,
) => {
  const config = loadInstallerConfig(ctx.starkeepDir);
  const result = await ensureBackups(await backupAwsFor(ctx, config));
  return ensureResult(result.created, result.setup);
};
