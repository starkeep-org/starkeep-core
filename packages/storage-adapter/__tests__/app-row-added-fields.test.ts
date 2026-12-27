/**
 * Fields that a table gained after it was made. An added column is empty in
 * every row, and that emptiness is no change that anybody made.
 */
import { describe, expect, it } from "vitest";
import {
  FIELD_HLCS_COLUMN,
  createHLCClock,
  deserializeHLC,
  serializeHLC,
} from "@starkeep/protocol-primitives";
import {
  MissingFieldError,
  arrivedFieldHlcs,
  fieldHlcsToStore,
  mergeAppRows,
  recordFieldHlcs,
  rowToWireEntry,
  withoutUnknownFields,
  type AppRowTable,
  type AppRowVersion,
  type KeyedRowEntry,
} from "../src/index.js";

const at = (s: number, node = "a") =>
  serializeHLC({ wallTime: s * 1000, counter: 0, nodeId: node });
const value = (atHlc: string, rest: string, fields: Record<string, string> = {}) =>
  JSON.stringify({ at: atHlc, rest, fields });
const NEVER = "";

const NAME = "todo.tasks";
const column = (name: string, primaryKey = false) =>
  ({ name, type: "text", notNull: false, primaryKey }) as const;
const BEFORE: AppRowTable = {
  pkColumns: ["id"],
  columns: [column("id", true), column("title"), column("done")],
  fieldHlcs: true,
};
const AFTER: AppRowTable = {
  ...BEFORE,
  columns: [...BEFORE.columns, column("due")],
  added: ["due"],
};
/** The table on a computer that got the new version first: its column is no later one. */
const NEW: AppRowTable = { ...AFTER, added: undefined };

const row = (fields: Record<string, unknown>, updatedAt: string) => ({
  id: "1",
  title: "Buy milk",
  done: null,
  ...fields,
  updated_at: updatedAt,
  node_id: "a",
  deleted_at: null,
});
const version = (
  fields: Record<string, unknown>,
  updatedAt: string,
  fieldHlcs: string | null = null,
): AppRowVersion => ({ row: row(fields, updatedAt), updatedAt, fieldHlcs });
const merge = (held: AppRowVersion, incoming: AppRowVersion, info = AFTER) =>
  mergeAppRows(held, incoming, {
    info,
    table: NAME,
    clock: createHLCClock({ nodeId: "cloud", wallClockFunction: () => 100_000 }),
  });

describe("the merge of a later field", () => {
  it("takes a value over the empty field of a row that somebody changed after it", () => {
    const held = version({ title: "Buy oat milk", due: null }, at(9));
    const incoming = version({ due: "Friday" }, at(5), value(at(5), at(1), { due: at(5) }));
    expect(merge(held, incoming)).toMatchObject({
      outcome: "merged",
      changes: { due: "Friday" },
    });
  });

  it("keeps a value against the empty field of a later row", () => {
    const held = version({ due: "Friday" }, at(5), value(at(5), at(5), { due: at(5) }));
    const { due: _, ...older } = row({ title: "Buy oat milk", due: null }, at(9));
    const merged = merge(held, { row: older, updatedAt: at(9), fieldHlcs: null });
    expect(merged).toMatchObject({ outcome: "merged", changes: { title: "Buy oat milk" } });
    expect(merged.outcome === "merged" && "due" in merged.changes).toBe(false);
  });

  it("keeps a field that somebody emptied empty against an older value", () => {
    const held = version({ due: null }, at(9), value(at(9), at(1), { due: at(9) }));
    const incoming = version({ due: "Friday" }, at(5), value(at(5), at(1), { due: at(5) }));
    expect(merge(held, incoming)).toEqual({ outcome: "keep" });
  });

  it("names the field in the merged times, also when it has the common time", () => {
    const held = version({ due: null }, at(5), value(at(5), at(1), { title: at(5) }));
    const incoming = version({ due: "Friday" }, at(6), value(at(6), at(1), { due: at(6) }));
    const merged = merge(held, incoming);
    expect(merged.outcome).toBe("merged");
    if (merged.outcome !== "merged") return;
    expect(JSON.parse(merged.fieldHlcs!).fields).toMatchObject({ due: at(6) });
  });

  it("reads a table without later fields as before: an empty field has the row's time", () => {
    const held = version({ due: null }, at(9));
    const incoming = version({ due: "Friday" }, at(5));
    expect(merge(held, incoming, NEW)).toEqual({ outcome: "keep" });
  });
});

describe("what a write of the app records", () => {
  const record = (named: string[], held: AppRowVersion | null, table = AFTER) =>
    recordFieldHlcs({
      fields: ["title", "done", "due", "deleted_at"],
      named,
      held,
      added: table.added,
      updatedAt: at(9),
      table: NAME,
    });

  it("says of a later field that nobody has set it", () => {
    const recorded = JSON.parse(record(["title"], version({ due: null }, at(5)))!);
    expect(recorded.fields).toMatchObject({ due: NEVER, title: at(9) });
  });

  it("names a later field that the write emptied", () => {
    const recorded = JSON.parse(
      record(["title", "done", "due", "deleted_at"], version({ due: "x" }, at(5)))!,
    );
    expect(recorded.fields).toEqual({ due: at(9) });
  });

  it("stores nothing for a whole write to a table without later fields", () => {
    const all = ["title", "done", "due", "deleted_at"];
    expect(record(all, version({ due: "x" }, at(5)), NEW)).toBeNull();
  });
});

