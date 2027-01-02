/**
 * The entries that the users of an app keep together, in the copies of two
 * people's browsers (STA-675). Each person has a fake cloud of their own over one
 * database, and the cloud's own code answers the shared part. The nodes run over
 * Node's SQLite driver here.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AFTER_DELETION } from "@starkeep/protocol-primitives";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { startFakeCloud, type FakeCloud } from "../../../testkit/src/index.js";
import {
  createFakeSharedEntries,
  type FakeSharedEntries,
} from "../../../testkit/src/fake-shared-entries.js";
import { createBrowserNode, syncBothChannels, type BrowserNode } from "../../src/browser/node.js";
import {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listPeople,
  listRefusedChanges,
  listSharedEntries,
  removeRefusedChange,
} from "../../src/shared-data.js";

const SET = "app-data/sets/set-everyone";
const games = {
  name: "games",
  in: "everyone",
  changeBy: "everyone",
  offline: true,
  columns: [
    { name: "id", type: "text", primaryKey: true, notNull: true },
    { name: "title", type: "text" },
    { name: "place", type: "text" },
  ],
} as const;
const messages = { ...games, name: "messages", offline: undefined } as const;
const tasks = { ...games, name: "tasks", in: "groups" } as const;

let app = "";
let apps = 0;
let entries: FakeSharedEntries;
let dir: string;
const nodes: BrowserNode[] = [];
const clouds: Record<string, FakeCloud> = {};
/** What each node told its page. */
const told = new Map<BrowserNode, { changes: number }>();

beforeAll(async () => {
  entries = await createFakeSharedEntries();
  dir = await mkdtemp(join(tmpdir(), "starkeep-browser-shared-"));
  for (const id of ["sam", "kim"]) {
    clouds[id] = await startFakeCloud({ person: { id }, sharedEntries: entries });
  }
});

beforeEach(async () => {
  app = `league${(apps += 1)}`;
  entries.failures.shared = false;
  entries.names.people = [
    { id: "sam", name: "Sam", mayUseApp: true },
    { id: "kim", name: "Kim", mayUseApp: true },
  ];
  await entries.install(app, [games, messages, tasks] as never);
  for (const cloud of Object.values(clouds)) {
    cloud.installApp({
      id: app,
      name: "League",
      version: "0.1.0",
      tier: "community",
      infraRequirements: { appSpecificSyncable: { tables: [] }, fileAccess: [] },
    } as never);
  }
});

afterEach(async () => {
  for (const n of nodes.splice(0)) await n.close();
});

afterAll(async () => {
  for (const cloud of Object.values(clouds)) await cloud.close();
  await entries.close();
  await rm(dir, { recursive: true, force: true });
});

async function browserOf(
  person: "sam" | "kim",
  path = ":memory:",
  shared: readonly object[] = [games, messages],
): Promise<BrowserNode> {
  const seen = { changes: 0 };
  const n = await createBrowserNode({
    driver: nodeSqliteDriver,
    path,
    appId: app,
    declaration: { tables: [], shared } as never,
    userId: person,
    cloudOrigin: clouds[person]!.url,
    sign: async (channel) => (channel === app ? {} : { "X-Starkeep-Sync-Channel": channel }),
    onSharedChange: () => (seen.changes += 1),
  });
  nodes.push(n);
  told.set(n, seen);
  return n;
}

const ask = (n: BrowserNode, method: string, path: string, body?: unknown, search = "") =>
  n.shared!.answer({ method, path, search, body: body === undefined ? "" : JSON.stringify(body) });
const add = (n: BrowserNode, row: Record<string, unknown>) =>
  ask(n, "POST", `${SET}/db/games`, { row });
const change = (n: BrowserNode, id: string, patch: Record<string, unknown>) =>
  ask(n, "PATCH", `${SET}/db/games`, { where: { id }, patch });
const rowsOf = async (n: BrowserNode) => {
  const answer = await ask(n, "GET", `${SET}/db/games`, undefined, "order=id.asc");
  return (answer!.body as { rows: Record<string, unknown>[] }).rows;
};
const sync = (n: BrowserNode) => syncBothChannels(n, 0);
const inCloud = (person: string) => entries.as(app, { personId: person, mayDeleteAny: false });

