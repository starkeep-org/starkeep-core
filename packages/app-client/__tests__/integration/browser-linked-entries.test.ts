/**
 * The tasks of a group and their comments, in the copies of two people's browsers
 * (STA-679). Each person has a fake cloud of their own over one database, and the
 * cloud's own code answers the shared part. The nodes run over Node's SQLite
 * driver here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { startFakeCloud, type FakeCloud } from "../../../testkit/src/index.js";
import {
  createFakeSharedEntries,
  type FakeSharedEntries,
} from "../../../testkit/src/fake-shared-entries.js";
import { createBrowserNode, syncBothChannels, type BrowserNode } from "../../src/browser/node.js";

const TEAM = "set-00000000-0000-4000-8000-000000000001";
const OTHER_TEAM = "set-00000000-0000-4000-8000-000000000002";
const key = { name: "id", type: "text", primaryKey: true, notNull: true } as const;
const text = (name: string) => ({ name, type: "text" }) as const;
const all = { in: "groups", offline: true } as const;
const TABLES = [
  {
    ...all,
    name: "tasks",
    changeBy: "everyone",
    numberedBy: "number",
    columns: [key, text("title"), { name: "number", type: "integer" }],
  },
  {
    ...all,
    name: "comments",
    changeBy: "author",
    belongsTo: [{ table: "tasks", field: "task_id" }],
    columns: [key, text("words"), text("task_id")],
  },
] as const;

let app = "";
let apps = 0;
let entries: FakeSharedEntries;
const nodes: BrowserNode[] = [];
const clouds: Record<string, FakeCloud> = {};

beforeAll(async () => {
  entries = await createFakeSharedEntries();
  for (const id of ["sam", "kim"]) {
    clouds[id] = await startFakeCloud({ person: { id }, sharedEntries: entries });
  }
});

beforeEach(async () => {
  app = `planner${(apps += 1)}`;
  entries.names.people = [
    { id: "sam", name: "Sam", mayUseApp: true },
    { id: "kim", name: "Kim", mayUseApp: true },
  ];
  kimCan("write");
  await entries.install(app, TABLES as never);
  for (const cloud of Object.values(clouds)) {
    cloud.installApp({
      id: app,
      name: "Planner",
      version: "0.1.0",
      tier: "community",
      infraRequirements: { appSpecificSyncable: { tables: [] }, fileAccess: [] },
    } as never);
  }
  const sam = inCloud("sam");
  await sam.add("tasks", { id: "t1", title: "Milk" });
  await sam.add("comments", { id: "by-sam", words: "Two", task_id: "t1" });
  await inCloud("kim").add("comments", { id: "by-kim", words: "Three", task_id: "t1" });
});

afterEach(async () => {
  for (const node of nodes.splice(0)) await node.close();
});

afterAll(async () => {
  for (const cloud of Object.values(clouds)) await cloud.close();
  await entries.close();
});

const kimCan = (can: "read" | "write") =>
  entries.groups.set(app, [
    { id: TEAM, owner: "sam", people: [{ id: "kim", can }] },
    { id: OTHER_TEAM, owner: "kim", people: [] },
  ]);
const inCloud = (personId: string, group = TEAM) =>
  entries.as(app, { personId, mayDeleteAny: false }, group);

async function browserOf(person: "sam" | "kim"): Promise<BrowserNode> {
  const node = await createBrowserNode({
    driver: nodeSqliteDriver,
    path: ":memory:",
    appId: app,
    declaration: { tables: [], shared: TABLES } as never,
    userId: person,
    cloudOrigin: clouds[person]!.url,
    sign: async (channel) => (channel === app ? {} : { "X-Starkeep-Sync-Channel": channel }),
    onSharedChange: () => {},
  });
  nodes.push(node);
  await sync(node);
  return node;
}
const sync = (node: BrowserNode) => syncBothChannels(node, 0);

const ask = (node: BrowserNode, method: string, path: string, body?: unknown, search = "") =>
  node.shared!.answer({
    method,
    path: `app-data/sets/${path}`,
    search,
    body: body === undefined ? "" : JSON.stringify(body),
  });
const add = (node: BrowserNode, table: string, row: Record<string, unknown>) =>
  ask(node, "POST", `${TEAM}/db/${table}`, { row });
const remove = (node: BrowserNode, table: string, id: string) =>
  ask(node, "DELETE", `${TEAM}/db/${table}`, { where: { id } });
const rowsOf = async (node: BrowserNode, table: string, set = TEAM) => {
  const answer = await ask(node, "GET", `${set}/db/${table}`, undefined, "order=id.asc");
  return (answer!.body as { rows: Record<string, unknown>[] }).rows;
};
const ids = async (node: BrowserNode, table: string, set?: string) =>
  (await rowsOf(node, table, set)).map((row) => row["id"]);
const refused = async (node: BrowserNode) =>
  ((await ask(node, "GET", `${TEAM}/refused`))!.body as { refused: Record<string, unknown>[] })
    .refused;

describe("a deleted task in a browser without a connection", () => {
  it("hides its comments and counts as one waiting change (APP-DATA-1286)", async () => {
    const kim = await browserOf("kim");
    await remove(kim, "tasks", "t1");
    // The address of all groups together reads the same copy.
    for (const set of [TEAM, "groups"]) {
      expect(await ids(kim, "tasks", set)).toEqual([]);
      expect(await ids(kim, "comments", set)).toEqual([]);
    }
    expect(kim.shared!.waiting()).toBe(1);

    await sync(kim);
    expect(kim.shared!.waiting()).toBe(0);
    const sam = await browserOf("sam");
    expect([await ids(sam, "tasks"), await ids(sam, "comments")]).toEqual([[], []]);
    expect(await refused(kim)).toEqual([]);
  });

  it("shows again with every comment after the cloud refused the deletion (APP-DATA-1285)", async () => {
    const kim = await browserOf("kim");
    await remove(kim, "tasks", "t1");
    kimCan("read");
    await sync(kim);
    expect(await ids(kim, "tasks")).toEqual(["t1"]);
    expect(await ids(kim, "comments")).toEqual(["by-kim", "by-sam"]);
    expect(await refused(kim)).toEqual([
      expect.objectContaining({ table: "tasks", key: { id: "t1" }, code: "read-only" }),
    ]);
  });

  it("keeps its comments when the person adds it again before the sync (APP-DATA-1293)", async () => {
    const kim = await browserOf("kim");
    await remove(kim, "tasks", "t1");
    await add(kim, "tasks", { id: "t1", title: "Milk" });
    expect(await ids(kim, "comments")).toEqual(["by-kim", "by-sam"]);
    await sync(kim);
    const sam = await browserOf("sam");
    for (const node of [kim, sam]) {
      expect(await ids(node, "comments")).toEqual(["by-kim", "by-sam"]);
    }
  });

  it("leaves another group alone whose task has the same ID", async () => {
    const other = inCloud("kim", OTHER_TEAM);
    await other.add("tasks", { id: "t1", title: "Paint" });
    await other.add("comments", { id: "of-other", words: "Blue", task_id: "t1" });
    const kim = await browserOf("kim");
    await remove(kim, "tasks", "t1");
    expect(await ids(kim, "comments")).toEqual([]);
    for (const set of [OTHER_TEAM, "groups"]) {
      expect(await ids(kim, "comments", set)).toEqual(["of-other"]);
    }
    await sync(kim);
    expect(await ids(kim, "comments", OTHER_TEAM)).toEqual(["of-other"]);
  });

  it("leaves the cloud and another group alone when the person lost the group meanwhile", async () => {
    const other = inCloud("kim", OTHER_TEAM);
    await other.add("tasks", { id: "t1", title: "Paint" });
    await other.add("comments", { id: "of-other", words: "Blue", task_id: "t1" });
    const kim = await browserOf("kim");
    await add(kim, "comments", { id: "waits", words: "Red", task_id: "t1" });
    await remove(kim, "tasks", "t1");
    expect(kim.shared!.waiting()).toBe(2);
    entries.groups.set(app, [{ id: OTHER_TEAM, owner: "kim", people: [] }]);
    await sync(kim);
    expect(await ask(kim, "GET", `${TEAM}/db/comments`)).not.toMatchObject({ status: 200 });
    for (const set of [OTHER_TEAM, "groups"]) {
      expect([await ids(kim, "tasks", set), await ids(kim, "comments", set)]).toEqual([
        ["t1"],
        ["of-other"],
      ]);
    }
    expect(kim.shared!.waiting()).toBe(0);

    // The group comes back with what the cloud holds, and without the deletion.
    kimCan("write");
    await sync(kim);
    expect(await ids(kim, "tasks")).toEqual(["t1"]);
    expect(await ids(kim, "comments")).toEqual(["by-kim", "by-sam"]);
  });

  it("takes no new comment", async () => {
    const kim = await browserOf("kim");
    await remove(kim, "tasks", "t1");
    expect(await add(kim, "comments", { id: "late", words: "Four", task_id: "t1" })).toEqual({
      status: 409,
      body: {
        error: "Somebody deleted what this entry belongs to",
        code: "parent-deleted",
      },
    });
    expect(kim.shared!.waiting()).toBe(1);
  });
});

describe("a sync of a browser", () => {
  it("tells the author of a comment that came too late (APP-DATA-1281)", async () => {
    const kim = await browserOf("kim");
    await add(kim, "comments", { id: "late", words: "Four", task_id: "t1" });
    await inCloud("sam").remove("tasks", { id: "t1" });
    await sync(kim);
    expect([await ids(kim, "tasks"), await ids(kim, "comments")]).toEqual([[], []]);
    expect(await refused(kim)).toEqual([
      expect.objectContaining({
        table: "comments",
        key: { id: "late" },
        code: "parent-deleted",
        changes: expect.objectContaining({ words: "Four" }) as unknown,
      }),
    ]);
  });

  it("brings each of two new tasks a number of its own (APP-DATA-1282)", async () => {
    const [sam, kim] = [await browserOf("sam"), await browserOf("kim")];
    await add(sam, "tasks", { id: "of-sam", title: "Bread" });
    await add(kim, "tasks", { id: "of-kim", title: "Eggs" });
    const numbers = async (node: BrowserNode) =>
      Object.fromEntries((await rowsOf(node, "tasks")).map((row) => [row["id"], row["number"]]));
    expect(await numbers(kim)).toEqual({ t1: 1, "of-kim": null });

    await sync(sam);
    expect(await numbers(sam)).toEqual({ t1: 1, "of-sam": 2 });
    await sync(kim);
    expect(await numbers(kim)).toEqual({ t1: 1, "of-sam": 2, "of-kim": 3 });
    await sync(sam);
    expect(await numbers(sam)).toEqual(await numbers(kim));
  });
});
