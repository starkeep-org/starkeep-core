/**
 * An app's table that gains a field with a new version of the app, on a
 * computer, on a phone and in a browser's offline copy, which all call
 * `registerAppSyncableNamespace`.
 */
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { FIELD_HLCS_COLUMN, createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import { MissingFieldError } from "@starkeep/storage-adapter";
import type { AppSyncableRowEntry } from "@starkeep/common-data-api";
import { initializeLocalSchema, tableColumns } from "../src/schema/bootstrap.js";
import {
  SqliteAppSyncableNamespaceStore,
  appSyncableTableName,
} from "../src/app-syncable/namespace.js";
import { SqliteAppSyncableApplier } from "../src/app-syncable/apply.js";
import {
  createAppSyncableTables,
  type SyncableTableDeclaration,
} from "../src/app-syncable/tables.js";
import { registerAppSyncableNamespace } from "../src/app-syncable/register.js";

const TASKS = appSyncableTableName("todo", "tasks");
const at = (s: number, nodeId = "kim") => serializeHLC({ wallTime: s, counter: 0, nodeId });
const id = { name: "id", type: "text", primaryKey: true, notNull: true } as const;
const text = (name: string) => ({ name, type: "text" }) as const;

const V1: SyncableTableDeclaration = { name: "tasks", columns: [id, text("title")] };
const V2: SyncableTableDeclaration = {
  name: "tasks",
  columns: [id, text("title"), text("due"), { name: "urgent", type: "boolean" }],
  indexes: [{ columns: ["title", "due"] }],
};

function setUp(first = V1) {
  const db = new DatabaseSync(":memory:");
  initializeLocalSchema(db);
  const update = (table: SyncableTableDeclaration) =>
    registerAppSyncableNamespace(db, "todo", { tables: [table] });
  update(first);
  const namespaces = new SqliteAppSyncableNamespaceStore(db);
  const applier = new SqliteAppSyncableApplier(db, namespaces);
  return {
    db,
    update,
    applier,
    info: () => namespaces.get("todo")!.tables[0]!,
    row: () => ({ ...(db.prepare(`SELECT * FROM ${TASKS}`).get() as Record<string, unknown>) }),
  };
}

const arriving = (
  s: number,
  fields: Record<string, unknown>,
  fieldHlcs?: string,
): AppSyncableRowEntry => ({
  timestamp: { wallTime: s, counter: 0, nodeId: "sam" },
  appId: "todo",
  table: "tasks",
  op: "insert",
  row: { id: "1", ...fields, updated_at: at(s, "sam"), node_id: "sam", deleted_at: null },
  ...(fieldHlcs ? { fieldHlcs } : {}),
});
const merge = { clock: createHLCClock({ nodeId: "kim", wallClockFunction: () => 1000 }) };

describe("a table that exists and a version with new fields", () => {
  it("gains the fields and the index, and keeps its rows", () => {
    const { db, update, info, row } = setUp();
    db.exec(`INSERT INTO ${TASKS} VALUES ('1', 'Buy milk', '${at(1)}', 'kim', NULL, NULL)`);
    update(V2);
    expect(row()).toEqual({
      id: "1",
      title: "Buy milk",
      updated_at: at(1),
      node_id: "kim",
      deleted_at: null,
      [FIELD_HLCS_COLUMN]: null,
      due: null,
      urgent: null,
    });
    expect(info().added).toEqual(["due", "urgent"]);
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${TASKS} WHERE title = 'x' AND due > 'y'`)
      .all();
    expect(JSON.stringify(plan)).toContain("title=? AND due>?");
  });

  it("gives a new boolean field the values of a new table", () => {
    const { db, update } = setUp();
    update(V2);
    const insert = (urgent: number) =>
      db.exec(
        `INSERT INTO ${TASKS} (id, updated_at, node_id, urgent) VALUES ('${urgent}', 'x', 'kim', ${urgent})`,
      );
    insert(1);
    expect(() => insert(2)).toThrow(/CHECK/);
  });

  it("lists no later field for a new table, and changes nothing when it opens again", () => {
    const { db, update, info } = setUp(V2);
    const before = tableColumns(db, TASKS);
    update(V2);
    expect(tableColumns(db, TASKS)).toEqual(before);
    expect("added" in info()).toBe(false);
  });

  it("keeps the field and the list over a step back, and finds the values again", () => {
    const { db, update, info } = setUp();
    update(V2);
    db.exec(`INSERT INTO ${TASKS} (id, updated_at, node_id, due) VALUES ('1','x','kim','Friday')`);
    update(V1);
    expect(info()).toMatchObject({ added: ["due", "urgent"] });
    expect(info().columns.map((c) => c.name)).not.toContain("due");
    update(V2);
    expect(db.prepare(`SELECT due FROM ${TASKS}`).get()).toEqual({ due: "Friday" });
  });

  it("registers the later field together with its column, also when the update stops there", () => {
    const { db, info } = setUp();
    // The step of the installer that comes before the one that registers the tables.
    createAppSyncableTables(db, "todo", [V2]);
    expect(info().added).toEqual(["due", "urgent"]);
    expect(info().columns.map((c) => c.name)).not.toContain("due");
  });

  it("changes nothing when one of the statements fails", () => {
    const { db, update, info } = setUp();
    const failing = new Proxy(db, {
      get(target, property) {
        if (property === "exec")
          return (sql: string) => {
            if (/add column "?urgent/i.test(sql)) throw new Error("disk is full");
            target.exec(sql);
          };
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(() => createAppSyncableTables(failing, "todo", [V2])).toThrow("disk is full");
    expect(tableColumns(db, TASKS)).not.toContain("due");
    expect(info().added).toBeUndefined();
    update(V2);
    expect(info().added).toEqual(["due", "urgent"]);
  });

  it("adds a required field as an optional one, because a copy never refuses to open", () => {
    const { db, update } = setUp();
    db.exec(`INSERT INTO ${TASKS} VALUES ('1', 'Buy milk', '${at(1)}', 'kim', NULL, NULL)`);
    update({ name: "tasks", columns: [...V1.columns, { ...text("priority"), notNull: true }] });
    expect(tableColumns(db, TASKS)).toContain("priority");
  });

  it("forgets a time that an older platform recorded for a value it dropped", () => {
    const { db, update, row } = setUp();
    const hlcs = { at: at(5), rest: at(5), fields: { due: at(3), title: at(4) } };
    db.prepare(`INSERT INTO ${TASKS} VALUES ('1', 'Buy milk', ?, 'kim', NULL, ?)`).run(
      at(5),
      JSON.stringify(hlcs),
    );
    db.prepare(`INSERT INTO ${TASKS} VALUES ('2', 'x', ?, 'kim', NULL, 'not json')`).run(at(5));
    update(V2);
    expect(JSON.parse(row()[FIELD_HLCS_COLUMN] as string)).toEqual({
      ...hlcs,
      fields: { title: at(4) },
    });
  });
});

describe("a row from another version of the app", () => {
  it("waits with a value for a field that the table lacks, and lands after the update", () => {
    const { db, applier, update, row } = setUp();
    const entry = arriving(5, { title: "Call Alex", due: "Friday" });
    for (const how of [undefined, merge]) {
      expect(() => applier.apply(entry, undefined, how)).toThrow(MissingFieldError);
    }
    expect(db.prepare(`SELECT id FROM ${TASKS}`).all()).toEqual([]);
    update(V2);
    applier.apply(entry, undefined, merge);
    expect(row()).toMatchObject({ title: "Call Alex", due: "Friday" });
  });

  it("keeps the earlier state of a row whose newer version waits", () => {
    const { applier, row } = setUp();
    applier.apply(arriving(5, { title: "Buy milk" }), undefined, merge);
    const newer = arriving(9, { title: "Buy oat milk", due: "Friday" });
    expect(() => applier.apply(newer, undefined, merge)).toThrow(MissingFieldError);
    expect(row()).toMatchObject({ title: "Buy milk", updated_at: at(5, "sam") });
  });

  it("lands when the field that the table lacks is empty", () => {
    const { applier, row } = setUp();
    applier.apply(arriving(5, { title: "Buy milk", due: null }), undefined, merge);
    applier.apply(arriving(6, { title: "Buy oat milk", due: null }), undefined, merge);
    expect(row()).toMatchObject({ title: "Buy oat milk" });
  });

  it("changes nothing about a later field that the sender's version lacks", () => {
    const { applier, update, row } = setUp();
    update(V2);
    const due = JSON.stringify({ at: at(5, "sam"), rest: "", fields: { due: at(5, "sam") } });
    applier.apply(arriving(5, { title: "Buy milk", due: "Friday" }, due), undefined, merge);
    applier.apply(arriving(9, { title: "Buy oat milk" }), undefined, merge);
    expect(row()).toMatchObject({ title: "Buy oat milk", due: "Friday" });
  });

  it("travels without the field that nobody has set", async () => {
    const { applier, update } = setUp();
    applier.apply(arriving(5, { title: "Buy milk" }), undefined, merge);
    update(V2);
    const { rows } = await applier.scanSince("todo", "tasks", {}, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.row).toEqual(arriving(5, { title: "Buy milk" }).row);
    expect(JSON.parse(rows[0]!.fieldHlcs!).fields).toEqual({ due: "", urgent: "" });
  });
});
