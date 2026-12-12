/**
 * `starkeep cloud backup`: the cloud database's backups from the terminal
 * (STA-309). The CLI is the reference surface; admin-web shows the same
 * state with the same sentences, from `@starkeep/admin-installer`.
 *
 * - `cloud backup` shows the settings, the last backup, a running backup,
 *   the kept backups and a warning (BACKUP-001 to BACKUP-004, BACKUP-008).
 * - `cloud backup list` lists every kept backup and the restore steps'
 *   document (BACKUP-018).
 * - `cloud backup now` backs up and waits (BACKUP-005 to BACKUP-007,
 *   BACKUP-014). It runs the `back-up-database` operation detached, so a
 *   closed terminal leaves the backup running in AWS.
 * - `cloud backup set`, `off` and `on` change the schedule (BACKUP-009 to
 *   BACKUP-013). Typing the command is the confirmation, so none asks.
 *
 * The reads and the schedule's changes run in this process with the admin
 * session: each is a few AWS calls, and none changes the deployment.
 */
import { join } from "node:path";
import {
  backupAwsForAdmin,
  changeBackupSettings,
  listKeptBackups,
  readBackupSetup,
  readBackupState,
  setScheduledBackups,
  type BackupAws,
  type BackupSetup,
  type BackupState,
  type BackUpResult,
} from "@starkeep/admin-installer/backups";
import {
  FREQUENCY_REFUSAL,
  KEEP_REFUSAL,
  frequencyRefusal,
  parseKeepDays,
  type BackupFrequency,
} from "@starkeep/admin-installer/backup-settings";
import {
  BACK_UP_NOW_LINE,
  KEEP_THEIR_EXPIRY_LINE,
  OFF_LINE,
  RESTORE_DOCUMENT,
  formatBackupDate,
  formatBackupTime,
  keptLine,
  kindWords,
  lastBackupLine,
  notSetUpLine,
  offWithKeptLine,
  restoreLine,
  runningLine,
  settingsLine,
  staleLine,
  takenLine,
} from "@starkeep/admin-installer/backups-text";
import { OperationError, exitCodeFor } from "@starkeep/admin-installer/operations/errors";
import { readConfig } from "@starkeep/operator/config";
import { PLATFORM_RUN_OWNERS } from "@starkeep/operator/operation-runs";
import { repoRoot } from "@starkeep/operator/repo-root";
import { adminCredentialsOrSignIn, cloudInstalled, runCloud } from "../cloud";
import { stringFlag, type Command } from "../command";
import { CliError, usageError } from "../errors";
import type { Io } from "../io";

function requireCloud(): void {
  if (!cloudInstalled()) {
    throw new CliError("This computer has no cloud. Run `starkeep setup --cloud` first.");
  }
}

async function backupAws(io: Io): Promise<BackupAws> {
  requireCloud();
  const config = (readConfig() ?? {}) as Record<string, unknown> & { stackPrefix: string };
  const admin = await adminCredentialsOrSignIn(io);
  return backupAwsForAdmin(config, admin);
}

/** An AWS Backup refusal as the CLI's failure, with the operation's exit code. */
async function withBackupErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof OperationError) {
      if (err.code === "INVALID_INPUT") throw usageError(err.message);
      throw new CliError(err.message, exitCodeFor(err.code), err.code);
    }
    throw err;
  }
}

/** The settings as one line. */
function setupLine(setup: BackupSetup): string {
  if (setup.state === "not-set-up") return setup.reason ?? notSetUpLine(setup.command);
  if (setup.state === "off") return OFF_LINE;
  return settingsLine(setup.frequency, setup.keepDays);
}

