/**
 * The offline data client's manifest check (STA-95, APP-DEV-138): only a
 * manifest that sets `infraRequirements.offline.replica` opens a copy.
 */
import { describe, expect, it } from "vitest";
import { offlineApp, offlineManifest } from "../src/browser/manifest.js";

const tables = { tables: [{ name: "scores", columns: [] }] } as never;
const refusal = "dice's manifest does not set infraRequirements.offline.replica.";

describe("offlineApp", () => {
  it("refuses a manifest without infraRequirements", () => {
    expect(() => offlineApp({ id: "dice" })).toThrow(refusal);
  });

  it("refuses a manifest without the offline field", () => {
    expect(() =>
      offlineApp({ id: "dice", infraRequirements: { appSpecificSyncable: tables } }),
    ).toThrow(refusal);
  });

  it("refuses a manifest whose replica is false", () => {
    expect(() =>
      offlineApp({
        id: "dice",
        infraRequirements: { appSpecificSyncable: tables, offline: { replica: false } },
      }),
    ).toThrow(refusal);
  });

  it("refuses a manifest with the flag and no tables", () => {
    expect(() =>
      offlineApp({ id: "dice", infraRequirements: { offline: { replica: true } } }),
    ).toThrow("dice's manifest declares no appSpecificSyncable tables.");
  });

  it("answers the app's id and tables for a manifest with the flag", () => {
    expect(
      offlineApp({
        id: "dice",
        infraRequirements: { appSpecificSyncable: tables, offline: { replica: true } },
      }),
    ).toEqual({ appId: "dice", declaration: tables });
  });
});

describe("offlineManifest", () => {
  it("keeps the id, name, tables and flag, and nothing else", () => {
    const manifest = {
      id: "dice",
      name: "Dice",
      version: "1.0.0",
      infraRequirements: {
        appSpecificSyncable: tables,
        offline: { replica: true },
        fileAccess: [],
      },
    };
    expect(offlineManifest(manifest)).toEqual({
      id: "dice",
      name: "Dice",
      infraRequirements: { appSpecificSyncable: tables, offline: { replica: true } },
    });
  });
});
