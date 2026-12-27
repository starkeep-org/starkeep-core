import { describe, expect, it } from "vitest";
import { tableChangeProblems, updateProblems, type StoredTable } from "../src/table-changes.js";

const ID = { name: "id", type: "text", notNull: true, primaryKey: true };
const TITLE = { name: "title", type: "text" };
const table = (name: string, ...columns: object[]) => ({ name, columns: [ID, ...columns] });
const app = (personal: object[], shared: object[] = []) =>
  ({
    id: "todo",
    name: "Todo",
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

  it("refuses another required mark, and an update without a required field", () => {
    const required = { ...TITLE, notNull: true };
    expect(change(table("tasks", TITLE), table("tasks", required))).toEqual([
      'Todo cannot make "title" in "tasks" required, because an entry that exists may have no value. Keep the field optional.',
    ]);
    expect(change(table("tasks", required), table("tasks", TITLE))).toEqual([
      'Todo cannot make "title" in "tasks" optional, because the table still refuses an entry without a value. Keep the field required.',
    ]);
    expect(change(table("tasks", required), table("tasks"))).toEqual([
      'Todo cannot leave out the required field "title" of "tasks", because the table still refuses an entry without a value. Keep the field.',
    ]);
  });

  it("refuses a table that turns from personal to shared or back", () => {
    const tasks = table("tasks", TITLE);
    expect(updateProblems(app([tasks]), app([], [tasks]))).toEqual([
      'Todo cannot turn "tasks" from a personal table into a shared one. Add a new table instead.',
    ]);
    expect(updateProblems(app([], [tasks]), app([tasks]))).toEqual([
      'Todo cannot turn "tasks" from a shared table into a personal one. Add a new table instead.',
    ]);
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
