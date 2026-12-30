/**
 * The copies of shared entries on two computers (STA-463): Sam's and Kim's local
 * data servers, each with a fake cloud of its own for the sign-in and the
 * personal rows. Both clouds share one database of shared entries, which the
 * cloud's own code judges.
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DeclaredSharedTable } from "@starkeep/common-data-api";
import {
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import { createFakeSharedEntries, type FakeSharedEntries } from "@starkeep/testkit/shared-entries";
import { eventually, installApp, testAppManifest, type InstalledApp } from "../helpers.js";

const APP = "league";
const columns = [
  { name: "id", type: "text", primaryKey: true, notNull: true },
  { name: "title", type: "text" },
] as const;
const TABLES: DeclaredSharedTable[] = [
  { name: "todos", changeBy: "everyone", offline: true, columns },
  { name: "results", changeBy: "author", offline: true, columns },
];
const base = testAppManifest();
const MANIFEST = {
  ...base,
  id: APP,
  name: "League",
  targets: ["local", "cloud"],
  protocolMinVersion: "1.7.0",
  infraRequirements: {
    ...(base.infraRequirements as Record<string, unknown>),
    appSpecificSyncable: { tables: [{ name: "drafts", columns }] },
    appSharedData: { tables: TABLES },
  },
};

interface Computer {
  readonly personId: string;
  readonly cloud: FakeCloud;
  readonly server: LocalDataServer;
  readonly app: InstalledApp;
}

let shared: FakeSharedEntries;
let sam: Computer;
let kim: Computer;

async function computerOf(personId: string, pullIntervalMs = 600_000): Promise<Computer> {
  const cloud = await startFakeCloud({ person: { id: personId }, sharedEntries: shared });
  cloud.installApp(MANIFEST);
  const server = await startLocalDataServer({
    config: { apiGatewayUrl: cloud.url, pullIntervalMs, pushDebounceMs: 50 },
  });
  const app = await installApp(server, MANIFEST);
  await eventually(() => {
    expect(cloud.exchangeLog.some((one) => one.appId === APP)).toBe(true);
  });
  return { personId, cloud, server, app };
}

beforeAll(async () => {
  shared = await createFakeSharedEntries();
  await shared.install(APP, TABLES);
  sam = await computerOf("sam");
  kim = await computerOf("kim");
}, 120_000);
afterAll(async () => {
  for (const one of [sam, kim]) {
    await one?.server.stop();
    await one?.cloud.close();
  }
  await shared?.close();
});
beforeEach(() => {
  shared.failures.shared = false;
});

const post = (body?: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const syncNow = (computer: Computer) => computer.app.fetch("/sync/now", post());
const addDraft = (computer: Computer, id: string) =>
  computer.app.fetch("/app-data/db/drafts", post({ row: { id, title: "mine" } }));
const errorOf = async ({ app }: Computer): Promise<string | null> => {
  const { perApp } = (await (await app.fetch("/sync/status")).json()) as {
    perApp: { appId: string; lastError: string | null }[];
  };
  return perApp.find(({ appId }) => appId === APP)!.lastError;
};
/** What stands in the copy, past every route. */
function copyOf({ server }: Computer, table = "todos"): Record<string, unknown>[] {
  const db = new DatabaseSync(join(server.starkeepDir, "data.db"), { readOnly: true });
  try {
    return db.prepare(`SELECT * FROM "league_syncable__starkeep_set_${table}"`).all();
  } finally {
    db.close();
  }
}
const titles = (computer: Computer) => copyOf(computer).map((row) => row["title"]);
const online = (personId: string) => shared.as(APP, { personId, mayDeleteAny: false });

describe("the sync of an app with a copy", () => {
  it("brings the entries that another member added", async () => {
    await online("kim").add("todos", { id: "t1", title: "Milk" });
    await syncNow(sam);
    expect(copyOf(sam)).toMatchObject([{ id: "t1", title: "Milk", created_by: "kim" }]);
  });

  it("sends one request for each sync at rest", async () => {
    await syncNow(sam);
    sam.cloud.clearExchangeLog();
    for (let i = 0; i < 10; i += 1) await syncNow(sam);
    const ours = sam.cloud.exchangeLog.filter((one) => one.appId === APP);
    expect(ours.map((one) => one.inSharedChanges)).toEqual(Array.from({ length: 10 }, () => 0));
  });

  it("keeps the personal rows going while the shared part fails, and says so (ACCESS-998)", async () => {
    shared.failures.shared = true;
    await online("kim").add("todos", { id: "t2", title: "Salt" });
    await addDraft(sam, "d1");
    await syncNow(sam);
    expect(sam.cloud.appRows(APP, "drafts").map((row) => row["id"])).toContain("d1");
    expect(await errorOf(sam)).toContain("shared entries did not sync");
    expect(titles(sam)).not.toContain("Salt");
    shared.failures.shared = false;
    await syncNow(sam);
    expect(titles(sam)).toContain("Salt");
    expect(await errorOf(sam)).toBeNull();
  });

  it("takes the copy away with the app, and keeps the personal rows (ACCESS-995)", async () => {
    await syncNow(kim);
    await addDraft(kim, "d2");
    expect(titles(kim)).toContain("Milk");
    kim.cloud.setAccountApps([]);
    await syncNow(kim);
    expect(copyOf(kim)).toEqual([]);
    const drafts = (await (await kim.app.fetch("/app-data/db/drafts")).json()) as {
      rows: unknown[];
    };
    expect(drafts.rows).toMatchObject([{ id: "d2" }]);
    kim.cloud.setAccountApps("all");
    await syncNow(kim);
    expect(titles(kim)).toContain("Milk");
  });
});
