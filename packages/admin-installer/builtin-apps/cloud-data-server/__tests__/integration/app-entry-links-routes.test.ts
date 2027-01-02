/**
 * Entries of a group that belong to another entry, and numbers from Starkeep
 * (STA-679), through whole requests to a cloud in this process.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { addSharedEntry } from "@starkeep/app-client";
import { openLocalCloud, type Answer, type LocalCloud } from "../local-cloud.js";

const APP = "league";
const id = (n: number) => `set-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [TRIP, GARDEN] = [id(1), id(2)];

const column = (name: string, type: "text" | "integer" = "text", primaryKey = false) =>
  ({ name, type, notNull: primaryKey, primaryKey }) as const;
const table = (
  name: string,
  fields: AppSharedTable["columns"],
  rest: Partial<AppSharedTable> = {},
): AppSharedTable => ({
  name,
  columns: [column("id", "text", true), column("title"), ...fields],
  indexes: [],
  changeBy: "everyone",
  in: "groups",
  ...rest,
});
const number = column("number", "integer");
/** The field `after` names another task, and the app declares nothing about it. */
const TASKS = table("tasks", [column("after"), number], { numberedBy: "number" });
const SHARED = [
  TASKS,
  table("comments", [column("task_id")], {
    changeBy: "author",
    belongsTo: [{ table: "tasks", field: "task_id" }],
  }),
  table("votes", [column("task_id")]),
];

type Person = "olga" | "will";
let cloud: LocalCloud<Person>;

beforeAll(async () => {
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  cloud = await openLocalCloud<Person>(
    { [APP]: { shared: SHARED } },
    { olga: { name: "Olga" }, will: { name: "Will" } },
  );
});
afterAll(() => cloud.close());

const ask = (who: Person, method: string, path: string, body?: unknown) =>
  cloud.ask(who, APP, method, `/app-data/sets${path}`, body);
const add = (who: Person, group: string, name: string, row: Record<string, unknown>) =>
  ask(who, "POST", `/${group}/db/${name}`, { row });
const patch = (who: Person, name: string, key: string, values: Record<string, unknown>) =>
  ask(who, "PATCH", `/${TRIP}/db/${name}`, { where: { id: key }, patch: values });
const remove = (who: Person, name: string, key: string) =>
  ask(who, "DELETE", `/${TRIP}/db/${name}`, { where: { id: key } });
const rows = async (who: Person, name: string, group = TRIP) => {
  const { status, body } = await ask(who, "GET", `/${group}/db/${name}`);
  expect(status).toBe(200);
  return body["rows"] as Record<string, unknown>[];
};
const ids = async (who: Person, name: string, group = TRIP) =>
  (await rows(who, name, group)).map((row) => row["id"]).sort();
const numbers = async (group = TRIP) =>
  Object.fromEntries((await rows("will", "tasks", group)).map((row) => [row["id"], row["number"]]));
const done = (answer: Answer) =>
  expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });

/** Olga owns two groups, where Will writes. */
beforeEach(async () => {
  await cloud.reset();
  for (const group of [TRIP, GARDEN]) {
    done(await ask("olga", "POST", "/groups", { id: group }));
    done(await ask("olga", "PUT", `/${group}/members/will`, { can: "write" }));
  }
});