function setupData(setup: BackupSetup): Record<string, unknown> {
  if (setup.state === "not-set-up") {
    return {
      state: setup.state,
      command: setup.command,
      ...(setup.reason ? { reason: setup.reason } : {}),
    };
  }
  return { state: setup.state, frequency: setup.frequency, keepDays: setup.keepDays };
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** The status's lines, in the order the scenarios read them. */
function statusLines(state: BackupState): string[] {
  const lines = [setupLine(state.setup)];
  if (state.setup.state === "not-set-up") return lines;
  if (state.lastJob) {
    const failed =
      state.lastJob.state === "COMPLETED"
        ? null
        : (state.lastJob.reason ?? state.lastJob.state.toLowerCase());
    lines.push(lastBackupLine(state.lastJob.finishedAt ?? state.lastJob.createdAt, failed));
  } else if (state.lastSucceededAt) {
    lines.push(lastBackupLine(state.lastSucceededAt, null));
  }
  if (state.running) lines.push(runningLine(state.running.createdAt));
  lines.push(
    keptLine(state.kept.length, state.kept.at(-1)?.takenAt ?? null, state.kept[0]?.takenAt ?? null),
  );
  if (state.warning?.kind === "stale") lines.push(staleLine(state.warning.since));
  if (state.warning) lines.push(BACK_UP_NOW_LINE);
  return lines;
}

function statusData(state: BackupState): Record<string, unknown> {
  return {
    ...setupData(state.setup),
    lastBackup: state.lastJob
      ? {
          at: iso(state.lastJob.finishedAt ?? state.lastJob.createdAt),
          state: state.lastJob.state,
          reason: state.lastJob.reason,
        }
      : null,
    running: state.running ? { startedAt: iso(state.running.createdAt) } : null,
    kept: state.kept.length,
    oldest: iso(state.kept.at(-1)?.takenAt ?? null),
    newest: iso(state.kept[0]?.takenAt ?? null),
    warning: state.warning
      ? state.warning.kind === "failed"
        ? { kind: "failed", at: iso(state.warning.at), reason: state.warning.reason }
        : { kind: "stale", since: iso(state.warning.since) }
      : null,
  };
}

function finish(io: Io, lines: string[], data: Record<string, unknown>): void {
  if (!io.json) for (const line of lines) io.print(line);
  io.event({ type: "result", ok: true, data });
}

function noSubcommand(name: string, args: { positionals: string[] }): void {
  if (args.positionals.length > 0) {
    throw usageError(`"${name}" takes no argument "${args.positionals[0]}".`);
  }
}

export const cloudBackupCommand: Command = {
  name: "cloud backup",
  summary: "Show the cloud database's backups: the schedule, the last backup, and a warning",
  usage: "",
  lane: "admin",
  flags: {},
  details:
    "Shows the backup schedule and the time each backup is kept, the last backup and whether\n" +
    "it succeeded, a backup still running, and how many backups the cloud keeps. Warns when\n" +
    "the last scheduled backup failed or none succeeded for twice the schedule's interval.\n" +
    "Changes nothing. The subcommands list, now, set, off and on act on the backups.",
  async run(io, args) {
    if (args.positionals.length > 0) {
      throw usageError(
        `Unknown command "cloud backup ${args.positionals[0]}". The subcommands are list, now, set, off and on.`,
      );
    }
    const state = await readBackupState(await backupAws(io));
    finish(io, statusLines(state), statusData(state));
  },
};

export const cloudBackupListCommand: Command = {
  name: "cloud backup list",
  summary: "List the cloud database's kept backups, newest first",
  usage: "",
  lane: "admin",
  flags: {},
  details:
    "Lists every backup the cloud keeps with its time, its kind, its expiry, and its ID, then\n" +
    "names the document that gives the restore steps. Changes nothing.",
  async run(io, args) {
    noSubcommand("cloud backup list", args);
    const aws = await backupAws(io);
    const setup = await readBackupSetup(aws);
    const document = join(repoRoot(), RESTORE_DOCUMENT);
    if (setup.state === "not-set-up") {
      finish(io, [setupLine(setup)], { ...setupData(setup), backups: [] });
      return;
    }
    const kept = await listKeptBackups(aws, { kinds: true });
    const rows = kept.map((k) => ({
      taken: formatBackupTime(k.takenAt),
      kind: kindWords(k.kind),
      expires: k.expiresAt ? formatBackupDate(k.expiresAt) : "never",
      id: k.id,
    }));
    const lines: string[] = [];
    if (rows.length === 0) {
      lines.push("No backups kept.");
    } else {
      const w = {
        taken: Math.max(5, ...rows.map((r) => r.taken.length)),
        kind: Math.max(4, ...rows.map((r) => r.kind.length)),
        expires: Math.max(7, ...rows.map((r) => r.expires.length)),
      };
      lines.push(
        `${"TAKEN".padEnd(w.taken)}  ${"KIND".padEnd(w.kind)}  ${"EXPIRES".padEnd(w.expires)}  ID`,
      );
      for (const r of rows) {
        lines.push(
          `${r.taken.padEnd(w.taken)}  ${r.kind.padEnd(w.kind)}  ${r.expires.padEnd(w.expires)}  ${r.id}`,
        );
      }
    }
    lines.push("", restoreLine(document));
    finish(io, lines, {
      backups: kept.map((k) => ({
        id: k.id,
        takenAt: iso(k.takenAt),
        expiresAt: iso(k.expiresAt),
        ...k.kind,
      })),
      restoreDocument: document,
    });
  },
};

export const cloudBackupNowCommand: Command = {
  name: "cloud backup now",
  summary: "Back up the cloud database now and wait for the backup",
  usage: "",
  lane: "admin",
  flags: {},
  details:
    "Backs up the cloud database and waits for the backup to finish. The backup keeps the\n" +
    "schedule's time kept, whether scheduled backups are on or off. Waits for a running backup\n" +
    "first. A closed terminal leaves the backup running; `starkeep cloud backup` shows it.",
  async run(io, args) {
    noSubcommand("cloud backup now", args);
    requireCloud();
    const result = (await runCloud(io, {
      name: "back-up-database",
      input: { kind: "on-demand" },
      owner: PLATFORM_RUN_OWNERS.backUpDatabase,
      lock: "backup",
      command: "starkeep cloud backup now",
    })) as BackUpResult;
    finish(io, [takenLine(new Date(result.finishedAt), new Date(result.expiresAt))], { ...result });
  },
};

/**
 * Back up the cloud database before upgrade `upgradeId` and wait for the
 * backup (plan D5), for STA-295's platform update after it sets the
 * maintenance flag. The run has its own slot, so it never follows a backup
 * on demand that started earlier, and the platform lock, which the update
 * already holds. The owner names this process, so the call never follows
 * a run that an earlier update left going either: that run's backup may
 * predate this update, and the call refuses until it ends.
 *
 * Throws a CliError. Its code is BUSY when nothing started because another
 * run holds the slot or the lock: the same call may succeed once that run
 * ends. Any other code, such as BACKUP_FAILED or BACKUPS_NOT_SET_UP, means
 * the backup failed or cannot run.
 */
export async function backUpBeforeUpgrade(io: Io, upgradeId: string): Promise<BackUpResult> {
  return (await runCloud(io, {
    name: "back-up-before-upgrade",
    input: { kind: "before-upgrade", upgradeId },
    owner: `${PLATFORM_RUN_OWNERS.backUpBeforeUpgrade} ${upgradeId}, pid ${process.pid}`,
    lock: "platform",
    command: "starkeep update --platform",
  })) as BackUpResult;
}

/**
 * Whether the cloud keeps a backup of its current cluster that an update took
 * before `upgradeId`, at or after `heldSince`, when the cloud stopped serving.
 * An older one lacks what members wrote until then. `heldSince` comes from the
 * operator's clock and the backup's time from AWS. A wrong no costs one more
 * backup, and a wrong yes costs members' writes, so no margin widens the yes.
 * A list that AWS refuses is a no as well: the backup that follows then fails
 * with AWS's reason, where the update offers a way on (CLOUD-SETUP-235).
 */
export async function backupBeforeUpgradeExists(
  io: Io,
  upgradeId: string,
  heldSince: string,
): Promise<boolean> {
  const aws = await backupAws(io);
  const { clusterId } = aws.target;
  const since = Date.parse(heldSince);
  const kept = await listKeptBackups(aws, { kinds: true }).catch(() => []);
  return kept.some(
    (k) =>
      k.kind.kind === "before-upgrade" &&
      k.kind.upgradeId === upgradeId &&
      clusterId !== null &&
      k.clusterId === clusterId &&
      k.takenAt.getTime() >= since,
  );
}

export const cloudBackupSetCommand: Command = {
  name: "cloud backup set",
  summary: "Change how often the cloud backs up, how long it keeps each backup, or both",
  usage: "[--frequency <frequency>] [--keep <days>]",
  lane: "admin",
  flags: {
    frequency: {
      type: "string",
      description: "hourly, twice-daily, daily, weekly, or monthly.",
    },
    keep: { type: "string", description: "Days to keep each new backup, 1 to 3650." },
  },
  details:
    "Changes the schedule for new backups. Either flag alone keeps the other setting. Backups\n" +
    "already taken keep their expiry. Works whether scheduled backups are on or off.",
  async run(io, args) {
    noSubcommand("cloud backup set", args);
    const frequencyText = stringFlag(args, "frequency");
    const keepText = stringFlag(args, "keep");
    if (frequencyText === undefined && keepText === undefined) {
      throw usageError("Name --frequency, --keep, or both.");
    }
    if (frequencyText !== undefined && frequencyRefusal(frequencyText)) {
      throw usageError(FREQUENCY_REFUSAL);
    }
    const keepDays = keepText === undefined ? undefined : parseKeepDays(keepText);
    if (keepDays === null) throw usageError(KEEP_REFUSAL);
    const aws = await backupAws(io);
    const setup = await withBackupErrors(() =>
      changeBackupSettings(aws, {
        ...(frequencyText !== undefined ? { frequency: frequencyText as BackupFrequency } : {}),
        ...(keepDays !== undefined ? { keepDays } : {}),
      }),
    );
    const lines =
      setup.state === "off"
        ? [settingsLine(setup.frequency, setup.keepDays), OFF_LINE, KEEP_THEIR_EXPIRY_LINE]
        : [setupLine(setup), KEEP_THEIR_EXPIRY_LINE];
    finish(io, lines, setupData(setup));
  },
};

export const cloudBackupOffCommand: Command = {
  name: "cloud backup off",
  summary: "Turn scheduled backups of the cloud database off",
  usage: "",
  lane: "admin",
  flags: {},
  details:
    "Stops scheduled backups and keeps the schedule for `starkeep cloud backup on`. Kept backups\n" +
    "expire as scheduled. `starkeep cloud backup now` still backs up.",
  async run(io, args) {
    noSubcommand("cloud backup off", args);
    const aws = await backupAws(io);
    const setup = await withBackupErrors(() => setScheduledBackups(aws, false));
    const kept = await listKeptBackups(aws, { kinds: false });
    finish(io, [offWithKeptLine(kept.length)], { ...setupData(setup), kept: kept.length });
  },
};

export const cloudBackupOnCommand: Command = {
  name: "cloud backup on",
  summary: "Turn scheduled backups of the cloud database on, with the saved schedule",
  usage: "",
  lane: "admin",
  flags: {},
  details: "Starts scheduled backups again with the schedule saved before they were turned off.",
  async run(io, args) {
    noSubcommand("cloud backup on", args);
    const aws = await backupAws(io);
    const setup = await withBackupErrors(() => setScheduledBackups(aws, true));
    finish(io, [setupLine(setup)], setupData(setup));
  },
};

export const BACKUP_COMMANDS: Command[] = [
  cloudBackupCommand,
  cloudBackupListCommand,
  cloudBackupNowCommand,
  cloudBackupSetCommand,
  cloudBackupOffCommand,
  cloudBackupOnCommand,
];
