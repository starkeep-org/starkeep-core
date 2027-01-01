/**
 * What the worker of a browser's copy makes of the cloud's words about the session
 * (STA-675). The worker's own code runs in this process over Node's SQLite driver, and
 * the key, which needs a browser's storage, is a stand-in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { startFakeCloud, type FakeCloud } from "../../../testkit/src/index.js";
import {
  createFakeSharedEntries,
  type FakeSharedEntries,
} from "../../../testkit/src/fake-shared-entries.js";
import type { WorkerCommand, WorkerEvent } from "../../src/browser/serve.js";

vi.mock("../../src/browser/key.js", async (original) => ({
  ...(await original<object>()),
  loadOrCreateKey: async () => key,
  deleteKey: async () => {},
  saveKeyId: async () => void (key.keyId = "key-1"),
  exchangeHeaders: async ({ channel }: { channel: string }) =>
    channel === APP ? {} : { "X-Starkeep-Sync-Channel": channel },
}));

vi.mock("../../src/browser/store.js", async (original) => ({
  ...(await original<object>()),
  markWiped: async () => {},
}));

const APP = "league";
const key: { keyId: string | undefined; publicKey: string } = { keyId: "key-1", publicKey: "spki" };
const games = {
  ...{ name: "games", in: "everyone", changeBy: "everyone", offline: true },
  columns: [
    { name: "id", type: "text", primaryKey: true, notNull: true },
    { name: "title", type: "text" },
  ],
} as const;
const comments = {
  ...{ name: "comments", in: "everyone", changeBy: "author", offline: true },
  belongsTo: [{ table: "games", field: "game_id" }],
  columns: [
    { name: "id", type: "text", primaryKey: true, notNull: true },
    { name: "game_id", type: "text" },
  ],
} as const;

let entries: FakeSharedEntries;
let cloud: FakeCloud;
/** What the app's server says to the browser's key, and the cloud to an exchange. */
let says: { registration: number; exchange: number; code?: string };
/** The requests since the last call of `asked()`, by what they ask for. */
let requests: string[] = [];
let listeners: ((event: WorkerEvent) => void)[] = [];
let ids = 0;

const worker = globalThis as unknown as { onmessage(event: { data: WorkerCommand }): void };

function told(type: WorkerEvent["type"], send: WorkerCommand): Promise<WorkerEvent> {
  const answer = new Promise<WorkerEvent>((resolve) => {
    listeners.push((event) => event.type === type && resolve(event));
  });
  worker.onmessage({ data: send });
  return answer;
}
const sync = async () =>
  ((await told("synced", { type: "sync", id: (ids += 1) })) as { outcome: string }).outcome;
const ask = async (method: string, path: string, sent?: object) => {
  const body = sent === undefined ? "" : JSON.stringify(sent);
  const request = { method, path: `app-data/sets/set-everyone/${path}`, search: "", body };
  const event = await told("answer", { type: "request", id: (ids += 1), request } as never);
  return (event as { answer: { body: Record<string, { title: string }[]> } | null }).answer;
};
const titles = async () =>
  (await ask("GET", "db/games"))?.body["rows"]!.map(({ title }) => title) ?? null;
const signOut = (discardPending = false) =>
  told("wiped", { type: "wipe", id: (ids += 1), discardPending, leave: true });

beforeAll(async () => {
  entries = await createFakeSharedEntries();
  entries.names.people = [{ id: "sam", name: "Sam", mayUseApp: true }];
  await entries.install(APP, [games, comments] as never);
  cloud = await startFakeCloud({ person: { id: "sam" }, sharedEntries: entries });
  cloud.installApp({
    ...{ id: APP, name: "League", version: "0.1.0", tier: "community" },
    infraRequirements: { appSpecificSyncable: { tables: [] }, fileAccess: [] },
  } as never);
  const kim = entries.as(APP, { personId: "kim", mayDeleteAny: false });
  await kim.add("games", { id: "g1", title: "Final" });
  const real = globalThis.fetch;
  vi.stubGlobal("self", globalThis);
  vi.stubGlobal("postMessage", (event: WorkerEvent) => listeners.forEach((hear) => hear(event)));
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push(url.slice(url.lastIndexOf("/") + 1));
    if (url.endsWith("/browser-key")) {
      const { registration: status, code } = says;
      return Response.json({ keyId: "key-1", code }, { status });
    }
    if (url.endsWith("/session/sign-out")) return Response.json({ signedIn: false });
    if (says.exchange === 200) return real(input, init);
    return Response.json({ error: "Not signed in" }, { status: says.exchange });
  });
  const { serveOfflineCopy } = await import("../../src/browser/serve.js");
  const driver = { ...nodeSqliteDriver, open: () => nodeSqliteDriver.open(":memory:") };
  serveOfflineCopy({ openPool: async () => ({ driver, remove: async () => {} }) as never });
});

