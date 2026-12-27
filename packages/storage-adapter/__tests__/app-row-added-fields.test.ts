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

type Row = Record<string, unknown>;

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

  it("keeps a value against an empty field with the same time, whose place dropped the value", () => {
    // One time names one write, so the two rows cannot both hold what it wrote.
    const holds = version({ due: "Friday" }, at(5), value(at(5), at(1), { due: at(5) }));
    const dropped = version(
      { due: null },
      at(9),
      value(at(9), at(1), { title: at(9), due: at(5) }),
    );
    const arrives = merge(holds, dropped);
    expect(arrives.outcome).toBe("merged");
    expect(arrives.outcome === "merged" && "due" in arrives.changes).toBe(false);
    expect(merge(dropped, holds)).toMatchObject({ outcome: "merged", changes: { due: "Friday" } });
  });

  it("knows that a row lacks a field with the name of an inherited property", () => {
    const table: AppRowTable = {
      ...BEFORE,
      columns: [...BEFORE.columns, column("constructor")],
      added: ["constructor"],
    };
    const older = version({ title: "Buy oat milk" }, at(9));
    expect(JSON.parse(arrivedFieldHlcs(older, table, NAME)!).fields).toEqual({
      constructor: NEVER,
    });
    const held = version(
      { constructor: "Kim" },
      at(5),
      value(at(5), at(5), { constructor: at(5) }),
    );
    const merged = merge(held, older, table);
    expect(merged.outcome === "merged" && Object.keys(merged.changes)).not.toContain("constructor");
    expect(merged.outcome).toBe("merged");
  });

  it("reads a table without later fields as before: an empty field has the row's time", () => {
    const held = version({ due: null }, at(9));
    const incoming = version({ due: "Friday" }, at(5));
    expect(merge(held, incoming, NEW)).toEqual({ outcome: "keep" });
  });
});

describe.each([
  ["with a cloud that reads whole rows", false],
  ["with a cloud that reads what decides a merge", true],
])("places that exchange a row until nothing changes, %s", (_reads, cloudReadsTimes) => {
  const FIELDS = ["title", "done", "due", "deleted_at"];
  /** The row after an app's own write that names `fields`. */
  const write = (held: AppRowVersion, s: number, fields: Row, table: AppRowTable) => ({
    row: { ...held.row, ...fields, updated_at: at(s) },
    updatedAt: at(s),
    fieldHlcs: recordFieldHlcs({
      fields: FIELDS,
      named: Object.keys(fields),
      held,
      added: table.added,
      updatedAt: at(s),
      table: NAME,
    }),
  });
  /** The stored row as the cloud reads it before an exchange: no value, and of a later field whether it has one. */
  const asTheCloudReads = (held: AppRowVersion, table: AppRowTable): AppRowVersion => ({
    ...held,
    row: Object.fromEntries(
      Object.entries(held.row).map(([name, stored]) => {
        if (name === "id" || name === "updated_at") return [name, stored];
        return [name, table.added?.includes(name) ? (stored === null ? null : true) : undefined];
      }),
    ),
  });
  const receive = (held: AppRowVersion, incoming: AppRowVersion, table: AppRowTable, i: number) => {
    const clock = createHLCClock({ nodeId: `place${i}`, wallClockFunction: () => 100_000 });
    const read = i === 0 && cloudReadsTimes ? asTheCloudReads(held, table) : held;
    const result = mergeAppRows(read, incoming, { info: table, table: NAME, clock });
    if (result.outcome === "keep") return held;
    if (result.outcome === "take") return incoming;
    return {
      row: { ...held.row, ...result.changes },
      updatedAt: serializeHLC(result.timestamp),
      fieldHlcs: result.fieldHlcs,
    };
  };
  /**
   * The rows of a cloud, the first place, and its devices at the end. A device
   * and the cloud send each other what both held before, so their answers cross.
   */
  const settle = (start: readonly AppRowVersion[], table: AppRowTable) => {
    const places = [...start];
    for (let round = 0; round < 6; round += 1) {
      const before = [...places];
      for (let device = 1; device < places.length; device += 1) {
        const [cloud, own] = [places[0]!, places[device]!];
        places[0] = receive(cloud, own, table, 0);
        places[device] = receive(own, cloud, table, device);
      }
      if (places.every((place, i) => place === before[i])) return places;
    }
    throw new Error("the places still send the row to each other");
  };
  const orders = <T>(of: readonly T[]): T[][] =>
    of.length < 2
      ? [[...of]]
      : of.flatMap((one, i) => orders(of.filter((_, j) => j !== i)).map((rest) => [one, ...rest]));
  /** Every order of the places ends with one row, which has `content`. */
  const expectAll = (start: readonly AppRowVersion[], table: AppRowTable, content: object) => {
    for (const places of [start.slice(0, 2), start].flatMap(orders)) {
      const [first, ...others] = settle(places, table);
      expect(first!.row).toMatchObject(content);
      for (const other of others) expect(other).toEqual(first);
    }
  };

  describe.each([
    ["a later field", AFTER],
    ["a field that the table always had", NEW],
  ])("in %s", (_, table) => {
    const task = version({ due: null }, at(1));
    const friday = write(task, 5, { due: "Friday" }, table);

    it("ends with the value that some places dropped, and no place sends the row again", () => {
      const dropped = { ...friday, row: { ...friday.row, due: null } };
      const changed = write(dropped, 9, { title: "Buy oat milk" }, table);
      // The write of the title does not count as one of the due date.
      const keepsTime = {
        ...changed,
        fieldHlcs: value(at(9), at(1), { title: at(9), due: at(5) }),
      };
      const content = { title: "Buy oat milk", due: "Friday" };
      expectAll([keepsTime, friday, friday], table, content);
      expectAll([keepsTime, friday, keepsTime], table, content);
      // A cloud that always had the field never drops a value, and does not see an empty one.
      if (cloudReadsTimes && table === NEW) return;
      expectAll([dropped, friday, dropped], table, { due: "Friday" });
    });

    it.each([
      ["alone", { due: null }],
      ["with other fields", { title: "Buy oat milk", due: null }],
      ["with every field, under one time", { title: "x", done: null, due: null, deleted_at: null }],
      ["with a deletion", { due: null, deleted_at: at(9) }],
    ])("keeps a field empty that a write emptied %s", (_name, fields) => {
      const emptied = write(friday, 9, fields, table);
      expectAll([emptied, friday, friday], table, fields);
      // Also when a place with the old value changed another field later.
      const done = write(friday, 12, { done: "yes" }, table);
      expectAll([emptied, done, friday], table, { ...fields, done: "yes" });
    });

    it("keeps a deletion, and the later write that brings the row back", () => {
      const deleted = write(friday, 9, { deleted_at: at(9) }, table);
      const back = write(deleted, 12, { deleted_at: null }, table);
      expectAll([deleted, friday, friday], table, { deleted_at: at(9), due: "Friday" });
      expectAll([back, deleted, friday], table, { deleted_at: null, due: "Friday" });
    });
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
