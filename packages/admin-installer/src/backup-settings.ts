/**
 * The cloud database's backup settings: the frequencies a cloud operator may
 * choose, the AWS Backup schedule each one maps to, and the limits on how long
 * each backup stays (STA-309, R4).
 *
 * The CLI and admin-web both check a change here before it reaches AWS, so
 * they refuse the same settings with the same words (BACKUP-011).
 */

export const BACKUP_FREQUENCIES = ["hourly", "twice-daily", "daily", "weekly", "monthly"] as const;

export type BackupFrequency = (typeof BACKUP_FREQUENCIES)[number];

export interface BackupSettings {
  frequency: BackupFrequency;
  keepDays: number;
}

/** What a new deployment, and an existing one at its first update, gets (R1, R2). */
export const DEFAULT_BACKUP_SETTINGS: BackupSettings = { frequency: "daily", keepDays: 30 };

export const MIN_KEEP_DAYS = 1;
export const MAX_KEEP_DAYS = 3650;

/**
 * Every backup rule and every backup on demand starts within an hour and
 * finishes within three. AWS's default start window of eight hours would let
 * an hourly backup start hours late, and the "no backup" warning would fire
 * on a healthy schedule (plan D4, probe 6).
 */
export const START_WINDOW_MINUTES = 60;
export const COMPLETION_WINDOW_MINUTES = 180;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Each frequency's schedule, in UTC, and the interval the warning measures against. */
const SCHEDULES: Record<BackupFrequency, { expression: string; intervalMs: number }> = {
  hourly: { expression: "cron(0 * ? * * *)", intervalMs: HOUR_MS },
  "twice-daily": { expression: "cron(0 5,17 ? * * *)", intervalMs: 12 * HOUR_MS },
  daily: { expression: "cron(0 5 ? * * *)", intervalMs: DAY_MS },
  weekly: { expression: "cron(0 5 ? * SUN *)", intervalMs: 7 * DAY_MS },
  monthly: { expression: "cron(0 5 1 * ? *)", intervalMs: 31 * DAY_MS },
};

/** The fewest days a backup of each frequency must stay, so the cloud is never without one. */
const MIN_KEEP_BY_FREQUENCY: Record<BackupFrequency, number> = {
  hourly: MIN_KEEP_DAYS,
  "twice-daily": MIN_KEEP_DAYS,
  daily: MIN_KEEP_DAYS,
  weekly: 7,
  monthly: 31,
};

export function isBackupFrequency(value: string): value is BackupFrequency {
  return (BACKUP_FREQUENCIES as readonly string[]).includes(value);
}

/** The AWS Backup schedule expression of a frequency. */
export function scheduleExpressionOf(frequency: BackupFrequency): string {
  return SCHEDULES[frequency].expression;
}

/**
 * The frequency a rule's schedule expression stands for. A rule someone
 * changed in the AWS console reads as `custom`, and the next change of
 * settings replaces it.
 */
export function frequencyOfSchedule(expression: string | undefined): BackupFrequency | "custom" {
  const found = BACKUP_FREQUENCIES.find((f) => SCHEDULES[f].expression === expression?.trim());
  return found ?? "custom";
}

/** The time between two scheduled backups of a frequency, in milliseconds. */
export function intervalMsOf(frequency: BackupFrequency): number {
  return SCHEDULES[frequency].intervalMs;
}

export const FREQUENCY_REFUSAL =
  "Frequency must be hourly, twice-daily, daily, weekly, or monthly.";
export const KEEP_REFUSAL = `Keep must be ${MIN_KEEP_DAYS} to ${MAX_KEEP_DAYS} days.`;

/** The refusal for a frequency the cloud cannot keep, or null for a valid one. */
export function frequencyRefusal(text: string): string | null {
  return isBackupFrequency(text) ? null : FREQUENCY_REFUSAL;
}

/**
 * The number of days a `--keep` value names, or null when the text is not a
 * whole number of days in range.
 */
export function parseKeepDays(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const days = Number(text.trim());
  return days >= MIN_KEEP_DAYS && days <= MAX_KEEP_DAYS ? days : null;
}

/**
 * Why `settings` cannot be saved, in the words the CLI and admin-web show,
 * or null when they can. A time kept shorter than the interval is refused,
 * because the cloud would spend part of each interval with no backup.
 */
export function settingsRefusal(settings: BackupSettings): string | null {
  if (!isBackupFrequency(settings.frequency)) return FREQUENCY_REFUSAL;
  const days = settings.keepDays;
  if (!Number.isInteger(days) || days < MIN_KEEP_DAYS || days > MAX_KEEP_DAYS) return KEEP_REFUSAL;
  const floor = MIN_KEEP_BY_FREQUENCY[settings.frequency];
  if (days < floor) {
    return `Keep backups at least ${floor} days for ${settings.frequency} backups.`;
  }
  return null;
}
