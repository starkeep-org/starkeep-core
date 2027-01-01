/**
 * The copies of shared entries on two computers (STA-463): Sam's and Kim's local
 * data servers, each with a fake cloud of its own for the sign-in and the
 * personal rows. Both clouds share one database of shared entries, which the
 * cloud's own code judges.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listPeople,
  listRefusedChanges,
  listSharedEntries,
  removeRefusedChange,
  signedFetch,
  signedInPerson,
} from "@starkeep/app-client";
import type { DeclaredSharedTable } from "@starkeep/common-data-api";
import {
  EVERYONE_SET_ID,
  serializeHLC,
  type SharedExchangeRequest,
} from "@starkeep/protocol-primitives";
import {
  FAKE_CLOUD_ACCOUNT,
  adminPasswordSignIn,
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import { createFakeSharedEntries, type FakeSharedEntries } from "@starkeep/testkit/shared-entries";
import { eventually, installApp, openSse, testAppManifest, type InstalledApp } from "../helpers.js";

const APP = "league";
const columns = [
  { name: "id", type: "text", primaryKey: true, notNull: true },
  { name: "title", type: "text" },
] as const;
const TABLES: DeclaredSharedTable[] = [
  { name: "todos", changeBy: "everyone", offline: true, columns },
  { name: "results", changeBy: "author", offline: true, columns },
  { name: "polls", changeBy: "everyone", columns },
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
  server: LocalDataServer;
  app: InstalledApp;
}

let shared: FakeSharedEntries;
let sam: Computer;
let kim: Computer;

async function computerOf(personId: string, pullIntervalMs = 600_000): Promise<Computer> {
  const cloud = await startFakeCloud({ person: { id: personId }, sharedEntries: shared });
  cloud.installApp(MANIFEST);
  // The computer renews such a token at each request, so a lost right counts at once.
  cloud.pool.idTokenSeconds = 60;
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
beforeEach(async () => {
  shared.failures.shared = false;
  for (const { cloud } of [sam, kim]) await cloud.setReachable(true);
});

const post = (body?: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const hlcNow = () => serializeHLC({ wallTime: Date.now(), counter: 0, nodeId: "changed" });
/** By the address that the server has now, which a restart changes. */
const ask = ({ server, app }: Computer, path: string, init?: Parameters<typeof signedFetch>[2]) =>
  signedFetch({ appId: APP, hmacSecret: app.hmacSecret, dataServerUrl: server.url }, path, init);
const syncNow = (computer: Computer) => ask(computer, "/sync/now", post());
const addDraft = (computer: Computer, id: string) =>
  ask(computer, "/app-data/db/drafts", post({ row: { id, title: "mine" } }));