describe("the copies of two people", () => {
  it("come to one result after both changed an entry without a connection (APP-DATA-1231)", async () => {
    await inCloud("sam").add("games", { id: "g1", title: "Final", place: "Park" });
    const [sam, kim] = [await browserOf("sam"), await browserOf("kim")];
    await sync(sam);
    await sync(kim);

    await change(sam, "g1", { title: "Big final" });
    await change(kim, "g1", { place: "Hall" });
    await add(kim, { id: "g2", title: "Semi-final" });
    expect([sam.shared!.waiting(), kim.shared!.waiting()]).toEqual([1, 2]);

    await sync(sam);
    await sync(kim);
    await sync(sam);

    const both = { title: "Big final", place: "Hall", created_by: "sam" };
    for (const n of [sam, kim]) {
      expect(await rowsOf(n)).toMatchObject([
        { id: "g1", ...both },
        { id: "g2", title: "Semi-final", created_by: "kim" },
      ]);
      expect(n.shared!.waiting()).toBe(0);
    }
  });

  it("keep the whole entry of an answer, also the fields that the browser did not send", async () => {
    await inCloud("sam").add("games", { id: "g1", title: "Final", place: "Park" });
    const kim = await browserOf("kim");
    await sync(kim);
    await inCloud("sam").change("games", { id: "g1" }, { place: "Hall" });
    await change(kim, "g1", { title: "Big final" });
    const before = clouds["kim"]!.exchangeLog.length;
    await sync(kim);
    expect(await rowsOf(kim)).toMatchObject([{ title: "Big final", place: "Hall" }]);
    expect(
      clouds["kim"]!.exchangeLog.slice(before).filter(({ appId }) => appId === app),
    ).toHaveLength(1);
  });

  it("tell the person that a change came after the deletion of its entry", async () => {
    await inCloud("sam").add("games", { id: "g1", title: "Final" });
    const kim = await browserOf("kim");
    await sync(kim);
    await change(kim, "g1", { title: "Big final" });
    await inCloud("sam").remove("games", { id: "g1" });
    await change(kim, "g1", { title: "Biggest final" });
    await sync(kim);

    expect(await rowsOf(kim)).toEqual([]);
    const listed = await ask(kim, "GET", `${SET}/refused`);
    const { refused } = listed!.body as { refused: { id: string }[] };
    expect(refused).toMatchObject([
      {
        table: "games",
        key: { id: "g1" },
        changes: { title: "Biggest final" },
        code: AFTER_DELETION,
      },
    ]);
    await ask(kim, "DELETE", `${SET}/refused/${refused[0]!.id}`);
    expect((await ask(kim, "GET", `${SET}/refused`))!.body).toEqual({ refused: [] });
  });
});

describe("what the copy answers", () => {
  it("leaves everything that needs the cloud to the page's data proxy", async () => {
    const sam = await browserOf("sam");
    // Before the first sync, the copy knows nothing.
    expect(sam.shared!.loaded()).toBe(false);
    expect(await ask(sam, "GET", `${SET}/db/games`)).toBeNull();
    expect(await ask(sam, "GET", "app-data/sets")).toBeNull();
    await sync(sam);
    expect(sam.shared!.loaded()).toBe(true);
    expect((await ask(sam, "GET", `${SET}/db/games`))!.status).toBe(200);
    for (const path of [
      `${SET}/db/messages`,
      `${SET}/db/unknown`,
      `${SET}/files/note`,
      "app-data/sets/group-1/db/games",
      "app-data/sets/groups",
    ]) {
      expect([path, await ask(sam, "GET", path)]).toEqual([path, null]);
    }
  });

  it("names the people and the sets", async () => {
    const sam = await browserOf("sam");
    await sync(sam);
    expect((await ask(sam, "GET", `${SET}/people`))!.body).toEqual([
      { id: "sam", name: "Sam" },
      { id: "kim", name: "Kim" },
    ]);
    expect((await ask(sam, "GET", "app-data/sets"))!.body).toEqual({
      sets: [{ id: "set-everyone", kind: "everyone" }],
    });
  });

  it("refuses a value that the table does not take, and keeps nothing of it", async () => {
    const sam = await browserOf("sam");
    await sync(sam);
    expect((await add(sam, { title: "No key" }))!.status).toBe(400);
    expect((await add(sam, { id: "g1", unknown: 1 }))!.status).toBe(400);
    expect(sam.shared!.waiting()).toBe(0);
  });
});

