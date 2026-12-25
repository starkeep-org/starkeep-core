/**
 * App shared data lives in the cloud. On a computer, the app client says so,
 * and the app's personal rows work as before.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addSharedEntry, listPeople, listSharedEntries } from "@starkeep/app-client";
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
    protocolMinVersion: "1.4.0",
    infraRequirements: {
      ...(base.infraRequirements as Record<string, unknown>),
      appSpecificSyncable: { tables: [{ name: "drafts", columns }] },
      appSharedData: { tables: [{ name: "todos", changeBy: "everyone", columns }] },
    },
  });
}, 60_000);

afterAll(async () => {
  await server.stop();
});

describe("shared entries on a computer", () => {
  it("need the cloud, while personal rows work (APP-DATA-637)", async () => {
    const caller = {
      userToken: null,
      creds: { appId: app.appId, hmacSecret: app.hmacSecret, dataServerUrl: app.dataServerUrl },
    };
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