const errorOf = async (computer: Computer): Promise<string | null> => {
  const { perApp } = (await (await ask(computer, "/sync/status")).json()) as {
    perApp: { appId: string; lastError: string | null }[];
  };
  return perApp.find(({ appId }) => appId === APP)!.lastError;
};
/** What stands in a table of the computer, past every route. */
function rowsOf({ server }: Computer, table: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(server.starkeepDir, "data.db"), { readOnly: true });
  try {
    return db.prepare(`SELECT * FROM "${table}"`).all();
  } finally {
    db.close();
  }
}
const copyOf = (computer: Computer, table = "todos") =>
  rowsOf(computer, `league_syncable__starkeep_set_${table}`);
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

  it("brings shared entries both ways while the cloud refuses a personal row at every try", async () => {
    sam.cloud.failures.refusedRows.add("refused");
    await addDraft(sam, "refused");
    await syncNow(sam);
    const before = sam.cloud.failures.refusedPushes;
    expect(before).toBeGreaterThan(0);

    await online("kim").add("todos", { id: "t3", title: "Rice" });
    await addSharedEntry(APP, "todos", { id: "t4", title: "Eggs" }, callerOf(sam));
    await syncNow(sam);
    await syncNow(sam);
    expect(titles(sam)).toContain("Rice");
    expect((await online("kim").list("todos")).map((row) => row["title"])).toContain("Eggs");
    expect(sam.cloud.failures.refusedPushes).toBeGreaterThan(before);
    expect(await errorOf(sam)).toContain("403");

    sam.cloud.failures.refusedRows.clear();
    await syncNow(sam);
    expect(sam.cloud.appRows(APP, "drafts").map((row) => row["id"])).toContain("refused");
  });

  it("brings shared entries both ways beside 1,000 long personal rows on a new computer (SYNC-1016)", async () => {
    // Together the rows take 8 MB, and one answer of the cloud holds 3 MB.
    const cloud = await startFakeCloud({ person: { id: "sam" }, sharedEntries: shared });
    cloud.installApp(MANIFEST);
    cloud.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
         INSERT INTO "league_syncable_drafts" (id, title, updated_at, node_id)
         SELECT 'long' || i, printf('%.*c', 8000, 'x'), printf('%012x:0000:older', i), 'older' FROM n`,
      )
      .run();
    await online("kim").add("todos", { id: "long1", title: "Pears" });
    const server = await startLocalDataServer({
      config: { apiGatewayUrl: cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50 },
    });
    const app = await installApp(server, MANIFEST);
    const fresh = { personId: "sam", cloud, server, app };
    try {
      await syncNow(fresh);
      expect(await errorOf(fresh)).toBeNull();
      expect(rowsOf(fresh, "league_syncable_drafts")).toHaveLength(1000);
      expect(titles(fresh)).toContain("Pears");
      await addSharedEntry(APP, "todos", { id: "long2", title: "Quince" }, callerOf(fresh));
      await syncNow(fresh);
      const everywhere = (await online("kim").list("todos")).map((row) => row["title"]);
      expect(everywhere).toContain("Quince");
      expect(await errorOf(fresh)).toBeNull();
    } finally {
      await server.stop();
      await cloud.close();
    }
  });

  it("brings shared entries both ways while the app's own files still load (SYNC-1019)", async () => {
    const wide = structuredClone(MANIFEST);
    (wide.infraRequirements.appSpecificSyncable as { files?: boolean }).files = true;
    const cloud = await startFakeCloud({ person: { id: "sam" }, sharedEntries: shared });
    cloud.installApp(wide);
    const server = await startLocalDataServer({
      config: { apiGatewayUrl: cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50 },
    });
    try {
      const app = await installApp(server, wide);
      const fresh = { personId: "sam", cloud, server, app };
      // The install starts a sync of its own, which must end before the files exist.
      await eventually(() => expect(cloud.exchangeLog.some((o) => o.appId === APP)).toBe(true));
      await syncNow(fresh);
      // One round of a sync loads about 25 MB of files, so these take several.
      for (let i = 0; i < 40; i += 1) {
        await cloud.setAppFile(APP, `f${i}`, Buffer.alloc(3_000_000, i + 1), "image/png");
      }
      cloud.latency.exchangeDelayMs = 1000;
      cloud.clearExchangeLog();
      const requests = (appId: string) => cloud.exchangeLog.filter((one) => one.appId === appId);
      const answered = (appId: string) =>
        eventually(() => expect(requests(appId)).toHaveLength(1), { intervalMs: 10 });
      const sync = syncNow(fresh);
      // The app's channel follows Drive's, so its first request is then under way.
      await answered("starkeep-drive");
      await new Promise((resolve) => setTimeout(resolve, 200));
      await addSharedEntry(APP, "todos", { id: "file2", title: "From Sam" }, callerOf(fresh));
      await answered(APP);
      await online("kim").add("todos", { id: "file1", title: "From Kim" });
      await sync;
      // The second request takes both along, and a further one loads the last files.
      expect(requests(APP).map((one) => one.inSharedChanges)).toEqual([0, 1, 0]);
      expect(titles(fresh)).toContain("From Kim");
      const everywhere = await online("kim").list("todos");
      expect(everywhere.map((row) => row["title"])).toContain("From Sam");
    } finally {
      await server.stop();
      await cloud.close();
    }
  }, 60_000);

  it("sends a change that comes during a sync without another trigger, also after a restart", async () => {
    const everywhere = async () => (await online("kim").list("todos")).map((row) => row["title"]);
    sam.cloud.latency.exchangeDelayMs = 300;
    try {
      const sync = syncNow(sam);
      await addSharedEntry(APP, "todos", { id: "own1", title: "During a sync" }, callerOf(sam));
      await sync;
      await eventually(async () => expect(await everywhere()).toContain("During a sync"));
      // The server stops while the request without the second change is under way.
      sam.cloud.clearExchangeLog();
      await addSharedEntry(APP, "todos", { id: "own2", title: "First" }, callerOf(sam));
      await new Promise((resolve) => setTimeout(resolve, 200));
      await addSharedEntry(APP, "todos", { id: "own3", title: "Stopped early" }, callerOf(sam));
      await sam.server.stopKeepData();
      expect(await everywhere()).not.toContain("Stopped early");
      sam.server = await startLocalDataServer({
        starkeepDir: sam.server.starkeepDir,
        signIn: false,
        env: { STARKEEP_COGNITO_ENDPOINT: sam.cloud.cognitoEndpoint },
      });
      await eventually(async () => expect(await everywhere()).toContain("Stopped early"));
    } finally {
      sam.cloud.latency.exchangeDelayMs = 0;
    }
  }, 60_000);

  it("counts the shared entries in the answer to a sync of the rows alone", async () => {
    const syncRows = async () => {
      const answer = await ask(sam, "/sync/now?rows_only=1", post());
      const { perApp } = (await answer.json()) as {
        perApp: { appId: string; rowsComplete: boolean }[];
      };
      return Object.fromEntries(perApp.map((one) => [one.appId, one.rowsComplete]));
    };
    const inStep = { "starkeep-drive": true, [APP]: true };
    const waits = { "starkeep-drive": true, [APP]: false };
    const everywhere = async () => (await online("kim").list("todos")).map((row) => row["title"]);

    await online("kim").add("todos", { id: "rows1", title: "Plums" });
    expect(await syncRows()).toEqual(inStep);
    expect(titles(sam)).toContain("Plums");

    shared.failures.shared = true;
    expect(await syncRows()).toEqual(waits);
    shared.failures.shared = false;

    // The cloud answers for the change of this computer that it goes on waiting.
    const { exchange } = shared;
    shared.exchange = async (appId, writer, request, roomBytes) => {
      const { sets } = request as SharedExchangeRequest;
      const none = { sets: sets.map((set) => ({ ...set, changes: [] })) };
      const answer = await exchange(appId, writer, none, roomBytes);
      if ("error" in answer) return answer;
      const later = sets.flatMap(({ changes }) =>
        changes.map(({ table, key }) => ({ table, key, result: "later" as const })),
      );
      return { ...answer, sets: answer.sets.map((set) => ({ ...set, answers: later })) };
    };
    try {
      await addSharedEntry(APP, "todos", { id: "rows2", title: "Figs" }, callerOf(sam));
      expect(await syncRows()).toEqual(waits);
      expect(await everywhere()).not.toContain("Figs");
      // The cloud names the person's set and nothing in it, as while it removes the app.
      shared.exchange = async () => ({
        member: [{ id: EVERYONE_SET_ID, kind: "everyone" }],
        sets: [],
      });
      expect(await syncRows()).toEqual(waits);
      expect(await everywhere()).not.toContain("Figs");
    } finally {
      shared.exchange = exchange;
    }
    expect(await syncRows()).toEqual(inStep);
    expect(await everywhere()).toContain("Figs");
  });

  it("takes the copy away with the app, and keeps the personal rows (ACCESS-995)", async () => {
    await syncNow(kim);
    await addDraft(kim, "d2");
    expect(titles(kim)).toContain("Milk");
    kim.cloud.setAccountApps([]);
    await syncNow(kim);
    expect(copyOf(kim)).toEqual([]);
    const drafts = (await (await ask(kim, "/app-data/db/drafts")).json()) as {
      rows: unknown[];
    };
    expect(drafts.rows).toMatchObject([{ id: "d2" }]);
    kim.cloud.setAccountApps("all");
    await syncNow(kim);
    expect(titles(kim)).toContain("Milk");
  });
});

/** What the app's server on this computer sends for its person. */
const callerOf = ({ server, app }: Computer) => ({
  userToken: null,
  creds: { appId: APP, hmacSecret: app.hmacSecret, dataServerUrl: server.url },
});
async function shows(computer: Computer, table = "todos"): Promise<unknown[]> {
  const page = await listSharedEntries(APP, table, callerOf(computer), { order: [{ col: "id" }] });
  if (!page.ok) throw new Error(JSON.stringify(page));
  return page.value.entries.map((entry) => entry["title"]);
}
const notAuthor = { ok: false, reason: "not-author", status: 403 };

describe("an app on a computer without a connection", () => {
  beforeEach(async () => {
    await online("kim").add("todos", { id: "a", title: "Apples" });
    await online("kim").add("todos", { id: "b", title: "Butter" });
    await online("kim").add("results", { id: "a", title: "42 points" });
    await syncNow(sam);
    await sam.cloud.setReachable(false);
  });

  it("reads and changes entries, also after a restart, and sends them later (APP-DATA-980, ACCESS-995)", async () => {
    const caller = callerOf(sam);
    expect(await signedInPerson(APP, caller)).toEqual({ ok: true, value: "sam" });
    const events = openSse(`${sam.server.url}/events`);
    await eventually(() => expect(events.comments).toContain("connected"));
    expect(await addSharedEntry(APP, "todos", { id: "c", title: "Cheese" }, caller)).toMatchObject({
      value: { added: true },
    });
    await changeSharedEntry(APP, "todos", { id: "a" }, { title: "Apricots" }, caller);
    await deleteSharedEntry(APP, "todos", { id: "b" }, caller);
    await eventually(() => expect(events.dataEvents.length).toBeGreaterThan(0));
    await events.close();
    const expected = ["Apricots", "Cheese"];
    const ours = (titles: unknown[]) => titles.filter((one) => /^(A|B|C)/.test(String(one)));
    expect(ours(await shows(sam))).toEqual(expected);

    await sam.server.stopKeepData();
    sam.server = await startLocalDataServer({
      starkeepDir: sam.server.starkeepDir,
      signIn: false,
      env: { STARKEEP_COGNITO_ENDPOINT: sam.cloud.cognitoEndpoint },
    });
    expect(ours(await shows(sam))).toEqual(expected);
    expect(await signedInPerson(APP, callerOf(sam))).toEqual({ ok: true, value: "sam" });

    await sam.cloud.setReachable(true);
    await syncNow(sam);
    await syncNow(kim);
    expect(ours(await shows(kim))).toEqual(expected);
  }, 60_000);

  it("keeps its copy and what waits through an uninstall (APP-LIFE-1004)", async () => {
    await online("kim").add("todos", { id: "u", title: "Umbrella" });
    await sam.cloud.setReachable(true);
    await syncNow(sam);
    await sam.cloud.setReachable(false);
    const before = callerOf(sam);
    await changeSharedEntry(APP, "todos", { id: "u" }, { title: "Umbrellas" }, before);
    await addSharedEntry(APP, "todos", { id: "v", title: "Vinegar" }, before);
    const held = copyOf(sam);

    const gone = await fetch(`${sam.server.url}/admin/apps/${APP}`, { method: "DELETE" });
    expect(gone.status).toBe(200);
    expect(copyOf(sam)).toEqual(held);
    expect((await ask(sam, "/app-data/sets")).status).toBe(401);

    sam.app = await installApp(sam.server, MANIFEST);
    const ours = (titles: unknown[]) => titles.filter((one) => /^(U|V)/.test(String(one)));
    expect(ours(await shows(sam))).toEqual(["Umbrellas", "Vinegar"]);
    await sam.cloud.setReachable(true);
    await syncNow(sam);
    await syncNow(kim);
    expect(ours(await shows(kim))).toEqual(["Umbrellas", "Vinegar"]);
    expect(copyOf(sam).filter((row) => row["_starkeep_waiting"] !== null)).toEqual([]);
  }, 60_000);

  it("shows the newest entry after a reinstall during a sync, whose late answer changes nothing (APP-LIFE-1015)", async () => {
    await sam.cloud.setReachable(true);
    await online("kim").add("todos", { id: "r", title: "Radish" });
    await syncNow(sam);
    await online("kim").change("todos", { id: "r" }, { title: "Rice" });
    // The cloud has read "Rice", and its answer stays on the way until after the reinstall.
    const { exchange } = shared;
    let answered = () => {};
    let release = () => {};
    const read = new Promise<void>((resolve) => (answered = resolve));
    const held = new Promise<void>((resolve) => (release = resolve));
    shared.exchange = async (...args) => {
      shared.exchange = exchange;
      const answer = await exchange(...args);
      answered();
      await held;
      return answer;
    };
    const late = syncNow(sam);
    await read;
    await online("kim").change("todos", { id: "r" }, { title: "Rye" });
    await fetch(`${sam.server.url}/admin/apps/${APP}`, { method: "DELETE" });
    sam.app = await installApp(sam.server, MANIFEST);
    await syncNow(sam);
    expect(titles(sam)).toContain("Rye");
    release();
    await late;
    expect(titles(sam)).toContain("Rye");
    await syncNow(sam);
    expect(titles(sam)).toContain("Rye");
  }, 60_000);

  it("loses its copy and what waits by Delete data, and the cloud loses nothing (APP-LIFE-1012)", async () => {
    await online("kim").add("todos", { id: "w", title: "Walnuts" });
    await sam.cloud.setReachable(true);
    await syncNow(sam);
    await sam.cloud.setReachable(false);
    await changeSharedEntry(APP, "todos", { id: "w" }, { title: "Wine" }, callerOf(sam));
    const admin = (path: string, init?: RequestInit) =>
      fetch(`${sam.server.url}/admin${path}`, init);
    await admin(`/apps/${APP}`, { method: "DELETE" });

    const todos = copyOf(sam).filter((row) => row["deleted_at"] === null).length;
    const preview = (await (await admin(`/apps/${APP}/data-preview`)).json()) as {
      tables: { name: string; rowCount: number }[];
    };
    expect(preview).toMatchObject({ retained: true, waitingChanges: 1, cloudCopy: "behind" });
    expect(preview.tables).toContainEqual({ name: "todos", rowCount: todos });

    const deleted = await admin(`/apps/${APP}/delete-data`, post({ confirm: APP }));
    expect(deleted.status).toBe(200);
    expect(() => copyOf(sam)).toThrow("no such table");
    expect((await admin(`/apps/${APP}/data-preview`)).status).toBe(404);

    sam.app = await installApp(sam.server, MANIFEST);
    expect(copyOf(sam)).toEqual([]);
    await sam.cloud.setReachable(true);
    await syncNow(sam);
    expect(await shows(sam)).toContain("Walnuts");
    expect(await shows(sam)).not.toContain("Wine");
  }, 60_000);

  it("cannot change another member's result, and nothing waits (APP-DATA-982)", async () => {
    const caller = callerOf(sam);
    const change = changeSharedEntry(APP, "results", { id: "a" }, { title: "7 points" }, caller);
    expect(await change).toMatchObject(notAuthor);
    expect(await deleteSharedEntry(APP, "results", { id: "a" }, caller)).toMatchObject(notAuthor);
    expect(await shows(sam, "results")).toEqual(["42 points"]);
    expect(copyOf(sam, "results")).toMatchObject([{ _starkeep_waiting: null }]);
  });

  it("keeps each entry below 16 KiB (APP-DATA-992)", async () => {
    const caller = callerOf(sam);
    const change = changeSharedEntry(
      APP,
      "todos",
      { id: "a" },
      { title: "x".repeat(16 * 1024) },
      caller,
    );
    expect(await change).toMatchObject({ ok: false, reason: "too-large", status: 400 });
    expect(copyOf(sam).find((row) => row["id"] === "a")).toMatchObject({ _starkeep_waiting: null });
  });
});

describe("an app on a computer", () => {
  it("lists what the cloud refused, for its own person alone (APP-DATA-984)", async () => {
    await online("kim").add("results", { id: "r", title: "9 points" });
    await syncNow(sam);
    // A changed program stores a value past the check.
    const db = new DatabaseSync(join(sam.server.starkeepDir, "data.db"), { timeout: 5_000 });
    db.prepare(
      `UPDATE "league_syncable__starkeep_set_results" SET title = '1 point', _starkeep_waiting = ?
       WHERE id = 'r'`,
    ).run(JSON.stringify({ added: false, fields: { title: hlcNow() } }));
    db.close();
    await syncNow(sam);
    expect(await shows(sam, "results")).toContain("9 points");
    const refused = await listRefusedChanges(APP, callerOf(sam));
    expect(refused).toMatchObject({
      ok: true,
      value: [
        { table: "results", key: { id: "r" }, changes: { title: "1 point" }, code: "not-author" },
      ],
    });
    expect(await listRefusedChanges(APP, callerOf(kim))).toEqual({ ok: true, value: [] });

    // Another person on this computer, another set and another app remove nothing.
    const { id } = (refused as { value: { id: string }[] }).value[0]!;
    const store = new DatabaseSync(join(sam.server.starkeepDir, "data.db"), { timeout: 5_000 });
    const own = (personId: string) =>
      store.prepare("UPDATE platform_app_shared_copies SET person_id = ?").run(personId);
    own("somebody");
    await removeRefusedChange(APP, id, callerOf(sam));
    own("sam");
    store.close();
    const away = `/app-data/sets/set-2/refused/${id}`;
    expect((await ask(sam, away, { method: "DELETE" })).status).toBe(404);
    expect(await listRefusedChanges(APP, callerOf(sam))).toEqual(refused);

    // The second removal finds nothing, and the sync brings nothing back.
    for (let i = 0; i < 2; i += 1) {
      const removed = await removeRefusedChange(APP, id, callerOf(sam));
      expect(removed).toEqual({ ok: true, value: null });
      await syncNow(sam);
      expect(await listRefusedChanges(APP, callerOf(sam))).toEqual({ ok: true, value: [] });
    }
  });

  it("keeps personal rows and shared entries apart (APP-DATA-990, APP-DATA-637)", async () => {
    const caller = callerOf(sam);
    await addDraft(kim, "secret");
    const at = (path: string) => signedFetch(caller.creds, path);
    expect((await at("/app-data/db/todos")).status).toBe(400);
    expect(await listSharedEntries(APP, "drafts", caller)).toMatchObject({
      ok: false,
      status: 400,
    });
    const joined = encodeURIComponent(JSON.stringify([{ table: "todos", on: { id: "id" } }]));
    expect((await at(`/app-data/db/drafts?join=${joined}`)).status).toBe(400);
    const joinedBack = encodeURIComponent(JSON.stringify([{ table: "drafts", on: { id: "id" } }]));
    const set = "/app-data/sets/set-everyone";
    expect((await at(`${set}/db/todos?join=${joinedBack}`)).status).toBe(400);
    await syncNow(kim);
    await syncNow(sam);
    expect(JSON.stringify(await (await at("/app-data/db/drafts")).json())).not.toContain("secret");
    // A table without the mark needs the cloud, and so do the names of an older cloud.
    const required = { ok: false, cloudRequired: true };
    expect(await listSharedEntries(APP, "polls", caller)).toEqual(required);
    expect(await addSharedEntry(APP, "polls", { id: "1" }, caller)).toEqual(required);
    expect(await listPeople(APP, caller)).toEqual(required);

    const other = await installApp(sam.server, { ...MANIFEST, id: "other", name: "Other" });
    const theirs = await listSharedEntries("other", "todos", {
      userToken: null,
      creds: { appId: "other", hmacSecret: other.hmacSecret, dataServerUrl: sam.server.url },
    });
    expect(JSON.stringify(theirs)).not.toContain("Apricots");
    for (const path of [
      set,
      `${set}/files`,
      `${set}/db/`,
      `${set}/db/todos/x`,
      "/app-data/sets/set-2/db/todos",
    ]) {
      expect((await at(path)).status, path).toBe(404);
    }
    const unsigned = await fetch(`${sam.server.url}${set}/db/todos`);
    expect(unsigned.status).toBe(401);
  });

  it("counts no shared entry in the sync check (SYNC-1008)", async () => {
    await sam.cloud.setReachable(false);
    await addSharedEntry(APP, "todos", { id: "z", title: "Zest" }, callerOf(sam));
    await sam.cloud.setReachable(true);
    const res = await signedFetch(callerOf(sam).creds, "/sync/verify", post());
    const { channels } = (await res.json()) as {
      channels: { appId: string; result: Record<string, unknown> }[];
    };
    const { result } = channels.find(({ appId }) => appId === APP)!;
    expect(result).toMatchObject({ missingLocally: 0, missingAtPeer: 0 });
    const drafts = await signedFetch(callerOf(sam).creds, "/app-data/db/drafts");
    const { rows } = (await drafts.json()) as { rows: unknown[] };
    expect(result).toMatchObject({ localRows: rows.length, peerRows: rows.length });
  });

  it("says why it has no entries yet (APP-DATA-985)", async () => {
    const quiet = await startFakeCloud({ person: { id: "leo" }, sharedEntries: shared });
    quiet.installApp(MANIFEST);
    const config = { apiGatewayUrl: quiet.url, pullIntervalMs: 600_000, pushDebounceMs: 50 };
    try {
      for (const [signIn, reason, status] of [
        [false, "sign-in", 401],
        [undefined, "not-loaded", 503],
      ] as const) {
        const server = await startLocalDataServer({
          config,
          ...(signIn === undefined ? {} : { signIn }),
        });
        try {
          // The cloud goes before the app comes, so the app's sync never reaches it.
          await quiet.setReachable(false);
          const app = await installApp(server, MANIFEST);
          const leo: Computer = { personId: "leo", cloud: quiet, server, app };
          const answer = { ok: false, cloudRequired: false, reason, status };
          const caller = callerOf(leo);
          expect(await listSharedEntries(APP, "todos", caller)).toMatchObject(answer);
          const added = await addSharedEntry(APP, "todos", { id: "1", title: "x" }, caller);
          expect(added).toMatchObject(answer);
          expect(copyOf(leo)).toEqual([]);
          expect((await addDraft(leo, "d")).status).toBe(200);
        } finally {
          await server.stop();
          await quiet.setReachable(true);
        }
      }
    } finally {
      await quiet.close();
    }
  }, 60_000);

  it("shows the names of the people without a connection (APP-DATA-991)", async () => {
    const caller = callerOf(sam);
    const people = [
      { id: "kim", name: "Kim", mayUseApp: true },
      { id: "sam", name: "Sam", mayUseApp: true },
      { id: "old", name: "Olga", mayUseApp: false },
      { id: "anon", name: null, mayUseApp: true },
    ];
    await online("old").add("todos", { id: "n1", title: "Nuts" });
    await online("anon").add("todos", { id: "n2", title: "Nectar" });
    shared.names.people = people;
    await syncNow(sam);
    await sam.cloud.setReachable(false);
    const users = [
      { id: "kim", name: "Kim" },
      { id: "sam", name: "Sam" },
    ];
    expect(await listPeople(APP, caller)).toEqual({ ok: true, value: users });
    expect(await listPeople(APP, caller, { ids: ["old", "kim", "anon", "nobody"] })).toEqual({
      ok: true,
      value: [
        { id: "old", name: "Olga" },
        { id: "kim", name: "Kim" },
        { id: "anon", name: null },
        { id: "nobody", name: null },
      ],
    });
    const wrong = await ask(sam, "/app-data/sets/set-everyone/people?ids=a%2Fb");
    expect(wrong.status).toBe(400);

    // The list is young, so only an entry of somebody new makes the computer ask.
    await sam.cloud.setReachable(true);
    people[0]!.name = "Kimberly";
    await syncNow(sam);
    expect(await listPeople(APP, caller)).toEqual({ ok: true, value: users });
    people.push({ id: "zoe", name: "Zoe", mayUseApp: true });
    await online("zoe").add("todos", { id: "n3", title: "Noodles" });
    await syncNow(sam);
    expect(await listPeople(APP, caller)).toMatchObject({
      value: [{ name: "Kimberly" }, { name: "Sam" }, { name: "Zoe" }],
    });
  });

  it("says that the account may not use the app (ACCESS-994)", async () => {
    kim.cloud.setAccountApps([]);
    await syncNow(kim);
    const page = await listSharedEntries(APP, "todos", callerOf(kim));
    expect(page).toMatchObject({ ok: false, reason: "not-allowed", status: 403 });
    expect(await listPeople(APP, callerOf(kim))).toMatchObject({ reason: "not-allowed" });
    expect(rowsOf(kim, "platform_app_shared_people")).toEqual([]);
    expect(await listRefusedChanges(APP, callerOf(kim))).toEqual({ ok: true, value: [] });
    kim.cloud.setAccountApps("all");
  });

  it("brings the entries of today to a member who gets the app back (ACCESS-997)", async () => {
    const caller = callerOf(kim);
    await syncNow(kim);
    const added = await addSharedEntry(APP, "results", { id: "back", title: "5 points" }, caller);
    expect(added).toMatchObject({ ok: true });
    await online("sam").add("todos", { id: "back1", title: "Beets" });
    await online("sam").add("todos", { id: "back2", title: "Bins" });
    await syncNow(kim);
    expect(titles(kim)).toEqual(expect.arrayContaining(["Beets", "Bins"]));
    kim.cloud.setAccountApps([]);
    await syncNow(kim);
    expect(copyOf(kim)).toEqual([]);

    const sams = online("sam");
    await sams.change("todos", { id: "back1" }, { title: "Beans" });
    await sams.remove("todos", { id: "back2" });
    await sams.add("todos", { id: "back3", title: "Bulbs" });
    kim.cloud.setAccountApps("all");
    await syncNow(kim);
    const now = await shows(kim);
    expect(now).toEqual(expect.arrayContaining(["Beans", "Bulbs"]));
    expect(now).not.toEqual(expect.arrayContaining(["Beets"]));
    expect(now).not.toEqual(expect.arrayContaining(["Bins"]));

    // The result is still the member's own.
    const changed = await changeSharedEntry(
      APP,
      "results",
      { id: "back" },
      { title: "6 points" },
      caller,
    );
    expect(changed).toMatchObject({ ok: true });
    await syncNow(kim);
    expect(await sams.list("results")).toMatchObject(
      expect.arrayContaining([expect.objectContaining({ id: "back", title: "6 points" })]),
    );
  });
});

describe("the end of a computer's sign-in", () => {
  let ida: Computer;
  beforeEach(async () => {
    shared.names.people = [
      { id: "ida", name: "Ida", mayUseApp: true },
      { id: "kim", name: "Kimberly Quist", mayUseApp: true },
    ];
    ida = await computerOf("ida");
    await online("kim").add("todos", { id: "out", title: "Zucchini" });
    await syncNow(ida);
    expect(await shows(ida)).toContain("Zucchini");
  }, 60_000);
  afterEach(async () => {
    await online("kim").remove("todos", { id: "out" });
    await ida.server.stop();
    await ida.cloud.close();
  });

  const signOut = () => fetch(`${ida.server.url}/auth/sign-out`, { method: "POST" });
  const signIn = async () => {
    const refreshToken = await adminPasswordSignIn(ida.cloud.cognitoEndpoint, FAKE_CLOUD_ACCOUNT);
    const res = await fetch(`${ida.server.url}/auth/login`, post({ refreshToken }));
    expect(res.status).toBe(200);
  };
  /** Everything in the computer's database file and in the log beside it. */
  const fileText = () =>
    ["data.db", "data.db-wal"]
      .map((name) => join(ida.server.starkeepDir, name))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path, "latin1"))
      .join();
  const expectClosed = async () => {
    const closed = { ok: false, reason: "sign-in", status: 401 };
    expect(await listSharedEntries(APP, "todos", callerOf(ida))).toMatchObject(closed);
    expect(await listPeople(APP, callerOf(ida))).toMatchObject(closed);
    expect(await listRefusedChanges(APP, callerOf(ida))).toMatchObject(closed);
  };
  const expectNothingOfOthers = () => {
    for (const table of ["copies", "people", "refusals"]) {
      expect(rowsOf(ida, `platform_app_shared_${table}`), table).toEqual([]);
    }
    expect(copyOf(ida)).toEqual([]);
    expect(fileText()).not.toMatch(/Zucchini|Courgette|Kimberly|Quist|Karla/);
  };
  /** Stop the server, and start it again without a sign-in of the harness. */
  const restart = async (between = () => {}) => {
    await ida.server.stopKeepData();
    between();
    ida.server = await startLocalDataServer({
      starkeepDir: ida.server.starkeepDir,
      config: { apiGatewayUrl: ida.cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50 },
      signIn: false,
      env: { STARKEEP_COGNITO_ENDPOINT: ida.cloud.cognitoEndpoint },
    });
  };
  /** As after fifteen minutes, when the computer renews its token. */
  const signedOutEverywhere = async () => {
    ida.cloud.pool.signOutEverywhere(FAKE_CLOUD_ACCOUNT.email);
    await syncNow(ida);
  };

  it("leaves no entry and no name of another person (ACCESS-996, ACCESS-1201)", async () => {
    await addDraft(ida, "own");
    // Also nothing of the values from before a change.
    await online("kim").change("todos", { id: "out" }, { title: "Courgette" });
    shared.names.people![1]!.name = "Karla";
    await syncNow(ida);
    expect(fileText()).toMatch(/Kimberly|Karla/);
    await signOut();
    await expectClosed();
    expectNothingOfOthers();
    expect(rowsOf(ida, "league_syncable_drafts")).toMatchObject([{ id: "own" }]);

    await signIn();
    await eventually(async () => expect(await shows(ida)).toContain("Courgette"));
    expect(await listPeople(APP, callerOf(ida))).toMatchObject({
      value: [{ name: "Ida" }, { name: "Karla" }],
    });
  });

  it("comes with the cloud's word about a sign-out of all devices (ACCESS-996)", async () => {
    await signedOutEverywhere();
    await expectClosed();
    expectNothingOfOthers();
    await signIn();
    await eventually(async () => expect(await shows(ida)).toContain("Zucchini"));
  });

  it("never comes from a renewal that failed", async () => {
    for (const reachable of [true, false]) {
      ida.cloud.pool.reachable = false;
      await ida.cloud.setReachable(reachable);
      await syncNow(ida);
      expect(await shows(ida)).toContain("Zucchini");
      expect(await listPeople(APP, callerOf(ida))).toMatchObject({ ok: true });
    }
    await ida.cloud.setReachable(true);
    ida.cloud.pool.reachable = true;
    await syncNow(ida);
    expect(await shows(ida)).toContain("Zucchini");
  });

  it("keeps a new entry that waits, closed, and sends it after the sign-in (ACCESS-996)", async () => {
    await ida.cloud.setReachable(false);
    await addSharedEntry(APP, "todos", { id: "ida1", title: "Radishes" }, callerOf(ida));
    await signOut();
    await expectClosed();
    await restart();
    await expectClosed();
    await ida.cloud.setReachable(true);
    await signIn();
    expect(await shows(ida)).toEqual(expect.arrayContaining(["Radishes", "Zucchini"]));
    await eventually(async () => {
      const todos = await online("kim").list("todos");
      expect(todos.map(({ title }) => title)).toContain("Radishes");
    });
  });

  it("holds against an answer that is under way", async () => {
    ida.cloud.latency.exchangeDelayMs = 600;
    await online("kim").add("todos", { id: "late", title: "Late" });
    await addSharedEntry(APP, "todos", { id: "ida2", title: "Turnips" }, callerOf(ida));
    const sync = syncNow(ida).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    await signOut();
    await sync;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(titles(ida)).not.toContain("Late");
    const [turnips] = copyOf(ida).filter(({ id }) => id === "ida2");
    expect(turnips!["_starkeep_waiting"]).toBeTruthy();
    // The cloud has the entry already, and the repetition adds no second one.
    ida.cloud.latency.exchangeDelayMs = 0;
    await signIn();
    await eventually(async () => expect(await shows(ida)).toContain("Late"));
    const todos = await online("kim").list("todos");
    expect(todos.filter(({ title }) => title === "Turnips")).toHaveLength(1);
  });

  it("waits for no answer of the pool, and a sign-in meanwhile stays", async () => {
    ida.cloud.latency.revokeDelayMs = 2_000;
    const leaving = signOut();
    await new Promise((resolve) => setTimeout(resolve, 500));
    ida.cloud.latency.revokeDelayMs = 0;
    await expectClosed();
    expectNothingOfOthers();
    await signIn();
    expect((await leaving).status).toBe(200);
    await eventually(async () => expect(await shows(ida)).toContain("Zucchini"));
    await syncNow(ida);
    expect(await shows(ida)).toContain("Zucchini");
  });

  it("ends the sign-in although the entries cannot leave yet (ACCESS-996)", async () => {
    // Another program holds the database. A full disk refuses the removal in the same way.
    const other = new DatabaseSync(join(ida.server.starkeepDir, "data.db"));
    other.exec("BEGIN IMMEDIATE");
    try {
      expect((await signOut()).status).toBe(200);
      await expectClosed();
      const file = join(ida.server.starkeepDir, "device-session.json");
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        session: null,
        pendingRevocation: null,
      });
    } finally {
      other.exec("COMMIT");
      other.close();
    }
    // The server tries again by itself.
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    expectNothingOfOthers();
  });

  it("takes nothing from a person who signs in again before the entries could leave", async () => {
    const copyId = () => rowsOf(ida, "platform_app_shared_copies")[0]?.["copy_id"];
    const before = copyId();
    const other = new DatabaseSync(join(ida.server.starkeepDir, "data.db"));
    other.exec("BEGIN IMMEDIATE");
    try {
      expect((await signOut()).status).toBe(200);
    } finally {
      other.exec("COMMIT");
      other.close();
    }
    await signIn();
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    expect(copyId()).toBe(before);
    expect(await shows(ida)).toContain("Zucchini");
  });

  it("finishes at the next start when the program ended in between", async () => {
    // The sign-in file says signed out, and the copy still stands.
    await restart(() => {
      const file = join(ida.server.starkeepDir, "device-session.json");
      const session = JSON.parse(readFileSync(file, "utf8")) as object;
      writeFileSync(file, JSON.stringify({ ...session, session: null, userId: null }));
      expect(copyOf(ida)).not.toEqual([]);
    });
    await expectClosed();
    expectNothingOfOthers();
  });
});

describe("an account that loses common data (ACCESS-1205)", () => {
  let ida: Computer;
  const notLoaded = { ok: false, reason: "not-loaded", status: 503 };
  /** A cloud operator gives or takes common data, and the computer meets the cloud. */
  const commonData = async (holds: boolean) => {
    ida.cloud.pool.addUser(FAKE_CLOUD_ACCOUNT.email, FAKE_CLOUD_ACCOUNT.password, {
      sub: "ida",
      groups: holds ? ["starkeep-users"] : [],
    });
    await syncNow(ida);
  };
  const list = () => listSharedEntries(APP, "todos", callerOf(ida));
  const addHere = (id: string, title: string) =>
    addSharedEntry(APP, "todos", { id, title }, callerOf(ida));
  const inCloud = async () => (await online("kim").list("todos")).map(({ title }) => title);
  beforeEach(async () => {
    shared.names.people = [{ id: "kim", name: "Kimberly Quist", mayUseApp: true }];
    ida = await computerOf("ida");
    await online("kim").add("todos", { id: "c1", title: "Zucchini" });
    await syncNow(ida);
    await addDraft(ida, "own");
  }, 60_000);
  afterEach(async () => {
    for (const { id } of await online("kim").list("todos")) {
      if (/^c\d$/.test(String(id))) await online("kim").remove("todos", { id });
    }
    await ida.server.stop();
    await ida.cloud.close();
  });

  it("finds no entry and no name of another person until it has common data again", async () => {
    const events = openSse(`${ida.server.url}/events`);
    await eventually(() => expect(events.comments).toContain("connected"));
    const hears = async (body: () => Promise<void>) => {
      const before = events.dataEvents.length;
      await body();
      await eventually(() => expect(events.dataEvents.length).toBeGreaterThan(before));
    };
    await hears(() => commonData(false));
    expect(await list()).toMatchObject(notLoaded);
    expect(await listPeople(APP, callerOf(ida))).toMatchObject({ ok: false });
    for (const table of ["copies", "people", "refusals"]) {
      expect(rowsOf(ida, `platform_app_shared_${table}`), table).toEqual([]);
    }
    const bytes = ["data.db", "data.db-wal"].map((name) =>
      readFileSync(join(ida.server.starkeepDir, name), "latin1"),
    );
    expect(bytes.join()).not.toMatch(/Zucchini|Quist/);
    expect(rowsOf(ida, "league_syncable_drafts")).toMatchObject([{ id: "own" }]);
    expect(await addHere("c2", "Parsnips")).toMatchObject(notLoaded);

    await online("kim").add("todos", { id: "c3", title: "Quinces" });
    await hears(() => commonData(true));
    expect(await shows(ida)).toEqual(expect.arrayContaining(["Zucchini", "Quinces"]));
    expect(await listPeople(APP, callerOf(ida))).toMatchObject({
      value: [{ name: "Kimberly Quist" }],
    });
    await events.close();
  });

  it("keeps a waiting change closed, also through a restart, and sends it later", async () => {
    await ida.cloud.setReachable(false);
    expect(await addHere("c4", "Parsnips")).toMatchObject({ value: { added: true } });
    await commonData(false);
    expect(await shows(ida)).toContain("Zucchini");
    await ida.cloud.setReachable(true);
    await syncNow(ida);
    expect(await list()).toMatchObject(notLoaded);
    await ida.server.stopKeepData();
    ida.server = await startLocalDataServer({
      starkeepDir: ida.server.starkeepDir,
      config: { apiGatewayUrl: ida.cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50 },
      signIn: false,
      env: { STARKEEP_COGNITO_ENDPOINT: ida.cloud.cognitoEndpoint },
    });
    await syncNow(ida);
    expect(await list()).toMatchObject(notLoaded);
    expect(titles(ida)).toContain("Parsnips");
    expect(await inCloud()).not.toContain("Parsnips");

    await commonData(true);
    expect(await shows(ida)).toEqual(expect.arrayContaining(["Parsnips", "Zucchini"]));
    expect(await inCloud()).toContain("Parsnips");
  });

  it("loses the waiting change when the app is gone too once common data is back", async () => {
    await ida.cloud.setReachable(false);
    expect(await addHere("c5", "Parsnips")).toMatchObject({ value: { added: true } });
    ida.cloud.setAccountApps([]);
    await commonData(false);
    await ida.cloud.setReachable(true);
    await syncNow(ida);
    expect(await list()).toMatchObject(notLoaded);
    expect(titles(ida)).toContain("Parsnips");
    await commonData(true);
    expect(await list()).toMatchObject({ ok: false, reason: "not-allowed", status: 403 });
    expect(copyOf(ida)).toEqual([]);
    expect(await inCloud()).not.toContain("Parsnips");
  });
});
