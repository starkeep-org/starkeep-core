/**
 * The backup frequencies, their schedules and the limits on the time kept
 * (STA-309, R4, BACKUP-011).
 */
import { describe, expect, it } from "vitest";
import {
  BACKUP_FREQUENCIES,
  DEFAULT_BACKUP_SETTINGS,
  frequencyOfSchedule,
  frequencyRefusal,
  intervalMsOf,
  parseKeepDays,
  scheduleExpressionOf,
  settingsRefusal,
} from "../src/backup-settings";

const DAY = 24 * 60 * 60 * 1000;

describe("backup settings", () => {
  it("defaults to daily backups kept for 30 days", () => {
    expect(DEFAULT_BACKUP_SETTINGS).toEqual({ frequency: "daily", keepDays: 30 });
  });

  it.each([
    ["hourly", "cron(0 * ? * * *)", DAY / 24],
    ["twice-daily", "cron(0 5,17 ? * * *)", DAY / 2],
    ["daily", "cron(0 5 ? * * *)", DAY],
    ["weekly", "cron(0 5 ? * SUN *)", 7 * DAY],
    ["monthly", "cron(0 5 1 * ? *)", 31 * DAY],
  ] as const)("maps %s to %s and back, with its interval", (frequency, expression, interval) => {
    expect(scheduleExpressionOf(frequency)).toBe(expression);
    expect(frequencyOfSchedule(expression)).toBe(frequency);
    expect(intervalMsOf(frequency)).toBe(interval);
  });

  it("reads any other schedule as custom", () => {
    expect(frequencyOfSchedule("cron(30 2 ? * * *)")).toBe("custom");
    expect(frequencyOfSchedule(undefined)).toBe("custom");
  });

  it("lists exactly the five frequencies", () => {
    expect([...BACKUP_FREQUENCIES]).toEqual([
      "hourly",
      "twice-daily",
      "daily",
      "weekly",
      "monthly",
    ]);
    expect(frequencyRefusal("fortnightly")).toBe(
      "Frequency must be hourly, twice-daily, daily, weekly, or monthly.",
    );
    expect(frequencyRefusal("weekly")).toBeNull();
  });

  it.each([
    ["0", null],
    ["1", 1],
    ["3650", 3650],
    ["3651", null],
    ["-3", null],
    ["7.5", null],
    ["ten", null],
  ])("parses --keep %s as %s", (text, days) => {
    expect(parseKeepDays(text)).toBe(days);
  });

  it.each([
    [{ frequency: "daily", keepDays: 0 }, "Keep must be 1 to 3650 days."],
    [{ frequency: "daily", keepDays: 1 }, null],
    [{ frequency: "daily", keepDays: 3650 }, null],
    [{ frequency: "daily", keepDays: 3651 }, "Keep must be 1 to 3650 days."],
    [{ frequency: "hourly", keepDays: 1 }, null],
    [{ frequency: "weekly", keepDays: 6 }, "Keep backups at least 7 days for weekly backups."],
    [{ frequency: "weekly", keepDays: 7 }, null],
    [{ frequency: "monthly", keepDays: 30 }, "Keep backups at least 31 days for monthly backups."],
    [{ frequency: "monthly", keepDays: 31 }, null],
  ] as const)("refuses %j with %s", (settings, refusal) => {
    expect(settingsRefusal(settings)).toBe(refusal);
  });
});
