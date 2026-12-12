/**
 * The sync protocol version: the whole number that devices and the cloud
 * must agree on before they exchange records and files (STA-295, R18, R23).
 */
import { describe, expect, it } from "vitest";
import {
  SYNC_PROTOCOL_VERSION,
  SYNC_VERSION_HEADER,
  readSyncVersion,
  syncVersionMismatchMessage,
  syncVersionRefusal,
} from "../src/protocol-version/index.js";

describe("SYNC_PROTOCOL_VERSION", () => {
  it("is 2, the version whose file keys start with common-data/", () => {
    expect(SYNC_PROTOCOL_VERSION).toBe(2);
  });

  it("travels in the Starkeep-Sync-Version header", () => {
    expect(SYNC_VERSION_HEADER).toBe("Starkeep-Sync-Version");
  });
});

describe("readSyncVersion", () => {
  it("reads a whole number", () => {
    expect(readSyncVersion("2")).toBe(2);
    expect(readSyncVersion(3)).toBe(3);
  });

  it("counts a missing value as version 1, so a peer from before sync versions is refused by nobody (F44)", () => {
    expect(readSyncVersion(undefined)).toBe(1);
    expect(readSyncVersion(null)).toBe(1);
    expect(readSyncVersion("")).toBe(1);
  });

  it("counts a malformed value as version 1", () => {
    expect(readSyncVersion("two")).toBe(1);
    expect(readSyncVersion("1.5")).toBe(1);
    expect(readSyncVersion("0")).toBe(1);
    expect(readSyncVersion(-2)).toBe(1);
  });
});

describe("syncVersionMismatchMessage", () => {
  it("names the device as the side to update when the device is older (SYNC-082)", () => {
    expect(syncVersionMismatchMessage(1, 2)).toBe(
      "This device uses sync version 1, and the cloud uses 2. Update this device.",
    );
  });

  it("names the cloud as the side to update when the device is newer (SYNC-082)", () => {
    expect(syncVersionMismatchMessage(3, 2)).toBe(
      "This device uses sync version 3, and the cloud uses 2. Update the cloud.",
    );
  });
});

describe("syncVersionRefusal", () => {
  it("carries the cloud's version and the message naming the side to update", () => {
    expect(syncVersionRefusal(3, 2)).toEqual({
      error: "sync-version",
      syncProtocolVersion: 2,
      message: "This device uses sync version 3, and the cloud uses 2. Update the cloud.",
    });
  });
});
