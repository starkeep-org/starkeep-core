/**
 * App shared data lives in the cloud. On a computer, the app client says so,
 * and the app's personal rows work as before.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addSharedEntry,
  createGroup,
  deleteGroup,
  keepSharedFile,
  listEntriesOfAllGroups,
  listGroups,
  listPeople,
  listSharedEntries,
  newGroupId,
  removeGroupMember,
  removeSharedFile,
  setGroupMember,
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
    protocolMinVersion: "1.9.0",
    infraRequirements: {
      ...(base.infraRequirements as Record<string, unknown>),
      appSpecificSyncable: { tables: [{ name: "drafts", columns }] },
      appSharedData: {
        tables: [
          { name: "todos", changeBy: "everyone", columns },
          { name: "tasks", changeBy: "everyone", columns, in: "groups" },
        ],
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

describe("groups on a computer", () => {
  it("need the cloud, while personal rows work (APP-DATA-953)", async () => {
    const caller = callerOf();
    const required = { ok: false, cloudRequired: true };
    const group = newGroupId();
    const inGroup = { ...caller, group };
    expect(await createGroup(app.appId, group, caller)).toEqual(required);
    expect(await listGroups(app.appId, caller)).toEqual(required);
    expect(await setGroupMember(app.appId, group, "person-1", "read", caller)).toEqual(required);
    expect(await removeGroupMember(app.appId, group, "person-1", caller)).toEqual(required);
    expect(await deleteGroup(app.appId, group, caller)).toEqual(required);
    expect(await listSharedEntries(app.appId, "tasks", inGroup)).toEqual(required);
    expect(await addSharedEntry(app.appId, "tasks", { id: "t1" }, inGroup)).toEqual(required);
    expect(await listEntriesOfAllGroups(app.appId, "tasks", caller)).toEqual(required);

    const added = await app.fetch("/app-data/db/drafts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ row: { id: "d2" } }),
    });
    expect(added.status).toBe(200);
    // The table with groups never lands among the personal ones.
    expect((await app.fetch("/app-data/db/tasks")).status).toBe(400);
    await app.fetch("/app-data/db/drafts", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ where: { id: "d2" } }),
    });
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
