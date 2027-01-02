/**
 * Entries that belong together and numbered entries (STA-679) through the app
 * client. Each case runs against the stand-in's own rules, and against the cloud's
 * own code behind the same stand-in, so an app's tests see what the cloud does.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakeSharedData,
  type FakeSharedData,
} from "../../../testkit/src/fake-shared-data.js";
import {
  createFakeSharedEntries,
  type FakeSharedEntries,
} from "../../../testkit/src/fake-shared-entries.js";
import {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listSharedEntries,
} from "../../src/shared-data.js";

const id = { name: "id", type: "text", primaryKey: true, notNull: true } as const;
const TABLES = [
  {
    name: "tasks",
    changeBy: "everyone",
    numberedBy: "number",
    columns: [id, { name: "title", type: "text" }, { name: "number", type: "integer" }],
  },
  {
    name: "comments",
    changeBy: "author",
    belongsTo: [{ table: "tasks", field: "task_id" }],
    columns: [id, { name: "task_id", type: "text" }],
  },
] as const;
const SAM = "11111111-1111-4111-8111-111111111111";
const KIM = "22222222-2222-4222-8222-222222222222";

let fromCloud: FakeSharedEntries;
beforeAll(async () => {
  fromCloud = await createFakeSharedEntries();
});
afterAll(() => fromCloud.close());

describe.each(["the stand-in's rules", "the cloud's code"])("through %s", (by) => {
  let app = "";
  let apps = 0;
  let cloud: FakeSharedData;
  beforeEach(async () => {
    app = `planner${(apps += 1)}`;
    const own = by === "the cloud's code";
    if (own) await fromCloud.install(app, TABLES);
    cloud = createFakeSharedData({
      appId: app,
      tables: TABLES,
      people: [
        { id: SAM, name: "Sam", mayUseApp: true, admin: false },
        { id: KIM, name: "Kim", mayUseApp: true, admin: false },
      ],
      ...(own ? { entries: fromCloud } : {}),
    });
    vi.stubGlobal("fetch", cloud.fetch);
    vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "cloud");
    for (const task of ["t1", "t2"]) {
      expect((await addSharedEntry(app, "tasks", { id: task }, as(SAM))).ok).toBe(true);
    }
    for (const [comment, task_id] of Object.entries({ c1: "t1", c2: "t2", c3: "t9" })) {
      expect((await addSharedEntry(app, "comments", { id: comment, task_id }, as(KIM))).ok).toBe(
        true,
      );
    }
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    cloud.close();
  });

  const as = (person: string) => ({ userToken: cloud.tokenOf(person), creds: cloud.creds });
  async function entries(table: string) {
    const order = [{ col: "id" }];
    const listed = await listSharedEntries(app, table, as(SAM), { order });
    if (!listed.ok) throw new Error(JSON.stringify(listed));
    return listed.value.entries;
  }
  const ids = async (table: string) => (await entries(table)).map((entry) => entry["id"]);
  const numbers = async () =>
    Object.fromEntries((await entries("tasks")).map((entry) => [entry["id"], entry["number"]]));

  it("the comments go with their task, also the ones of another person", async () => {
    expect((await deleteSharedEntry(app, "tasks", { id: "t1" }, as(SAM))).ok).toBe(true);
    expect([await ids("tasks"), await ids("comments")]).toEqual([["t2"], ["c2", "c3"]]);
  });

  it("a comment on a deleted task is refused", async () => {
    await deleteSharedEntry(app, "tasks", { id: "t1" }, as(SAM));
    const refused = { ok: false, reason: "parent-deleted", status: 409 };
    const late = { id: "c9", task_id: "t1" };
    expect(await addSharedEntry(app, "comments", late, as(KIM))).toMatchObject(refused);
    expect(
      await changeSharedEntry(app, "comments", { id: "c2" }, { task_id: "t1" }, as(KIM)),
    ).toMatchObject(refused);
    expect(await ids("comments")).toEqual(["c2", "c3"]);
  });

  it("each task gets the next number and keeps it, whatever the app sends", async () => {
    await deleteSharedEntry(app, "tasks", { id: "t2" }, as(SAM));
    await addSharedEntry(app, "tasks", { id: "t3", number: 9 }, as(KIM));
    await changeSharedEntry(app, "tasks", { id: "t1" }, { title: "New", number: 7 }, as(KIM));
    expect(await numbers()).toEqual({ t1: 1, t3: 3 });
  });
});