describe("the deletion of a task", () => {
  beforeEach(async () => {
    for (const key of ["t1", "t2"]) done(await add("olga", TRIP, "tasks", { id: key }));
    done(await add("olga", TRIP, "comments", { id: "c1", task_id: "t1" }));
    done(await add("will", TRIP, "comments", { id: "c2", task_id: "t1" }));
  });

  it("takes the comments of other people along (APP-DATA-1280)", async () => {
    expect((await remove("will", "comments", "c1")).status).toBe(403);
    done(await remove("will", "tasks", "t1"));
    for (const who of ["olga", "will"] as const) {
      expect(await ids(who, "tasks")).toEqual(["t2"]);
      expect(await ids(who, "comments")).toEqual([]);
    }
  });

  it.each([
    ["a comment on another task", TRIP, "comments", { task_id: "t2" }],
    ["a task that names the deleted one", TRIP, "tasks", { after: "t1" }],
    ["an entry of a table without a declaration", TRIP, "votes", { task_id: "t1" }],
    ["a comment in another group", GARDEN, "comments", { task_id: "t1" }],
  ])("leaves %s as it was (APP-DATA-1287)", async (_name, group, name, row) => {
    done(await add("olga", GARDEN, "tasks", { id: "t1" }));
    done(await add("olga", group, name, { id: "other", title: "Stays", ...row }));
    const other = async () =>
      (await rows("olga", name, group)).filter((entry) => entry["id"] === "other");
    const before = await other();
    expect(before).toHaveLength(1);
    done(await remove("will", "tasks", "t1"));
    expect(await ids("olga", "comments")).not.toContain("c1");
    expect(await ids("olga", "comments")).not.toContain("c2");
    expect(await other()).toEqual(before);
  });

  it.each([
    ["adds a new comment", () => add("will", TRIP, "comments", { id: "c9", task_id: "t1" })],
    ["adds an earlier one again", () => add("will", TRIP, "comments", { id: "c2", task_id: "t1" })],
    ["moves one from another task", () => patch("will", "comments", "c3", { task_id: "t1" })],
  ])("refuses a person who %s (APP-DATA-1283)", async (_name, attempt) => {
    done(await add("will", TRIP, "comments", { id: "c3", task_id: "t2" }));
    done(await remove("olga", "tasks", "t1"));
    expect(await attempt()).toMatchObject({ status: 409, body: { code: "parent-deleted" } });
    expect((await rows("olga", "comments")).map((row) => row["task_id"])).toEqual(["t2"]);
  });

  it("gives the app's server the reason (APP-DATA-1283)", async () => {
    done(await remove("olga", "tasks", "t1"));
    const caller = { ...cloud.caller("will", APP), group: TRIP };
    await expect(
      addSharedEntry(APP, "comments", { id: "c9", task_id: "t1" }, caller),
    ).resolves.toMatchObject({ ok: false, reason: "parent-deleted", status: 409 });
  });

  it("stays without the comments when the task comes back (APP-DATA-1289)", async () => {
    done(await remove("will", "tasks", "t1"));
    done(await add("olga", TRIP, "tasks", { id: "t1" }));
    expect(await ids("will", "tasks")).toEqual(["t1", "t2"]);
    expect(await ids("will", "comments")).toEqual([]);
    done(await add("will", TRIP, "comments", { id: "c9", task_id: "t1" }));
    expect(await ids("olga", "comments")).toEqual(["c9"]);
  });

  it("takes nothing along after a version of the app without the declaration", async () => {
    await cloud.install(APP, {
      shared: SHARED.map(({ belongsTo: _links, ...without }) => without),
    });
    done(await remove("will", "tasks", "t1"));
    expect(await ids("olga", "comments")).toEqual(["c1", "c2"]);
  });
});

describe("the numbers of tasks (APP-DATA-1288)", () => {
  beforeEach(async () => {
    for (const key of ["a", "b", "c"]) done(await add("olga", TRIP, "tasks", { id: key }));
    expect(await numbers()).toEqual({ a: 1, b: 2, c: 3 });
  });

  it("count on, whatever number the app sends", async () => {
    done(await add("will", TRIP, "tasks", { id: "d", number: 9 }));
    done(await patch("will", "tasks", "b", { title: "New", number: 7 }));
    expect(await numbers()).toEqual({ a: 1, b: 2, c: 3, d: 4 });
    expect(await rows("olga", "tasks")).toContainEqual(
      expect.objectContaining({ id: "b", title: "New" }),
    );
  });

  it("never come twice after a deletion, and return with their task", async () => {
    done(await remove("will", "tasks", "c"));
    done(await add("will", TRIP, "tasks", { id: "d" }));
    expect(await numbers()).toEqual({ a: 1, b: 2, d: 4 });
    done(await add("will", TRIP, "tasks", { id: "c" }));
    expect(await numbers()).toEqual({ a: 1, b: 2, c: 3, d: 4 });
  });

  it("stay the same when the app sends a task twice", async () => {
    for (let i = 0; i < 2; i += 1) done(await add("will", TRIP, "tasks", { id: "d" }));
    expect(await numbers()).toEqual({ a: 1, b: 2, c: 3, d: 4 });
  });

  it("start at 1 in another group", async () => {
    done(await add("will", GARDEN, "tasks", { id: "a" }));
    expect(await numbers(GARDEN)).toEqual({ a: 1 });
  });

  it("go to a task from before the declaration with its next change", async () => {
    await cloud.database.query(
      `UPDATE app_data.league___starkeep_group_tasks SET number = NULL WHERE id = 'a'`,
    );
    done(await patch("will", "tasks", "a", { title: "New" }));
    expect(await numbers()).toEqual({ a: 4, b: 2, c: 3 });
  });
});
