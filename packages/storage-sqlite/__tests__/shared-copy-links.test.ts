/**
 * Entries that belong together, in the copy of a browser (STA-679): what a person
 * sees after a deletion, and what the copy refuses.
 */
import { COPY_WAITING_COLUMN } from "@starkeep/protocol-primitives";
import {
  queryParamsFrom,
  type DeclaredSharedTable,
  type QueryOutcome,
} from "@starkeep/common-data-api";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { beforeEach, describe, expect, it } from "vitest";
import { dropSharedCopies } from "../src/index.js";
import {
  APP,
  entriesOf,
  installShared,
  openCopy,
  openStore,
  sharedTable,
  storedRow,
} from "./helpers/shared-copy.js";

const ANNA = { personId: "anna", mayWrite: true, mayDeleteAny: false };
const withFields = (
  table: DeclaredSharedTable,
  rest: Partial<DeclaredSharedTable>,
  ...fields: DeclaredSharedTable["columns"]
): DeclaredSharedTable => ({ ...table, ...rest, columns: [...table.columns, ...fields] });
const text = (name: string) => ({ name, type: "text" }) as const;
const TASKS = withFields(
  sharedTable("tasks", "everyone", true),
  { numberedBy: "number" },
  { name: "number", type: "integer" },
);
const COMMENTS = withFields(
  sharedTable("comments", "author", true),
  { belongsTo: [{ table: "tasks", field: "task_id" }] },
  text("task_id"),
);
const LINKS = withFields(
  sharedTable("links", "everyone", true),
  {
    belongsTo: [
      { table: "tasks", field: "from_id" },
      { table: "tasks", field: "to_id" },
    ],
  },
  text("from_id"),
  text("to_id"),
);

let db: RawDatabase;
let entries: ReturnType<typeof entriesOf>;
beforeEach(async () => {
  db = openStore();
  installShared(db, [TASKS, COMMENTS, LINKS]);
  openCopy(db, "anna");
  entries = entriesOf(db, ANNA);
  for (const id of ["t1", "t2"]) await entries.insertRow("tasks", { id, title: id });
  for (const [id, task_id] of [
    ["c1", "t1"],
    ["c2", "t1"],
    ["c3", "t2"],
    ["c4", "t9"],
    ["c5", null],
  ]) {
    await entries.insertRow("comments", { id, title: "c", task_id });
  }
});

const query = async (table: string, params: Record<string, unknown> = {}) => {
  const search = new URLSearchParams(
    Object.entries(params).map(([name, value]) => [
      name,
      typeof value === "string" ? value : JSON.stringify(value),
    ]),
  );
  return (await entries.query(table, queryParamsFrom(search))) as QueryOutcome & {
    rows: Record<string, unknown>[];
  };
};
const ids = async (table: string, params: Record<string, unknown> = {}) =>
  (await query(table, { order: "id.asc", ...params })).rows.map((row) => row["id"]);
const views = () =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name")
    .all()
    .map((row) => (row as { name: string }).name);

describe("a deletion in the copy", () => {
  it("hides what belongs to the entry, as one waiting change (APP-DATA-1286)", async () => {
    const waitingBefore = storedRow(db, "comments", "c1")![COPY_WAITING_COLUMN];
    await entries.deleteRow("tasks", { id: "t1" });
    expect(await ids("tasks")).toEqual(["t2"]);
    expect(await ids("comments")).toEqual(["c3", "c4", "c5"]);
    expect(storedRow(db, "comments", "c1")).toMatchObject({
      deleted_at: null,
      [COPY_WAITING_COLUMN]: waitingBefore,
    });
  });

  it("hides them from sums, joins and subqueries too", async () => {
    await entries.insertRow("comments", { id: "t2", title: "c", task_id: "t1" });
    const count = { aggregate: { n: { fn: "count" } } };
    const inComments = { where: { id: { in: { table: "comments", select: "comments.id" } } } };
    const joined = {
      select: "id,comments.title",
      join: [
        { table: "comments", kind: "inner", on: { "comments.id": { eq: { col: "tasks.id" } } } },
      ],
    };
    expect(await query("comments", count)).toMatchObject({ groups: [{ n: 6 }] });
    expect(await ids("tasks", inComments)).toEqual(["t2"]);
    expect(await ids("tasks", joined)).toEqual(["t2"]);

    await entries.deleteRow("tasks", { id: "t1" });
    expect(await query("comments", count)).toMatchObject({ groups: [{ n: 3 }] });
    expect(await ids("tasks", inComments)).toEqual([]);
    expect(await ids("tasks", joined)).toEqual([]);
  });

  it("hides an entry that names the deleted one in either of two fields", async () => {
    for (const [id, from_id, to_id] of [
      ["l1", "t1", "t2"],
      ["l2", "t2", "t1"],
      ["l3", "t2", "t2"],
    ]) {
      await entries.insertRow("links", { id, title: "l", from_id, to_id });
    }
    await entries.deleteRow("tasks", { id: "t1" });
    expect(await ids("links")).toEqual(["l3"]);
  });
});