describe("what a store records beside a row that arrived", () => {
  const without = (() => {
    const { due: _, ...rest } = row({ due: null }, at(5));
    return rest;
  })();

  it("says of a field that the sender's version lacks that nobody has set it", () => {
    const arrived = { row: without, updatedAt: at(5), fieldHlcs: null };
    expect(JSON.parse(arrivedFieldHlcs(arrived, AFTER, NAME)!)).toEqual({
      at: at(5),
      rest: at(5),
      fields: { due: NEVER },
    });
  });

  it("names a later field with the sender's common time", () => {
    expect(JSON.parse(arrivedFieldHlcs(version({ due: "Friday" }, at(5)), AFTER, NAME)!)).toEqual({
      at: at(5),
      rest: at(5),
      fields: { due: at(5) },
    });
  });

  it("says the same of a field that only the table still has", () => {
    const stored = ["id", "title", "done", "color", "updated_at", "node_id", "deleted_at"];
    const arrived = version({}, at(5));
    expect(JSON.parse(arrivedFieldHlcs(arrived, BEFORE, NAME, stored)!).fields).toEqual({
      color: NEVER,
    });
  });

  it("keeps the sender's value as it is when the row has every field", () => {
    const sent = value(at(5), at(1), { title: at(5) });
    expect(arrivedFieldHlcs(version({ due: "Friday" }, at(5), sent), NEW, NAME)).toBe(sent);
    expect(arrivedFieldHlcs(version({ due: "Friday" }, at(5)), NEW, NAME)).toBeNull();
  });

  it("reaches the store through fieldHlcsToStore", () => {
    const entry: KeyedRowEntry = {
      timestamp: deserializeHLC(at(5)),
      appId: "todo",
      table: "tasks",
      op: "insert",
      row: without,
    };
    expect(JSON.parse(fieldHlcsToStore(entry, AFTER, { own: false })!).fields).toEqual({
      due: NEVER,
    });
    expect(fieldHlcsToStore(entry, BEFORE, { own: false })).toBeNull();
  });
});

describe("a row as it travels", () => {
  const travel = (stored: Record<string, unknown>, table: AppRowTable) =>
    rowToWireEntry("todo", "tasks", stored, table.pkColumns, deserializeHLC, table)!;

  it("leaves out a later field that nobody has set, and says so", () => {
    const entry = travel({ ...row({ due: null }, at(5)), [FIELD_HLCS_COLUMN]: null }, AFTER);
    expect(entry.row).toEqual(row({}, at(5)));
    expect(JSON.parse(entry.fieldHlcs!)).toEqual({
      at: at(5),
      rest: at(5),
      fields: { due: NEVER },
    });
  });

  it("carries a later field that somebody emptied", () => {
    const hlcs = value(at(5), at(1), { due: at(5) });
    const entry = travel({ ...row({ due: null }, at(5)), [FIELD_HLCS_COLUMN]: hlcs }, AFTER);
    expect(entry.row).toEqual(row({ due: null }, at(5)));
    expect(entry.fieldHlcs).toBe(hlcs);
  });

  it("carries a deleted row's later field", () => {
    const hlcs = value(at(5), at(1), { due: at(2), deleted_at: at(5) });
    const deleted = { ...row({ due: "Friday" }, at(5)), deleted_at: at(5) };
    const entry = travel({ ...deleted, [FIELD_HLCS_COLUMN]: hlcs }, AFTER);
    expect(entry).toMatchObject({ op: "delete", row: deleted, where: { id: "1" } });
  });

  it("travels as before from a table without later fields, or without times", () => {
    const stored = { ...row({ due: null }, at(5)), [FIELD_HLCS_COLUMN]: null };
    const { [FIELD_HLCS_COLUMN]: _, ...plain } = stored;
    for (const table of [NEW, { ...AFTER, fieldHlcs: undefined }]) {
      const entry = travel(stored, table);
      expect(entry.row).toEqual(plain);
      expect(entry.fieldHlcs).toBeUndefined();
    }
  });
});

describe("a row with a field that the table lacks", () => {
  const COLUMNS = ["id", "title", "done", "updated_at", "node_id", "deleted_at"];
  const entry = (fields: Record<string, unknown>): KeyedRowEntry => ({
    timestamp: deserializeHLC(at(5)),
    appId: "todo",
    table: "tasks",
    op: "insert",
    row: row(fields, at(5)),
  });

  it("refuses a value, and names the app, the table and the field", () => {
    let error: unknown;
    try {
      withoutUnknownFields(entry({ due: "Friday" }), COLUMNS);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(MissingFieldError);
    expect(error).toMatchObject({ appId: "todo", table: "tasks", field: "due" });
  });

  it("leaves out an empty value", () => {
    expect(withoutUnknownFields(entry({ due: null }), COLUMNS).row).toEqual(row({}, at(5)));
  });

  it("keeps an entry whose fields the table has", () => {
    const sent = entry({});
    expect(withoutUnknownFields(sent, COLUMNS)).toBe(sent);
  });
});
