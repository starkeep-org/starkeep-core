/**
 * The HLCs of single fields: the stored value, what a write records, and the
 * merge of two versions of one row.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import {
  appRowFields,
  mergeAppRows,
  recordFieldHlcs,
  validFieldHlcs,
  type AppRowMerge,
  type AppRowVersion,
} from "../src/index.js";

/** The HLC of `node` at second `s`. */
const at = (s: number, node = "a") =>
  serializeHLC({ wallTime: s * 1000, counter: 0, nodeId: node });
const value = (atHlc: string, rest: string, fields: Record<string, string> = {}) =>
  JSON.stringify({ at: atHlc, rest, fields });

const FIELDS = ["title", "due", "note", "deleted_at"];
const TABLE = "todo.todos";

afterEach(() => vi.restoreAllMocks());

describe("appRowFields", () => {
  it("names the declared columns and the deletion, without the key and the platform's columns", () => {
    const column = (name: string, primaryKey = false) =>
      ({ name, type: "text", notNull: false, primaryKey }) as const;
    expect(
      appRowFields({
        pkColumns: ["id"],
        columns: [
          column("id", true),
          column("title"),
          column("updated_at"),
          column("node_id"),
          column("deleted_at"),
        ],
      }),
    ).toEqual(["title", "deleted_at"]);
  });
});

