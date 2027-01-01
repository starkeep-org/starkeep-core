/**
 * The offline data client's manifest check (STA-95, APP-DEV-138): only a
 * manifest that sets `infraRequirements.offline.replica` opens a copy.
 */
import { describe, expect, it } from "vitest";
import { offlineApp, offlineManifest, withTablesOf } from "../src/browser/manifest.js";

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
    ).toThrow("dice's manifest declares no appSpecificSyncable tables");
  });

  it("answers the marked shared tables, also for an app without tables of its own", () => {
    const appSharedData = {
      tables: [
        { name: "games", changeBy: "everyone", offline: true, columns: [] },
        { name: "messages", changeBy: "everyone", columns: [] },
      ],
    } as never;
    const manifest = {
      id: "league",
      infraRequirements: { appSharedData, offline: { replica: true } },
    };
    const shared = [expect.objectContaining({ name: "games" })];
    expect(offlineApp(manifest)).toEqual({ appId: "league", declaration: { tables: [], shared } });
    expect(offlineApp(offlineManifest(manifest)).declaration.shared).toEqual(shared);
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

describe("withTablesOf", () => {
  const id = { name: "id", type: "text", primaryKey: true, notNull: true } as const;
  const title = { name: "title", type: "text" } as const;
  const due = { name: "due", type: "text" } as const;
  const older = { tables: [{ name: "tasks", columns: [id, title] }] };
  const lists = { name: "lists", columns: [id, title] };
  const byDue = { columns: ["due"] };
  const newer = {
    tables: [{ name: "tasks", columns: [id, title, due], indexes: [byDue] }, lists],
    files: true,
  };

  it("adds the shared tables and fields of a newer version", () => {
    const games = { name: "games", changeBy: "everyone", offline: true, columns: [id] } as const;
    const held = { tables: [], shared: [games] } as never;
    const other = {
      tables: [],
      shared: [
        { ...games, columns: [id, title] },
        { ...lists, changeBy: "author", offline: true },
      ],
    } as never;
    expect(withTablesOf(older, other)).toEqual({
      ...older,
      ...(other as object),
      tables: older.tables,
      files: false,
    });
    expect(withTablesOf(held, other)).toMatchObject(other);
    expect(withTablesOf(other, held)).toBe(other);
  });

  it("adds the fields, indexes, tables and files of a newer version", () => {
    expect(withTablesOf(older, newer)).toEqual(newer);
  });

  it("answers the same declaration when the other version adds nothing", () => {
    expect(withTablesOf(newer, older)).toBe(newer);
    expect(withTablesOf(newer, structuredClone(newer))).toBe(newer);
  });

  it("keeps the fields of both versions, and its own type of a field that both declare", () => {
    const number = { name: "title", type: "integer" } as const;
    const color = { name: "color", type: "text" } as const;
    const mine = { tables: [{ name: "tasks", columns: [id, title, color] }] };
    const theirs = { tables: [{ name: "tasks", columns: [id, number, due] }] };
    expect(withTablesOf(mine, theirs).tables[0]!.columns).toEqual([id, title, color, due]);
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
