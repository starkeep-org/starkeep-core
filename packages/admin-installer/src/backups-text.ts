/**
 * Every sentence the CLI and admin-web show about the cloud database's
 * backups, so both say the same thing in the same words (STA-309, plan D6).
 * Times show in the local time zone, with the zone named (R18).
 */
import type { BackupFrequency } from "./backup-settings";

/** The document that gives the restore steps, from the checkout's root (BACKUP-018). */
export const RESTORE_DOCUMENT = "docs/restoring-a-backup.md";

/** The command that takes a backup now, which every warning names. */
export const BACK_UP_NOW_COMMAND = "starkeep cloud backup now";

/** The update command that sets backups up when the sign-in lacks the grants (BACKUP-004). */
export const SET_UP_WITH_BOOTSTRAP = "starkeep update --platform --bootstrap";
/** The update command that sets backups up when the sign-in has the grants. */
export const SET_UP_WITH_UPDATE = "starkeep update --platform";

/** "2026-12-08 05:00 PST": a time in the local zone, with the zone's short name. */
export function formatBackupTime(date: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
    ...(timeZone ? { timeZone } : {}),
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} ${part("timeZoneName")}`;
}

/** "2027-01-07": a date in the local zone. */
export function formatBackupDate(date: Date, timeZone?: string): string {
  return formatBackupTime(date, timeZone).slice(0, 10);
}

/** "daily, kept 30 days" */
export function settingsWords(frequency: BackupFrequency | "custom", keepDays: number): string {
  const often = frequency === "custom" ? "custom schedule" : frequency;
  return `${often}, kept ${keepDays} ${keepDays === 1 ? "day" : "days"}`;
}

/** "Backups: daily, kept 30 days." */
export function settingsLine(frequency: BackupFrequency | "custom", keepDays: number): string {
  return `Backups: ${settingsWords(frequency, keepDays)}.`;
}

export const OFF_LINE = "Backups: off.";

/** "Backups: not set up. Run `<command>` to set them up." */
export function notSetUpLine(command: string): string {
  return `Backups: not set up. Run \`${command}\` to set them up.`;
}

/** The update's one-time line when it set backups up (CLOUD-SETUP-241). */
export function setUpOnceLine(frequency: BackupFrequency | "custom", keepDays: number): string {
  return `${settingsLine(frequency, keepDays)} Change with \`starkeep cloud backup set\`.`;
}

/** The refusal when the account has AWS Backup off for DSQL in the region (plan D9). */
export function regionOffLine(region: string): string {
  return (
    `AWS Backup is off for Aurora DSQL in ${region}. Turn it on in the AWS Backup console's ` +
    "Settings, then run `starkeep update --platform`."
  );
}

/** "Last backup: <time>, succeeded." or "Last backup: <time>, failed: <reason>." */
export function lastBackupLine(at: Date, failure: string | null): string {
  return failure === null
    ? `Last backup: ${formatBackupTime(at)}, succeeded.`
    : `Last backup: ${formatBackupTime(at)}, failed: ${withoutPeriod(failure)}.`;
}

/** "Running: backup started at <time>." */
export function runningLine(startedAt: Date): string {
  return `Running: backup started at ${formatBackupTime(startedAt)}.`;
}

/** "Kept: 30 backups, oldest <time>, newest <time>." */
export function keptLine(count: number, oldest: Date | null, newest: Date | null): string {
  if (count === 0 || !oldest || !newest) return "Kept: no backups.";
  if (count === 1) return `Kept: 1 backup, taken ${formatBackupTime(newest)}.`;
  return `Kept: ${count} backups, oldest ${formatBackupTime(oldest)}, newest ${formatBackupTime(newest)}.`;
}

/** "No backup has succeeded since <time>." */
export function staleLine(since: Date | null): string {
  return since
    ? `No backup has succeeded since ${formatBackupTime(since)}.`
    : "No backup has succeeded yet.";
}

/** "Run `starkeep cloud backup now` to back up now." */
export const BACK_UP_NOW_LINE = `Run \`${BACK_UP_NOW_COMMAND}\` to back up now.`;

export const BACKING_UP_LINE = "Backing up the cloud database.";
export const WAITING_LINE = "Waiting for the running backup to finish.";
export const OFF_BEFORE_UPGRADE_LINE = "Backups are off. Backing up before the upgrade.";

/** "Backup taken at <time>, kept until <date>." */
export function takenLine(takenAt: Date, expiresAt: Date | null): string {
  return expiresAt
    ? `Backup taken at ${formatBackupTime(takenAt)}, kept until ${formatBackupDate(expiresAt)}.`
    : `Backup taken at ${formatBackupTime(takenAt)}.`;
}

/** "Backup failed: <reason>." */
export function failedLine(reason: string): string {
  return `Backup failed: ${withoutPeriod(reason)}.`;
}

/** What `set` and `off` say about backups already taken (BACKUP-010, F65 option 1). */
export const KEEP_THEIR_EXPIRY_LINE = "Backups already taken keep their expiry.";

/** "Backups: off. <n> kept backups expire as scheduled." */
export function offWithKeptLine(kept: number): string {
  if (kept === 0) return OFF_LINE;
  return `${OFF_LINE} ${kept} kept ${kept === 1 ? "backup expires" : "backups expire"} as scheduled.`;
}

/** The kind of a kept backup, as the list names it. */
export function kindWords(
  kind:
    | { kind: "scheduled" }
    | { kind: "on-demand" }
    | { kind: "before-upgrade"; upgradeId: string },
): string {
  switch (kind.kind) {
    case "scheduled":
      return "scheduled";
    case "on-demand":
      return "on demand";
    case "before-upgrade":
      return `before upgrade ${kind.upgradeId}`;
  }
}

/** The list's last line, with the restore document's path. */
export function restoreLine(documentPath: string): string {
  return `Restore steps: ${documentPath}`;
}

/** What the uninstall's warning adds (CLOUD-SETUP-243). */
export const KEPT_ON_UNINSTALL_LINE = "The database's backups are kept until they expire.";

/** "Kept <n> backups of the database. The last expires on <date>." */
export function keptAfterRemovalLine(count: number, lastExpiry: Date | null): string {
  const kept = `Kept ${count} ${count === 1 ? "backup" : "backups"} of the database.`;
  return lastExpiry ? `${kept} The last expires on ${formatBackupDate(lastExpiry)}.` : kept;
}

function withoutPeriod(text: string): string {
  return text.trim().replace(/\.+$/, "");
}