describe("validFieldHlcs", () => {
  it("keeps a value that belongs to the row's change", () => {
    const stored = value(at(5), at(1), { title: at(5) });
    expect(validFieldHlcs(stored, at(5), TABLE)).toBe(stored);
  });

  it("ignores a value that belongs to another change, as after a write by older code", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(validFieldHlcs(value(at(5), at(1)), at(6), TABLE)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["no JSON", "{"],
    ["a number", 7],
    ["a list", "[]"],
    ["null as text", "null"],
    ["no rest", JSON.stringify({ at: at(5), fields: {} })],
    ["no fields", JSON.stringify({ at: at(5), rest: at(1) })],
    ["a list of fields", JSON.stringify({ at: at(5), rest: at(1), fields: [] })],
    ["a rest that is no HLC", value(at(5), "yesterday")],
    ["a field that is no HLC", value(at(5), at(1), { title: "yesterday" })],
    ["a rest above the row's change", value(at(5), at(6))],
    ["a field above the row's change", value(at(5), at(1), { title: at(6) })],
  ])("ignores %s and names the table in the log", (_name, stored) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(validFieldHlcs(stored, at(5), TABLE)).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).toContain(TABLE);
  });

  it("reads an empty value without a word", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(validFieldHlcs(null, at(5), TABLE)).toBeNull();
    expect(validFieldHlcs(undefined, at(5), TABLE)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("recordFieldHlcs", () => {
  const record = (
    named: string[],
    held: { updatedAt: string; fieldHlcs: unknown } | null,
    updatedAt = at(5),
  ) => {
    const stored = recordFieldHlcs({ fields: FIELDS, named, held, updatedAt, table: TABLE });
    return stored === null ? null : (JSON.parse(stored) as unknown);
  };

  it("stores nothing for a write that names every field", () => {
    expect(record([...FIELDS, "id"], null)).toBeNull();
    expect(record(FIELDS, { updatedAt: at(1), fieldHlcs: null })).toBeNull();
  });

  it("gives the lowest HLC to a field that no write has named", () => {
    expect(record(["title", "deleted_at"], null)).toEqual({
      at: at(5),
      rest: at(5),
      fields: { due: "", note: "" },
    });
  });

  it("keeps the HLC of each field that the write leaves out", () => {
    const held = { updatedAt: at(3), fieldHlcs: value(at(3), at(1), { due: at(3) }) };
    expect(record(["title"], held)).toEqual({
      at: at(5),
      rest: at(1),
      fields: { title: at(5), due: at(3) },
    });
  });

  it("reads an empty stored value as every field at the row's change", () => {
    expect(record(["title"], { updatedAt: at(3), fieldHlcs: null })).toEqual({
      at: at(5),
      rest: at(3),
      fields: { title: at(5) },
    });
  });

  it("works for a field named as a property that every object has", () => {
    const stored = recordFieldHlcs({
      fields: ["constructor", "__proto__", "deleted_at"],
      named: ["constructor"],
      held: null,
      updatedAt: at(5),
      table: TABLE,
    })!;
    expect(validFieldHlcs(stored, at(5), TABLE)).toBe(stored);
    const again = recordFieldHlcs({
      fields: ["constructor", "__proto__", "deleted_at"],
      named: ["deleted_at"],
      held: { updatedAt: at(5), fieldHlcs: stored },
      updatedAt: at(6),
      table: TABLE,
    })!;
    expect(JSON.parse(again)).toMatchObject({ at: at(6) });
    expect(again).toContain(`"constructor":"${at(5)}"`);
  });
});

describe("mergeAppRows", () => {
  const row = (updatedAt: string, columns: Record<string, unknown> = {}) => ({
    id: "t1",
    title: "Old",
    due: null,
    note: null,
    deleted_at: null,
    ...columns,
    updated_at: updatedAt,
    node_id: updatedAt.split(":")[2],
  });
  const version = (
    updatedAt: string,
    fieldHlcs: string | null,
    columns: Record<string, unknown> = {},
  ): AppRowVersion => ({ row: row(updatedAt, columns), updatedAt, fieldHlcs });
  const merge = (held: AppRowVersion, incoming: AppRowVersion): AppRowMerge =>
    mergeAppRows(held, incoming, {
      fields: FIELDS,
      table: TABLE,
      clock: createHLCClock({ nodeId: "cloud", wallClockFunction: () => 1 }),
    });
  const merged = (held: AppRowVersion, incoming: AppRowVersion) => {
    const result = merge(held, incoming);
    if (result.outcome !== "merged") throw new Error(`expected a merge, got ${result.outcome}`);
    return result;
  };
  const asVersion = (result: ReturnType<typeof merged>): AppRowVersion => ({
    row: result.row,
    updatedAt: result.row["updated_at"] as string,
    fieldHlcs: result.fieldHlcs,
  });

  const renamed = version(at(2), value(at(2), at(1), { title: at(2) }), { title: "New" });
  const dated = version(at(3, "b"), value(at(3, "b"), at(1), { due: at(3, "b") }), { due: "May" });

  it("keeps both changes, whichever row arrives", () => {
    for (const [held, incoming] of [
      [renamed, dated],
      [dated, renamed],
    ] as const) {
      const result = merged(held, incoming);
      expect(result.row).toMatchObject({ id: "t1", title: "New", due: "May", node_id: "cloud" });
      const updatedAt = result.row["updated_at"] as string;
      expect(updatedAt > at(3, "b")).toBe(true);
      expect(serializeHLC(result.timestamp)).toBe(updatedAt);
      expect(JSON.parse(result.fieldHlcs!)).toEqual({
        at: updatedAt,
        rest: at(1),
        fields: { title: at(2), due: at(3, "b") },
      });
    }
  });

  it("keeps the stored row when the same rows arrive again after a merge", () => {
    const once = asVersion(merged(renamed, dated));
    expect(merge(once, renamed)).toEqual({ outcome: "keep" });
    expect(merge(once, dated)).toEqual({ outcome: "keep" });
    expect(merge(once, once)).toEqual({ outcome: "keep" });
  });

  it("takes the merged row on a device that holds one of the two changes", () => {
    const once = asVersion(merged(renamed, dated));
    expect(merge(renamed, once)).toEqual({ outcome: "take" });
    expect(merge(dated, once)).toEqual({ outcome: "take" });
  });

  it("takes the higher change of two merges of the same rows", () => {
    const low = asVersion(merged(renamed, dated));
    const hlcs = JSON.parse(low.fieldHlcs as string) as Record<string, unknown>;
    const high = version(at(9), JSON.stringify({ ...hlcs, at: at(9) }), { ...low.row });
    expect(merge(low, high)).toEqual({ outcome: "take" });
    expect(merge(high, low)).toEqual({ outcome: "keep" });
  });

  it("takes a later row that names every field, and keeps the stored one against an earlier", () => {
    const whole = version(at(7, "b"), null, { title: "Whole" });
    expect(merge(renamed, whole)).toEqual({ outcome: "take" });
    expect(merge(whole, renamed)).toEqual({ outcome: "keep" });
  });

  it("takes the later value of a field that both changed", () => {
    const later = version(at(4, "b"), value(at(4, "b"), at(1), { title: at(4, "b") }), {
      title: "Later",
    });
    expect(merge(renamed, later)).toEqual({ outcome: "take" });
    expect(merge(later, renamed)).toEqual({ outcome: "keep" });
  });

  it("raises the row's change when an arriving row holds less under a higher one", () => {
    const stale = version(at(8, "b"), value(at(8, "b"), at(1)), {});
    const result = merged(renamed, stale);
    expect(result.row).toMatchObject({ title: "New" });
    expect((result.row["updated_at"] as string) > at(8, "b")).toBe(true);
  });

  it("combines newer fields that arrive under a lower change of the row", () => {
    const held = version(at(9), value(at(9), at(1)), {});
    const result = merged(held, renamed);
    expect(result.row).toMatchObject({ title: "New" });
    expect((result.row["updated_at"] as string) > at(9)).toBe(true);
  });

  it("keeps a deletion against a later change by a device that had not heard of it", () => {
    const deleted = version(at(3), value(at(3), at(1), { deleted_at: at(3) }), {
      deleted_at: at(3),
    });
    const edited = version(at(6, "b"), value(at(6, "b"), at(1), { title: at(6, "b") }), {
      title: "Edited",
    });
    for (const [held, incoming] of [
      [deleted, edited],
      [edited, deleted],
    ] as const) {
      expect(merged(held, incoming).row).toMatchObject({ title: "Edited", deleted_at: at(3) });
    }
  });

  it("lets a field that no write named lose against any change", () => {
    const captioned = version(at(2), value(at(2), at(2), { title: "", due: "" }), { note: "Sea" });
    const titled = version(at(5, "b"), value(at(5, "b"), at(5, "b"), { note: "", due: "" }), {
      title: "Trip",
    });
    expect(merged(captioned, titled).row).toMatchObject({ title: "Trip", note: "Sea" });
  });

  it("reads an ignored value as every field at the row's change", () => {
    const byOldCode = version(at(6), value(at(2), at(1), { title: at(2) }), { title: "Old code" });
    expect(merge(dated, byOldCode)).toEqual({ outcome: "take" });
    expect(merge(byOldCode, dated)).toEqual({ outcome: "keep" });
  });

  it("stores no value of a column that the declaration does not name", () => {
    const incoming = {
      ...dated,
      row: { ...dated.row, created_by: "someone", _starkeep_field_hlcs: "x" },
    };
    const result = merged({ ...renamed, row: { ...renamed.row, created_by: "me" } }, incoming);
    expect(result.row["created_by"]).toBe("me");
    expect(result.row).not.toHaveProperty("_starkeep_field_hlcs");
  });

  it("keeps the stored value of a field that the arriving row does not carry", () => {
    const { note: _note, ...without } = row(at(7, "b"), { title: "Whole" });
    const held = version(at(2), null, { note: "Sea" });
    const result = merged(held, { row: without, updatedAt: at(7, "b"), fieldHlcs: null });
    expect(result.row).toMatchObject({ title: "Whole", note: "Sea" });
  });
});
