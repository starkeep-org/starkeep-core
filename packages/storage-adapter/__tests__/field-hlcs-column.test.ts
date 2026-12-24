/**
 * The column that holds the HLC of each field stays out of what an app reads
 * and out of the row that a peer receives.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { deserializeHLC } from "@starkeep/protocol-primitives";
import { collectRowPage, rowToWireEntry, type RowQuery } from "../src/index.js";

const T1 = "000000000001:0000:a";
const T2 = "000000000002:0000:a";
const HLCS = JSON.stringify({ at: T2, rest: T1, fields: { title: T2 } });

afterEach(() => vi.restoreAllMocks());

describe("rowToWireEntry", () => {
  const stored = (columns: Record<string, unknown>) => ({
    id: "t1",
    title: "New",
    updated_at: T2,
    node_id: "a",
    deleted_at: null,
    ...columns,
  });
  const wire = (columns: Record<string, unknown>) =>
    rowToWireEntry("todo", "todos", stored(columns), ["id"], deserializeHLC)!;

  it("sends the HLCs of the fields beside the row, never inside it", () => {
    const entry = wire({ _starkeep_field_hlcs: HLCS });
    expect(entry.fieldHlcs).toBe(HLCS);
    expect(entry.row).toEqual(stored({}));
  });

  it("sends them with a deleted row too", () => {
    const entry = wire({ deleted_at: T2, _starkeep_field_hlcs: HLCS });
    expect(entry).toMatchObject({ op: "delete", where: { id: "t1" }, fieldHlcs: HLCS });
    expect(entry.row).toEqual(stored({ deleted_at: T2 }));
  });

  it("sends an empty, an invalid and an outdated value as no value", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const outdated = JSON.stringify({ at: T1, rest: T1, fields: {} });
    for (const value of [null, "{", outdated]) {
      const entry = wire({ _starkeep_field_hlcs: value });
      expect(entry).not.toHaveProperty("fieldHlcs");
      expect(entry.row).toEqual(stored({}));
    }
  });
});

describe("collectRowPage", () => {
  const query: RowQuery = {
    mode: "rows",
    table: "todos",
    select: null,
    joins: [],
    where: [],
    order: [{ column: "id", direction: "asc", nulls: "last" }],
    limit: 10,
    pageToken: null,
    include: [],
  };

  it("leaves the column out of rows read without a select (APP-DATA-580)", async () => {
    const page = await collectRowPage(query, [
      { id: "t1", title: "New", _starkeep_field_hlcs: HLCS },
      { id: "t2", title: "Old", _starkeep_field_hlcs: null },
    ]);
    expect(page.rows).toEqual([
      { id: "t1", title: "New" },
      { id: "t2", title: "Old" },
    ]);
  });
});
