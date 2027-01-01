/**
 * What Drive says about where a file lives, one case per combination of what
 * this computer holds and what the cloud answered.
 */
import { describe, expect, it } from "vitest";
import type { CloudRecord, DriveRecord } from "../src/lib/drive-client";
import { syncStatus, type CloudAnswer } from "../src/lib/sync-status";

const KEY = "common-data/u/image/abc";

function here(holdsFile: boolean, version = 1): DriveRecord {
  return {
    id: "a",
    version,
    object_storage_key: KEY,
    availability: { state: holdsFile ? "instant" : "absent" },
  } as DriveRecord;
}

function cloud(
  availability: CloudRecord["availability"],
  over: Partial<CloudRecord> = {},
): CloudAnswer {
  return {
    kind: "answered",
    record: { id: "a", version: 1, object_storage_key: KEY, availability, ...over } as CloudRecord,
  };
}

const HELD = cloud({ state: "instant" });

describe("syncStatus", () => {
  it.each([
    ["a file the cloud does not list", here(true), { kind: "answered", record: null }],
    ["a file the cloud lists and still waits for", here(true), cloud({ state: "awaiting-upload" })],
    ["a file the cloud lists and does not hold", here(true), cloud({ state: "absent" })],
    ["any file on a computer without a cloud", here(true), { kind: "no-cloud" }],
  ] as Array<[string, DriveRecord, CloudAnswer]>)("is local-only for %s", (_, local, answer) => {
    expect(syncStatus(local, answer)).toBe("local-only");
  });

  it("is unknown without a cloud for a file that this computer does not hold either (DRIVE-1151)", () => {
    expect(syncStatus(here(false), { kind: "no-cloud" })).toBe("unknown");
  });

  it("is not local-only for a file that the cloud does not list and this computer does not hold (DRIVE-1152)", () => {
    expect(syncStatus(here(false), { kind: "answered", record: null })).toBe("not-in-cloud-yet");
  });

  it("is unknown without a cloud for a file that this computer does not know", () => {
    expect(syncStatus(null, { kind: "no-cloud" })).toBe("unknown");
  });

  it("is not-in-cloud-yet for a file that another device still has to upload", () => {
    expect(syncStatus(here(false), cloud({ state: "awaiting-upload" }))).toBe("not-in-cloud-yet");
    expect(syncStatus(null, cloud({ state: "awaiting-upload" }))).toBe("not-in-cloud-yet");
  });

  it("is synced once the cloud holds the file, whether or not this computer keeps a copy", () => {
    expect(syncStatus(here(true), HELD)).toBe("synced");
    expect(syncStatus(here(false), HELD)).toBe("synced");
    expect(syncStatus(here(true), cloud({ state: "archived" }))).toBe("synced");
    expect(syncStatus(here(true), cloud({ state: "restoring" }))).toBe("synced");
  });

  it("is modified-locally only when this computer is ahead of the cloud", () => {
    expect(syncStatus(here(true, 2), HELD)).toBe("modified-locally");
    expect(syncStatus(here(true, 1), cloud({ state: "instant" }, { version: 5 }))).toBe("synced");
  });

  it("is cloud-only for a file this computer does not know", () => {
    expect(syncStatus(null, HELD)).toBe("cloud-only");
  });

  it("is unknown when the cloud's check failed", () => {
    const failed = cloud({ state: "instant", unchecked: true });
    expect(syncStatus(here(true), failed)).toBe("unknown");
    expect(syncStatus(here(true, 2), failed)).toBe("unknown");
    expect(syncStatus(null, failed)).toBe("unknown");
  });

  it("is unknown when a set-up cloud gave no answer", () => {
    expect(syncStatus(here(true), { kind: "no-answer" })).toBe("unknown");
    expect(syncStatus(null, { kind: "no-answer" })).toBe("unknown");
  });

  it("is unknown when an older cloud answers without checking its storage", () => {
    // Such a cloud stores its files under the prefix before `common-data/`, and
    // says "instant" for a file that is still on its way.
    const older = cloud({ state: "instant" }, { object_storage_key: "before-the-move/image/abc" });
    expect(syncStatus(here(true), older)).toBe("unknown");
    expect(syncStatus(here(true), cloud(undefined))).toBe("unknown");
  });
});
