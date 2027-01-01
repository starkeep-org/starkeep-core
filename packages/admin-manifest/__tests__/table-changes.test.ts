import { describe, expect, it } from "vitest";
import { tableChangeProblems, updateProblems, type StoredTable } from "../src/table-changes.js";

const ID = { name: "id", type: "text", notNull: true, primaryKey: true };
const TITLE = { name: "title", type: "text" };
const table = (name: string, ...columns: object[]) => ({ name, columns: [ID, ...columns] });
const app = (personal: object[], shared: object[] = [], version?: string) =>
  ({
    id: "todo",
    name: "Todo",
    version,
    infraRequirements: {
      appSpecificSyncable: { tables: personal },
      appSharedData: { tables: shared },
    },
  }) as never;
const change = (from: object, to: object) => updateProblems(app([from]), app([to]));

describe("what a table can follow", () => {
  it("takes a new optional field, a new table, and a field or a table that is left out", () => {
    const color = { name: "color", type: "text", notNull: false };
    const next = app([table("tasks", TITLE, { name: "due", type: "timestamp" }), table("lists")]);
    expect(updateProblems(app([table("tasks", TITLE, color), table("old")]), next)).toEqual([]);
    expect(updateProblems(next, next)).toEqual([]);
    expect(updateProblems({}, next)).toEqual([]);
  });

  it("[APP-LIFE-751] names a field with another type, and a table with another key", () => {
    expect(change(table("tasks", TITLE), table("tasks", { ...TITLE, type: "integer" }))).toEqual([
      'Todo cannot change the type of "title" in "tasks" from text to integer. Add a new field instead.',
    ]);
    const byTitle = { ...TITLE, notNull: true, primaryKey: true };
    const key = 'Todo cannot change the key of "tasks". Add a new table instead.';
    expect(change(table("tasks", TITLE), table("tasks", byTitle))).toEqual([key]);
    expect(change(table("tasks", byTitle), table("tasks"))).toEqual([key]);
  });

  it("[APP-LIFE-640] keeps whose entries a table holds: one person's, all users' or a group's", () => {
    const tasks = table("tasks", TITLE);
    const kinds = {
      "a personal table": app([tasks]),
      "a shared table of all users": app([], [tasks]),
      "a shared table with groups": app([], [{ ...tasks, in: "groups" }]),
    };
    for (const [from, before] of Object.entries(kinds)) {
      for (const [to, after] of Object.entries(kinds)) {
        expect(updateProblems(before, after), `${from} into ${to}`).toEqual(
          from === to
            ? []
            : [`Todo cannot turn "tasks" from ${from} into ${to}. Add a new table instead.`],
        );
      }
    }
  });

  it("reads one key in another order as the same key", () => {
    const by = { name: "list", type: "text", notNull: true, primaryKey: true };
    expect(
      change({ name: "tasks", columns: [ID, by] }, { name: "tasks", columns: [by, ID] }),
    ).toEqual([]);
  });

  it("[APP-LIFE-753] refuses a new required field, and says to make it optional", () => {
    const priority = { name: "priority", type: "integer", notNull: true };
    expect(change(table("tasks", TITLE), table("tasks", TITLE, priority))).toEqual([
      'Todo cannot add the required field "priority" to "tasks", because the entries that exist have no value. Make the field optional.',
    ]);
  });

  it("[APP-LIFE-755] refuses a later version without a field, and takes a step back", () => {
    const color = { name: "color", type: "text" };
    const from = (version: string) => app([table("tasks", TITLE, color)], [], version);
    const to = (version: string) => app([table("tasks", TITLE)], [], version);
    const refusal =
      'Todo cannot leave out the field "color" of "tasks", because a new device could not store the entries that have a value in it. Keep the field in the manifest.';
    for (const [installed, next] of [
      ["1.0.0", "1.0.1"],
      ["1.9.0", "1.10.0"],
      ["v9", "v10"],
      ["v1.0.0", "1.0.1"],
      ["1.0.0", "v1.0.1"],
      ["v1.0.0-beta", "1.0.0"],
      ["1.0.0+9", "1.0.0+10"],
      ["1.0.0-beta", "1.0.0"],
      ["1.0.0-beta.2", "1.0.0-beta.10"],
      ["1.0.0", "1.0.1-beta"],
      ["2026-12-27", "2026-12-28"],
    ] as const) {
      expect(updateProblems(from(installed), to(next)), next).toEqual([refusal]);
      expect(updateProblems(from(next), to(installed)), installed).toEqual([]);
      expect(updateProblems(from(next), to(next)), next).toEqual([]);
    }
    // Data that an uninstall kept names no version.
    const stored = [{ ...table("tasks", TITLE, color), shared: false }] as never;
    expect(tableChangeProblems(stored, to("2.0.0"))).toEqual([]);
  });

  it("refuses another required mark, also of a field that a step back leaves out", () => {
    const required = { ...TITLE, notNull: true };
    const refusal =
      'Todo must declare "title" in "tasks" as before, because the table cannot change whether an entry needs a value.';
    expect(change(table("tasks", TITLE), table("tasks", required))).toEqual([refusal]);
    expect(change(table("tasks", required), table("tasks", TITLE))).toEqual([refusal]);
    expect(change(table("tasks", required), table("tasks"))).toEqual([refusal]);
  });

  it.each(["user_id", "node_id"])(
    "refuses the new field %s, which would lose its values",
    (name) => {
      const field = { name, type: "text" };
      expect(change(table("tasks", TITLE), table("tasks", TITLE, field))).toEqual([
        `Todo cannot add the field "${name}" to "tasks", because Starkeep keeps a value of its own under this name. Choose another name.`,
      ]);
      expect(change(table("tasks", field), table("tasks", field, TITLE))).toEqual([]);
      expect(change({ name: "lists", columns: [ID] }, table("tasks", field))).toEqual([]);
    },
  );

  it("refuses a table that turns from personal to shared or back", () => {
    const tasks = table("tasks", TITLE);
    expect(updateProblems(app([tasks]), app([], [tasks]))).toEqual([
      'Todo cannot turn "tasks" from a personal table into a shared table of all users. Add a new table instead.',
    ]);
    expect(updateProblems(app([], [tasks]), app([tasks]))).toEqual([
      'Todo cannot turn "tasks" from a shared table of all users into a personal table. Add a new table instead.',
    ]);
  });

  it("lets Starkeep number a new field alone, and for as long as the field exists (APP-LIFE-1292)", () => {
    const NUMBER = { name: "number", type: "integer" };
    const plain = table("tasks", TITLE, NUMBER);
    const numbered = { ...plain, numberedBy: "number" };
    const next = (shared: object) => app([], [shared], "2.0.0");
    const before = (shared: object) => app([], [shared], "1.0.0");
    expect(updateProblems(before(table("tasks", TITLE)), next(numbered))).toEqual([]);
    expect(updateProblems(before(numbered), next(numbered))).toEqual([]);
    expect(updateProblems({}, next(numbered))).toEqual([]);
    const exists =
      'Todo cannot name "number" in "tasks" for the numbers of Starkeep, because the field exists already and can hold one number twice. Add a new field instead.';
    expect(updateProblems(before(plain), next(numbered))).toEqual([exists]);
    const keep =
      'Todo must keep "numberedBy": "number" in "tasks", because Starkeep has numbered the entries in this field.';
    expect(updateProblems(before(numbered), next(plain))).toEqual([keep]);

    // A version without the field left it in the table.
    const kept = { name: "number", types: ["integer"] };
    const stored = { ...table("tasks", TITLE), shared: true, kept: [kept] } as StoredTable;
    const numberedOnce = { ...stored, numbered: ["number"] };
    expect(tableChangeProblems([stored], next(numbered))).toEqual([exists]);
    expect(tableChangeProblems([numberedOnce], next(numbered))).toEqual([]);
    expect(tableChangeProblems([numberedOnce], next(plain))).toEqual([keep]);
    expect(tableChangeProblems([numberedOnce], next(table("tasks", TITLE)))).toEqual([]);
  });

  it("lets a declaration of entries that belong together come and go", () => {
    const comments = table("comments", { name: "task_id", type: "text" });
    const linked = { ...comments, belongsTo: [{ table: "tasks", field: "task_id" }] };
    const of = (shared: object) => app([], [table("tasks", TITLE), shared]);
    expect(updateProblems(of(comments), of(linked))).toEqual([]);
    expect(updateProblems(of(linked), of(comments))).toEqual([]);
  });

  it("holds a field that comes back to the type of its kept values", () => {
    const stored: StoredTable[] = [
      { ...table("tasks"), shared: false, kept: [{ name: "color", types: ["text", "timestamp"] }] },
    ] as never;
    const next = (type: string) => app([table("tasks", { name: "color", type })]);
    expect(tableChangeProblems(stored, next("text"))).toEqual([]);
    expect(tableChangeProblems(stored, next("real"))).toEqual([
      'Todo cannot change the type of "color" in "tasks" from text to real. Add a new field instead.',
    ]);
  });
});
