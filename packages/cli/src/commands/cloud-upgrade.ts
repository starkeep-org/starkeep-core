/**
 * The parts of `starkeep update --platform` around a cloud database upgrade
 * that changes stored data (STA-295, plan for release 2, C7): the survey and
 * the question before it, the backup, and the copy of the stored files.
 */
import type {
  EnsureBackupsOpResult,
  MoveObjectsInput,
  SurveyInput,
  SurveyResult,
} from "@starkeep/admin-installer/operations";
import { takenLine } from "@starkeep/admin-installer/backups-text";
import { PLATFORM_RUN_OWNERS } from "@starkeep/operator/operation-runs";
import { BUSY, runCloud } from "../cloud";
import { CliError } from "../errors";
import type { Io } from "../io";
import { backUpBeforeUpgrade } from "./backup";
import { clearCloudUpgrading, cloudServesWithoutUpgrade, HELD_ELSEWHERE } from "./cloud-database";

const COMMAND = "starkeep update --platform";
/** What a stopped update says of a cloud that answers no requests. */
const HELD = `The cloud stays upgrading. Run \`${COMMAND}\` again.`;

/** "1 file", "12,345 files". */
export function fileCount(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "file" : "files"}`;
}

/** A size in decimal units, as S3's console and the macOS Finder show it. */
export function fileSize(bytes: number): string {
  const units = ["bytes", "kB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit === 0 || value >= 99.95 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** What the old layout holds. Changes nothing in the cloud's data. */
export async function surveyOldLayout(
  io: Io,
  { command = COMMAND, ...input }: SurveyInput & { command?: string } = {},
): Promise<SurveyResult> {
  return (await runCloud(io, {
    name: "survey-old-layout",
    input,
    owner: PLATFORM_RUN_OWNERS.surveyOldLayout,
    lock: "platform",
    command,
  })) as SurveyResult;
}

/**
 * Say what the move to the common data layout copies (CLOUD-SETUP-220), or
 * refuse it while S3 cannot copy an archived file (CLOUD-SETUP-221).
 */
export async function announceMove(io: Io): Promise<void> {
  const { files, bytes, archivedKeys } = await surveyOldLayout(io);
  const archived = archivedKeys.length;
  if (archived > 0) {
    throw new CliError(
      (archived === 1
        ? "1 file under shared/ is archived. Restore it, then run the update again."
        : `${fileCount(archived)} under shared/ are archived. Restore them, then run the update again.`) +
        `\n${archivedKeys.map((key) => `  ${key}`).join("\n")}`,
    );
  }
  io.event({
    type: "progress",
    message:
      `The upgrade copies ${fileCount(files)} (${fileSize(bytes)}) from shared/ to common-data/ ` +
      "and keeps the originals. Devices stop syncing until they update.",
  });
}

/**
 * Decide on the backup before the cloud is held, when a refusal still costs
 * nothing. `ensured` is the result of setting backups up, which every cloud
 * needs first (CLOUD-SETUP-231). A cloud whose operator turned scheduled
 * backups off asks, with yes as the default (CLOUD-SETUP-252).
 */
export async function wantsBackup(
  io: Io,
  ensured: Partial<EnsureBackupsOpResult>,
  yes: boolean,
): Promise<boolean> {
  if (ensured.state === "not-set-up") {
    throw new CliError(`${ensured.line ?? "Backups are not set up."} The upgrade did not start.`);
  }
  if (ensured.state !== "off") return true;
  return io.confirm("Backups are off. Back up first?", { yes, defaultYes: true });
}

const OFFERS_AT_A_TERMINAL =
  "At a terminal and without --yes, the update offers to continue without a backup.";

/**
 * Back up the held cloud before `upgradeId` (CLOUD-SETUP-250). A failure
 * returns the cloud to service, since no stored data changed yet
 * (CLOUD-SETUP-229, CLOUD-SETUP-251), but only when the code that the cloud
 * runs serves members without the upgrade (CLOUD-SETUP-233).
 *
 * `release` is the time of the hold that a failure may end. It is null when
 * the update resumes an earlier one, which may have gone further than this
 * backup and pointed the apps at the new layout. The cloud then stays held
 * until the upgrade finishes.
 *
 * A cloud that stays held serves nobody for as long as AWS refuses the
 * backup, so a person at a terminal may continue without one (CLOUD-SETUP-235).
 * `--yes` approves no such step (CLOUD-SETUP-236). A backup that only waits
 * for another one offers nothing, because a later update can take it.
 */
export async function backUpHeldCloud(
  io: Io,
  upgradeId: string,
  options: { release: string | null; yes: boolean },
): Promise<void> {
  try {
    const taken = await backUpBeforeUpgrade(io, upgradeId);
    io.event({
      type: "progress",
      message: takenLine(new Date(taken.finishedAt), new Date(taken.expiresAt)),
    });
  } catch (err) {
    const busy = err instanceof CliError && err.code === BUSY;
    // A failed run's message names its log on a second line, which stays last.
    const [failed, ...log] = (err instanceof Error ? err.message : String(err)).split("\n");
    const reason = busy
      ? ["Another backup is running. The upgrade did not start. Run the update again once it ends."]
      : [`${failed} The upgrade did not start.`, ...log];
    if (options.release !== null && (await cloudServesWithoutUpgrade(io))) {
      const released = await clearCloudUpgrading(io, options.release).catch(() => null);
      // A lost answer may follow a clear that worked. The cloud may then serve
      // members, and an upgrade that went on would change the data under them.
      if (!released) {
        const state = released === null ? HELD : HELD_ELSEWHERE;
        throw new CliError([reason[0], state, ...reason.slice(1)].join("\n"));
      }
      io.event({ type: "progress", message: "The cloud is back in service." });
      throw new CliError(reason.join("\n"));
    }
    if (busy) throw new CliError([...reason, HELD].join("\n"));
    if (options.yes || !io.interactive()) {
      throw new CliError([reason[0], HELD, OFFERS_AT_A_TERMINAL, ...log].join("\n"));
    }
    io.warn(failed!);
    if (await io.confirm("Continue without a backup?", { yes: false })) {
      if (log.length > 0) io.warn(log.join("\n"));
      return;
    }
    throw new CliError([reason[0], HELD, ...log].join("\n"));
  }
}

/**
 * Run one step of an upgrade. While the cloud is held, a failure also says
 * that members still wait, before the line that names the log. A hold that an
 * update elsewhere took over already says so.
 */
export async function upgradeStep<T>(holding: boolean, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!holding || message === HELD_ELSEWHERE) throw err;
    const lines = message.split("\n");
    const failure = err instanceof CliError ? err : null;
    lines.splice(failure?.logPath ? -1 : lines.length, 0, HELD);
    throw new CliError(
      lines.join("\n"),
      failure?.exitCode,
      failure?.code,
      failure?.logPath,
      failure?.data,
    );
  }
}

/** Copy the stored files to the common data layout (CLOUD-SETUP-223). */
export async function moveObjects(io: Io, input: MoveObjectsInput): Promise<void> {
  await runCloud(io, {
    name: "move-objects",
    input: { ...input },
    owner: PLATFORM_RUN_OWNERS.moveObjects,
    lock: "platform",
    command: COMMAND,
  });
}

/** Point every installed app's role at the new layout (SHARED-218). */
export async function refreshAppRoles(io: Io): Promise<void> {
  await runCloud(io, {
    name: "refresh-app-roles",
    input: {},
    owner: PLATFORM_RUN_OWNERS.refreshAppRoles,
    lock: "platform",
    command: COMMAND,
  });
}

/** The move's last line (CLOUD-SETUP-222). */
export const ORIGINALS_KEPT =
  "Kept the originals under shared/. Once members' devices work, run `starkeep update --cleanup`.";