beforeEach(async () => {
  says = { registration: 200, exchange: 200 };
  listeners = [];
  key.keyId = "key-1";
  await told("opened", {
    ...{ type: "open", appId: APP, userId: "sam", access: undefined },
    declaration: { tables: [], shared: [games, comments] } as never,
    upstream: { origin: cloud.url, sessionBase: `${cloud.url}/session` },
  });
  expect(await sync()).toBe("complete");
  expect(await titles()).toEqual(["Final"]);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await cloud.close();
  await entries.close();
});

it("keeps the entries when the cloud cannot check a session that the app's server confirms (ACCESS-1248)", async () => {
  // A server of the cloud without the keys of the sign-in service takes no token.
  says.exchange = 401;
  expect(await sync()).toBe("failed");
  expect(await titles()).toEqual(["Final"]);
  says.exchange = 200;
  expect(await sync()).toBe("complete");
});

it("keeps the entries at the first sync of a new key as well (ACCESS-1248)", async () => {
  key.keyId = undefined;
  says.exchange = 401;
  requests = [];
  expect(await sync()).toBe("failed");
  expect(requests).toEqual(["browser-key", "exchange"]);
  expect(await titles()).toEqual(["Final"]);
});

it("asks twice and registers once in each sync, and nothing by itself, while the cloud's 401 lasts", async () => {
  says.exchange = 401;
  for (let n = 0; n < 2; n += 1) {
    requests = [];
    expect(await sync()).toBe("failed");
    expect(requests).toEqual(["exchange", "browser-key", "exchange"]);
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(requests).toHaveLength(3);
});

it("takes the entries away at the next sync when the session ended after a registration (ACCESS-1245)", async () => {
  says.exchange = 401;
  expect(await sync()).toBe("failed");
  says.registration = 401;
  expect(await sync()).toBe("signed-out");
  expect(await titles()).toBeNull();
});

it("takes the entries away when the app's server says that the session ended (ACCESS-1245)", async () => {
  says = { registration: 401, exchange: 401 };
  expect(await sync()).toBe("signed-out");
  expect(await titles()).toBeNull();
});

it("takes the entries away from a person without the app, also when the cloud takes no exchange of this browser", async () => {
  // As with a wrong clock, the cloud refuses the signature before it looks at the right.
  says = { registration: 403, exchange: 401 };
  expect(await sync()).toBe("signed-out");
  expect(await titles()).toBeNull();
});

it("keeps the entries while the app's server cannot tell (ACCESS-1248)", async () => {
  says = { registration: 503, exchange: 401 };
  expect(await sync()).toBe("offline");
  expect(await titles()).toEqual(["Final"]);
});

it("lets the person give a waiting change up at a sign-out in an outage of the sign-in service (ACCESS-1247)", async () => {
  await ask("POST", "db/games", { row: { id: "g3", title: "Too late" } });
  says = { registration: 503, exchange: 401, code: "SESSION_UNKNOWN" };
  const answer = await signOut();
  expect(answer).toMatchObject({ wiped: false, pending: 1, outcome: "failed" });
  expect(answer).not.toHaveProperty("refused");
  expect(await signOut(true)).toMatchObject({ wiped: true, pending: 1 });
});

describe("a sign-out after an earlier sync lost a change", () => {
  beforeEach(async () => {
    const kim = entries.as(APP, { personId: "kim", mayDeleteAny: false });
    await kim.add("games", { id: `g-${(ids += 1)}`, title: "Semi-final" });
    await sync();
    const { rows } = (await ask("GET", "db/games"))!.body;
    const where = {
      id: (rows!.find(({ title }) => title === "Semi-final") as { id?: string }).id!,
    };
    await ask("PATCH", "db/games", { where, patch: { title: "Third place" } });
    await kim.remove("games", where);
    await sync();
  });

  it("names the change until the person gives it up (ACCESS-243)", async () => {
    expect(await signOut()).toMatchObject({ wiped: false, pending: 1 });
    expect(await signOut()).toMatchObject({ wiped: false, pending: 1 });
    expect(await signOut(true)).toMatchObject({ wiped: true, pending: 1 });
  });

  it("asks nothing after the person closed the line (ACCESS-243)", async () => {
    const { refused } = (await ask("GET", "refused"))!.body;
    await ask("DELETE", `refused/${(refused![0] as { id?: string }).id}`);
    expect(await signOut()).toMatchObject({ wiped: true, pending: 0 });
  });
});

it("names a comment that came too late for its deleted entry, also at a later sign-out (ACCESS-243, APP-DATA-1281)", async () => {
  const kim = entries.as(APP, { personId: "kim", mayDeleteAny: false });
  await kim.add("games", { id: "g-gone", title: "Semi-final" });
  await sync();
  await ask("POST", "db/comments", { row: { id: "c1", game_id: "g-gone" } });
  await kim.remove("games", { id: "g-gone" });
  await sync();
  const { refused } = (await ask("GET", "refused"))!.body;
  expect(refused).toMatchObject([{ key: { id: "c1" }, code: "parent-deleted" }]);

  expect(await signOut()).toMatchObject({ wiped: false, pending: 1 });
  const line = (refused![0] as { id?: string }).id!;
  await ask("DELETE", `refused/${line}`);
  expect(await signOut()).toMatchObject({ wiped: true, pending: 0 });
});
