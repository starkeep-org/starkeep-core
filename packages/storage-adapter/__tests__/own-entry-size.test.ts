/**
 * The limits of an entry that an app saves. The conformance suite runs the rule
 * in both stores; this file holds what depends on no store.
 */
import { describe, expect, it } from "vitest";
import { createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import {
  OWN_ENTRY_MAX_BYTES,
  OWN_TEXT_MAX_BYTES,
  OwnEntryTooLarge,
  requireOwnEntryFits,
  type KeyedRowEntry,
  type StoredRow,
} from "../src/index.js";

const timestamp = createHLCClock({ nodeId: "laptop" }).now();
const updated_at = serializeHLC(timestamp);

const write = (op: "insert" | "update", row: Record<string, unknown>): KeyedRowEntry => ({
  timestamp,
  appId: "notes",
  table: "notes",
  op,
  row: { ...row, updated_at },
  ...(op === "update" ? { where: { id: "a" } } : {}),
});

const holding = (row: Record<string, unknown>): StoredRow => ({
  columns: ["id", "title", "body", "updated_at", "deleted_at"],
  row: { id: "a", updated_at, deleted_at: null, ...row },
});

const NEW: StoredRow = { columns: [], row: undefined };
const text = (letters: number) => "x".repeat(letters);

describe("the size of an entry that an app saves", () => {
  it("stays below the limits of Aurora DSQL", () => {
    expect(OWN_TEXT_MAX_BYTES).toBeLessThan(1024 ** 2);
    expect(OWN_ENTRY_MAX_BYTES).toBeLessThan(2 * 1024 ** 2);
  });

  it("names the limit that the entry passes", () => {
    const save = (row: Record<string, unknown>) => () =>
      requireOwnEntryFits(write("insert", { id: "a", ...row }), {}, NEW);
    expect(save({ title: text(1_000_001) })).toThrow("One text of an entry may hold at most 1 MB");
    expect(save({ title: text(1_000_000), body: text(1_000_000) })).toThrow(
      "An entry may hold at most 2 MB",
    );
    expect(save({ title: "\n".repeat(900_000) })).toThrow("at most 2.4 MB in a sync request");
    expect(save({ title: text(1_000_000), body: text(999_000) })).not.toThrow();
  });

  it("counts an object as its JSON", () => {
    const title = { list: Array(300_000).fill("ab") };
    expect(() => requireOwnEntryFits(write("insert", { id: "a", title }), {}, NEW)).toThrow("1 MB");
  });

  it("counts what the platform records beside the write", () => {
    const row = { id: "a", title: text(1_000_000), body: text(999_000) };
    const recorded = { _starkeep_field_hlcs: text(1_000) };
    expect(() => requireOwnEntryFits(write("insert", row), {}, NEW, recorded)).toThrow("2 MB");
  });

  it("replaces a column that the write spells in other letters", () => {
    const held = holding({ title: text(1_000_000), body: text(900_000) });
    expect(() =>
      requireOwnEntryFits(write("update", { Title: text(1_000_000) }), {}, held),
    ).not.toThrow();
  });

  it("takes a shorter text although the platform's part grows", () => {
    const held = holding({ title: text(3_000_000) });
    const recorded = { _starkeep_field_hlcs: text(500) };
    const shorten = (letters: number) => () =>
      requireOwnEntryFits(write("update", { title: text(letters) }), {}, held, recorded);
    expect(shorten(2_999_999)).not.toThrow();
    expect(shorten(3_000_000)).toThrow("1 MB");
  });

  it("takes a shorter text beside a boolean, which SQLite holds as a number", () => {
    const held = holding({ title: text(3_000_000), done: 1 });
    const shorter = write("update", { title: text(2_999_999), done: true });
    expect(() => requireOwnEntryFits(shorter, {}, held)).not.toThrow();
  });

  it("takes a shorter text that ends above the limit through the platform's part alone", () => {
    const held = holding({ title: text(1_000_000), body: text(999_900) });
    const recorded = { _starkeep_field_hlcs: text(200) };
    const shorter = write("update", { body: text(999_899) });
    expect(() => requireOwnEntryFits(shorter, {}, held, recorded)).not.toThrow();
  });

  it.each([
    ["an entry that fitted", 900_000],
    // Two devices made this entry together, and the cloud holds it.
    ["an entry a little above the limit", 1_000_000],
  ])("refuses a change that moves two texts of %s into one", (_entry, letters) => {
    const held = holding({ title: text(letters), body: text(letters) });
    const moved = write("update", { title: text(1_100_000), body: "" });
    expect(() => requireOwnEntryFits(moved, {}, held)).toThrow("1 MB");
  });

  it("refuses fewer letters that take more than a request holds", () => {
    const held = holding({ title: text(1_000_000), body: text(1_000_000) });
    const quoted = write("update", { title: '"'.repeat(999_999) });
    expect(() => requireOwnEntryFits(quoted, {}, held)).toThrow(OwnEntryTooLarge);
  });
});
