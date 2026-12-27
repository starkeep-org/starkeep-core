/**
 * App shared data lives in the cloud. On a computer, the app client says so,
 * and the app's personal rows work as before.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addSharedEntry,
  keepSharedFile,
  listPeople,
  listSharedEntries,
  removeSharedFile,
  sharedFileLinks,
  startSharedFile,
} from "@starkeep/app-client";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import { installApp, testAppManifest, type InstalledApp } from "../helpers.js";

const columns = [{ name: "id", type: "text", primaryKey: true, notNull: true }];

let server: LocalDataServer;
let app: InstalledApp;

beforeAll(async () => {
  server = await startLocalDataServer();
  const base = testAppManifest();
  app = await installApp(server, {
    ...base,
    targets: ["local", "cloud"],
    protocolMinVersion: "1.6.0",
    infraRequirements: {
      ...(base.infraRequirements as Record<string, unknown>),
      appSpecificSyncable: { tables: [{ name: "drafts", columns }] },
      appSharedData: {
        tables: [{ name: "todos", changeBy: "everyone", columns }],
        files: "everyone",
      },
    },
  });
}, 60_000);

afterAll(async () => {
  await server.stop();
});

const callerOf = () => ({
  userToken: null,
  creds: { appId: app.appId, hmacSecret: app.hmacSecret, dataServerUrl: app.dataServerUrl },
});

describe("shared files on a computer", () => {
  it("need the cloud (APP-DATA-774)", async () => {
    const required = { ok: false, cloudRequired: true };
    const id = "5b7a4d1e-0000-4000-8000-000000000001";
    const file = { mimeType: "image/png", sizeBytes: 7, contentHash: "ab".repeat(32) };
    expect(await startSharedFile(app.appId, file, callerOf())).toEqual(required);
    expect(await keepSharedFile(app.appId, id, callerOf())).toEqual(required);
    expect(await sharedFileLinks(app.appId, [{ id, name: "x" }], callerOf())).toEqual(required);
    expect(await removeSharedFile(app.appId, id, callerOf())).toEqual(required);
  });
});

describe("shared entries on a computer", () => {
  it("need the cloud, while personal rows work (APP-DATA-637)", async () => {
    const caller = callerOf();
    const required = { ok: false, cloudRequired: true };
    expect(await listSharedEntries(app.appId, "todos", caller)).toEqual(required);
    expect(await addSharedEntry(app.appId, "todos", { id: "t1" }, caller)).toEqual(required);
    expect(await listPeople(app.appId, caller)).toEqual(required);

    const added = await app.fetch("/app-data/db/drafts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ row: { id: "d1" } }),
    });
    expect(added.status).toBe(200);
    const read = await app.fetch("/app-data/db/drafts");
    expect(await read.json()).toMatchObject({ rows: [{ id: "d1" }] });

    // The shared table never lands among the personal ones.
    const shared = await app.fetch("/app-data/db/todos");
    expect(shared.status).toBe(400);
  });
});