describe("the functions of the app's page", () => {
  /** What `openOfflineData` gives the page, with a data proxy that nobody answers. */
  const copyOf = (n: BrowserNode) => ({
    fetch: async (path: string, init: RequestInit = {}) => {
      const [address, search = ""] = path.split("?");
      const answer = await n.shared!.answer({
        method: init.method ?? "GET",
        path: address!.replace(/^\//, ""),
        search,
        body: String(init.body ?? ""),
      });
      if (!answer) throw new TypeError("no connection");
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    },
  });

  it("read and change the copy, and tell apart why a change did not stand", async () => {
    const sam = await browserOf("sam");
    await sync(sam);
    const caller = { copy: copyOf(sam) };
    await addSharedEntry(app, "games", { id: "g1", title: "Final" }, caller);
    const page = await listSharedEntries(app, "games", caller, {});
    expect(page).toMatchObject({ ok: true, value: { entries: [{ id: "g1", created_by: "sam" }] } });
    expect(await listPeople(app, caller, { ids: ["kim"] })).toEqual({
      ok: true,
      value: [{ id: "kim", name: "Kim" }],
    });
    expect(
      await changeSharedEntry(app, "games", { id: "g1" }, { title: "x".repeat(17_000) }, caller),
    ).toMatchObject({ ok: false, reason: "too-large" });
    expect(await deleteSharedEntry(app, "games", { id: "none" }, caller)).toMatchObject({
      ok: false,
      reason: "missing",
    });
    const full = {
      copy: { fetch: async () => Response.json({ code: "not-stored" }, { status: 507 }) },
    };
    expect(await addSharedEntry(app, "games", { id: "g2" }, full)).toMatchObject({
      ok: false,
      reason: "not-stored",
    });
    await expect(listSharedEntries(app, "messages", caller, {})).rejects.toThrow("no connection");
  });

  it("name the changes that the cloud did not take", async () => {
    await inCloud("sam").add("games", { id: "g1", title: "Final" });
    const kim = await browserOf("kim");
    await sync(kim);
    const caller = { copy: copyOf(kim) };
    await inCloud("sam").remove("games", { id: "g1" });
    await changeSharedEntry(app, "games", { id: "g1" }, { title: "Big final" }, caller);
    await sync(kim);
    const listed = await listRefusedChanges(app, caller);
    expect(listed).toMatchObject({ ok: true, value: [{ code: AFTER_DELETION }] });
    if (!listed.ok) return;
    await removeRefusedChange(app, listed.value[0]!.id, caller);
    expect(await listRefusedChanges(app, caller)).toEqual({ ok: true, value: [] });
  });
});

describe("a later start", () => {
  it("loads no entry again and sends the change that waited", async () => {
    const path = join(dir, `${app}.sqlite`);
    await inCloud("sam").add("games", { id: "g1", title: "Final" });
    const first = await browserOf("sam", path);
    await sync(first);
    await change(first, "g1", { title: "Big final" });
    await first.close();
    nodes.splice(nodes.indexOf(first), 1);

    const second = await browserOf("sam", path);
    expect(second.shared!.loaded()).toBe(true);
    expect(await rowsOf(second)).toMatchObject([{ id: "g1", title: "Big final" }]);
    const request = second.shared!.part.request(true)!.request as unknown as {
      sets: { mark: unknown; changes: unknown[] }[];
    };
    expect(request.sets[0]!.mark).not.toBeNull();
    expect(request.sets[0]!.changes).toHaveLength(1);
    await sync(second);
    expect(await inCloud("kim").list("games")).toMatchObject([{ id: "g1", title: "Big final" }]);
  });
});

describe("the end of a copy", () => {
  it("leaves only the entries with a waiting change, and the next sign-in sends them", async () => {
    await inCloud("sam").add("games", { id: "g1", title: "Final" });
    await inCloud("sam").add("games", { id: "g2", title: "Semi-final" });
    const kim = await browserOf("kim");
    await sync(kim);
    await change(kim, "g1", { title: "Big final" });
    const before = told.get(kim)!.changes;
    kim.shared!.close();
    expect(told.get(kim)!.changes).toBe(before + 1);
    expect(kim.shared!.loaded()).toBe(false);
    expect(kim.shared!.waiting()).toBe(1);
    expect(await ask(kim, "GET", `${SET}/db/games`)).toBeNull();

    await sync(kim);
    expect(await rowsOf(kim)).toMatchObject([
      { id: "g1", title: "Big final" },
      { id: "g2", title: "Semi-final" },
    ]);
    expect(kim.shared!.waiting()).toBe(0);
  });

  it("keeps the refused changes for the next sign-in (APP-DATA-1306)", async () => {
    await inCloud("sam").add("games", { id: "g1", title: "Final" });
    const kim = await browserOf("kim");
    await sync(kim);
    await change(kim, "g1", { title: "Big final" });
    await inCloud("sam").remove("games", { id: "g1" });
    await sync(kim);
    const list = async () =>
      ((await ask(kim, "GET", `${SET}/refused`))!.body as { refused: unknown[] }).refused;
    const before = await list();
    expect(before).toMatchObject([
      { key: { id: "g1" }, changes: { title: "Big final" }, code: AFTER_DELETION },
    ]);

    kim.shared!.close();
    expect(await list()).toEqual([]);
    expect(kim.shared!.waiting()).toBe(0);
    await sync(kim);
    expect(await list()).toEqual(before);
  });

  it("takes no answer to a request from before it", async () => {
    await inCloud("sam").add("games", { id: "g1", title: "Final" });
    const kim = await browserOf("kim");
    await sync(kim);
    // The waiting change keeps the copy, so its ID stays and the next load starts anew.
    await change(kim, "g1", { title: "Big final" });
    kim.shared!.close();
    const { part } = kim.shared!;
    const { request, sent } = part.request(true)!;
    const writer = { personId: "kim", mayDeleteAny: false };
    const answer = await entries.exchange(app, writer, request, 1_000_000);
    kim.shared!.close();
    part.take(sent, answer);
    expect(kim.shared!.loaded()).toBe(false);
    expect(await ask(kim, "GET", `${SET}/db/games`)).toBeNull();
  });

  it("comes when the person may no longer use the app", async () => {
    await inCloud("sam").add("games", { id: "g1", title: "Final" });
    const kim = await browserOf("kim");
    await sync(kim);
    await change(kim, "g1", { title: "Big final" });
    kim.shared!.part.refused();
    expect(kim.shared!.loaded()).toBe(false);
    expect(kim.shared!.waiting()).toBe(0);
    expect(await ask(kim, "GET", `${SET}/db/games`)).toBeNull();
  });
});

describe("a failure of the shared part", () => {
  it("takes a lost group and no waiting change when the browser cannot read the rest of an answer", async () => {
    entries.groups.set(app, [
      { id: "set-trip", owner: "sam", people: [{ id: "kim", can: "write" }] },
    ] as never);
    await inCloud("sam").add("games", { id: "g1", title: "Final" });
    const kim = await browserOf("kim", ":memory:", [games, tasks]);
    await sync(kim);
    const groups = async () =>
      ((await ask(kim, "GET", "app-data/sets/groups"))?.body as { groups: object[] }).groups;
    expect(await groups()).toHaveLength(1);
    await change(kim, "g1", { title: "Big final" });

    entries.groups.set(app, []);
    const { part } = kim.shared!;
    const { request, sent } = part.request(true)!;
    const writer = { personId: "kim", mayDeleteAny: false };
    const answer = await entries.exchange(app, writer, request, 1_000_000);
    if ("error" in answer) throw new Error(answer.error);
    const sets = answer.sets.map((one) => ({ ...one, news: [null] }));
    const unread = { ...answer, sets, people: { users: [null], authors: [] } };
    expect(() => part.take(sent, unread as never)).toThrow();
    expect(kim.shared!.removalFailed).toBe(false);
    expect(await groups()).toEqual([]);
    expect(kim.shared!.waiting()).toBe(1);
  });

  it("is named beside the sync of the own rows, and the next sync sends the change", async () => {
    const sam = await browserOf("sam");
    await sync(sam);
    await add(sam, { id: "g1", title: "Final" });
    entries.failures.shared = true;
    const failed = await sync(sam);
    expect(failed.sharedError).toBeInstanceOf(Error);
    expect(sam.shared!.waiting()).toBe(1);
    entries.failures.shared = false;
    expect((await sync(sam)).sharedError).toBeUndefined();
    expect(sam.shared!.waiting()).toBe(0);
  });

  it("leaves the sync unfinished when the cloud says nothing about the entries", async () => {
    const sam = await browserOf("sam");
    await sync(sam);
    const own = entries.exchange;
    entries.exchange = async () => ({
      member: [{ id: "set-everyone", kind: "everyone" }],
      sets: [],
    });
    try {
      expect((await syncBothChannels(sam, 0)).complete).toBe(false);
    } finally {
      entries.exchange = own;
    }
    expect((await syncBothChannels(sam, 0)).complete).toBe(true);
  });
});