describe("the copy", () => {
  it("refuses what belongs to an entry that it holds as deleted", async () => {
    await entries.deleteRow("tasks", { id: "t1" });
    const refused = expect.objectContaining({ code: "parent-deleted" }) as Error;
    const row = { id: "c9", title: "c", task_id: "t1" };
    await expect(entries.insertRow("comments", row)).rejects.toEqual(refused);
    await expect(entries.updateRow("comments", { id: "c3" }, { task_id: "t1" })).rejects.toEqual(
      refused,
    );
    expect(storedRow(db, "comments", "c9")).toBeUndefined();
    expect(await ids("comments")).toEqual(["c3", "c4", "c5"]);
  });

  it("refuses a new entry whose key names an entry that it holds as deleted", async () => {
    const field = (name: string) => ({ ...text(name), primaryKey: true, notNull: true });
    const relations: DeclaredSharedTable = {
      ...LINKS,
      name: "relations",
      columns: [field("from_id"), field("to_id")],
    };
    installShared(db, [TASKS, COMMENTS, LINKS, relations]);
    openCopy(db, "anna");
    entries = entriesOf(db, ANNA);
    await entries.deleteRow("tasks", { id: "t1" });
    await expect(
      entries.insertRow("relations", { from_id: "t2", to_id: "t1" }),
    ).rejects.toMatchObject({ code: "parent-deleted" });
    await entries.insertRow("relations", { from_id: "t2", to_id: "t9" });
    expect((await query("relations")).rows).toMatchObject([{ from_id: "t2", to_id: "t9" }]);
  });

  it("takes no number from the app", async () => {
    await entries.insertRow("tasks", { id: "t3", title: "t", number: 9 });
    await entries.updateRow("tasks", { id: "t3" }, { number: 8 });
    const row = storedRow(db, "tasks", "t3")!;
    expect(row["number"]).toBeNull();
    expect(String(row[COPY_WAITING_COLUMN])).not.toContain("number");
  });

  it("shows a field that an update of the app adds", async () => {
    const more = withFields(COMMENTS, {}, text("mood"));
    installShared(db, [TASKS, more, LINKS]);
    openCopy(db, "anna");
    await entries.updateRow("comments", { id: "c3" }, { mood: "glad" });
    const { rows } = await query("comments", { where: { id: "c3" } });
    expect(rows[0]).toMatchObject({ id: "c3", mood: "glad" });
  });

  it("asks the cloud about a table that an update has just marked, also behind its view", async () => {
    installShared(db, [TASKS]);
    openCopy(db, "anna");
    installShared(db, [TASKS, COMMENTS]);
    expect(views()).toHaveLength(1);
    await expect(query("comments")).rejects.toThrow("not-loaded");
    const withComment = { where: { id: { in: { table: "comments", select: "comments.id" } } } };
    await expect(query("tasks", withComment)).rejects.toThrow("not-loaded");
    expect(await ids("tasks")).toEqual(["t1", "t2"]);
    await entries.deleteRow("tasks", { id: "t1" });
    expect(await ids("tasks")).toEqual(["t2"]);
    openCopy(db, "anna");
    expect(await ids("comments")).toEqual(["c3", "c4", "c5"]);
  });

  it("shows everything again after a version of the app without the declaration", async () => {
    await entries.deleteRow("tasks", { id: "t1" });
    installShared(db, [TASKS, { ...COMMENTS, belongsTo: undefined }, LINKS]);
    openCopy(db, "anna");
    expect(await ids("comments")).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    expect(views()).toHaveLength(1);
  });

  it("writes no view again that is as it has to be", () => {
    const version = () => db.prepare("PRAGMA schema_version").get();
    const before = version();
    installShared(db, [TASKS, COMMENTS, LINKS]);
    expect(version()).toEqual(before);
    installShared(db, [TASKS, { ...COMMENTS, belongsTo: undefined }, LINKS]);
    expect(version()).not.toEqual(before);
  });

  it("removes its views with its tables", () => {
    expect(views()).toHaveLength(2);
    dropSharedCopies(db, APP);
    expect(views()).toEqual([]);
  });
});
