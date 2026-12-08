/**
 * The backup sentences the CLI and admin-web share (STA-309): times in the
 * local zone with the zone named (R18), and the lines the scenarios quote.
 */
import { describe, expect, it } from "vitest";
import {
  formatBackupDate,
  formatBackupTime,
  keptAfterRemovalLine,
  keptLine,
  lastBackupLine,
  notSetUpLine,
  offWithKeptLine,
  settingsLine,
  setUpOnceLine,
  takenLine,
} from "../src/backups-text";

const AT = new Date("2026-12-08T05:07:00Z");

describe("backup text", () => {
  it("names the time zone with every time", () => {
    expect(formatBackupTime(AT, "America/Los_Angeles")).toBe("2026-12-07 21:07 PST");
    expect(formatBackupTime(AT, "UTC")).toBe("2026-12-08 05:07 UTC");
    expect(formatBackupDate(AT, "UTC")).toBe("2026-12-08");
  });

  it("says the settings, off, and not set up in the scenarios' words", () => {
    expect(settingsLine("daily", 30)).toBe("Backups: daily, kept 30 days.");
    expect(settingsLine("weekly", 1)).toBe("Backups: weekly, kept 1 day.");
    expect(setUpOnceLine("daily", 30)).toBe(
      "Backups: daily, kept 30 days. Change with `starkeep cloud backup set`.",
    );
    expect(offWithKeptLine(30)).toBe("Backups: off. 30 kept backups expire as scheduled.");
    expect(offWithKeptLine(0)).toBe("Backups: off.");
    expect(notSetUpLine("starkeep update --platform --bootstrap")).toBe(
      "Backups: not set up. Run `starkeep update --platform --bootstrap` to set them up.",
    );
  });

  it("says how the last backup ended, with a failure's reason", () => {
    expect(lastBackupLine(AT, null)).toMatch(/^Last backup: 2026-12-0\d \d\d:07 \S+, succeeded\.$/);
    expect(lastBackupLine(AT, "Cluster is not available.")).toMatch(
      /, failed: Cluster is not available\.$/,
    );
  });

  it("counts kept backups with the oldest and the newest", () => {
    expect(keptLine(0, null, null)).toBe("Kept: no backups.");
    expect(keptLine(30, AT, AT)).toMatch(/^Kept: 30 backups, oldest .+, newest .+\.$/);
    expect(keptAfterRemovalLine(30, null)).toBe("Kept 30 backups of the database.");
    expect(keptAfterRemovalLine(1, null)).toBe("Kept 1 backup of the database.");
  });

  it("says when a backup was taken and until when it stays", () => {
    expect(takenLine(AT, new Date("2027-01-07T12:00:00Z"))).toMatch(
      /^Backup taken at .+, kept until 2027-01-07\.$/,
    );
  });
});
