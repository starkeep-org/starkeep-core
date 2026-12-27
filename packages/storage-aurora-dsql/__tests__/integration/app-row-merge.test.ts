/**
 * The merge of an exchange's rows in the cloud: how many statements a row
 * takes, and what happens when another container writes the row in between.
 * PGlite runs the statements. It shows no conflict at COMMIT, so one test
 * makes one up; the cloud tier runs two real writers.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createHLCClock, serializeHLC, type HLCTimestamp } from "@starkeep/protocol-primitives";
import { storedRowKey } from "@starkeep/storage-adapter";
import type {
  AppSyncableNamespace,
  AppSyncableRowEntry,
  AppSyncableTableInfo,
} from "@starkeep/sync-engine";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import type { DatabaseClient } from "../../src/types.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { guardSingleFlight } from "../../src/single-flight.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { createAppNodeWatermarks } from "../pg-cloud-schema.js";
import { createDatabasePool } from "../pglite-pool.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const column = (name: string, type: string, primaryKey = false) =>
  ({ name, type, notNull: primaryKey, primaryKey }) as AppSyncableTableInfo["columns"][number];
const TODOS: AppSyncableTableInfo = {
  name: "todos",
  pkColumns: ["id"],
  columns: [
    column("id", "text", true),
    column("title", "text"),
    column("done", "boolean"),
    column("due", "timestamp"),
    column("size", "bigint"),
  ],
  fieldHlcs: true,
};
/** One row per album and photo: a key of two columns, one of which the driver returns as text. */
const MEMBERS: AppSyncableTableInfo = {
  name: "members",
  pkColumns: ["album", "photo"],
  columns: [column("album", "text", true), column("photo", "bigint", true), column("note", "text")],
  fieldHlcs: true,
};
const APP: AppSyncableNamespace = {
  appId: "app",
  tables: [TODOS, MEMBERS],
  filesEnabled: false,
  tableNames: ["todos", "members"],
};

const at = (second: number, nodeId = "phone"): HLCTimestamp => ({
  wallTime: second * 1000,
  counter: 0,
  nodeId,
});

/** A peer's row whose `changed` fields changed at `second`, and every other one at second 1. */
function sent(
  table: "todos" | "members",
  second: number,
  row: Record<string, unknown>,
  changed: readonly string[],
): AppSyncableRowEntry {
  const updatedAt = serializeHLC(at(second));
  const fields = Object.fromEntries(changed.map((field) => [field, updatedAt]));
  return {
    timestamp: at(second),
    appId: "app",
    table,
    op: "insert",
    row: { ...row, updated_at: updatedAt, node_id: "phone", deleted_at: null },
    fieldHlcs: JSON.stringify({ at: updatedAt, rest: serializeHLC(at(1)), fields }),
  };
}
const todo = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  title: "Milk",
  done: false,
  due: "2026-05-01T00:00:00.000Z",
  size: 9_007_199_254,
  ...more,
});

let pg: PGlite;
let statements: string[];
/** The characters of every answer, which the function has to hold in memory. */
let answered: number;
/** Runs before a statement reaches the database; it may write as another container does. */
let before: (text: string) => Promise<void> | void;
let applier: DsqlAppSyncableApplier;
const clock = () => createHLCClock({ nodeId: "cloud-1", wallClockFunction: () => 1 });

beforeEach(async () => {
  pg = await takeDatabase();
  const platform = `updated_at TEXT NOT NULL, node_id TEXT NOT NULL, deleted_at TEXT, _starkeep_field_hlcs TEXT`;
  await pg.exec(`
    CREATE SCHEMA app_data;
    CREATE TABLE app_data.app__todos (user_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT, done BOOLEAN,
      due TIMESTAMP, size BIGINT, ${platform}, PRIMARY KEY (user_id, id));
    CREATE TABLE app_data.app__members (user_id TEXT NOT NULL, album TEXT NOT NULL, photo BIGINT NOT NULL,
      note TEXT, ${platform}, PRIMARY KEY (user_id, album, photo));
  `);
  await createAppNodeWatermarks(pg, "app_data.app__");
  statements = [];
  answered = 0;
  before = () => {};
  const client: DatabaseClient = {
    async query(text: string, values?: unknown[]) {
      statements.push(text.split(" ")[0]!);
      await before(text);
      const { rows } = await pg.query(text, values, { parsers: PG_RAW_PARSERS });
      answered += JSON.stringify(rows).length;
      return { rows: rows as Record<string, unknown>[] };
    },
    async end() {},
  };
  const guarded = guardSingleFlight(guardNodeWatermarks(client), { onOverlap: "throw" });
  applier = new DsqlAppSyncableApplier(guarded, { get: () => APP, list: () => [APP] }, "user-a");
});

/** Land entries as one exchange does, and answer the kind of each statement. */
async function exchange(entries: readonly AppSyncableRowEntry[]): Promise<string[]> {
  statements = [];
  const merge = { clock: clock(), stored: await applier.readStored(entries) };
  for (const entry of entries) await applier.apply(entry, undefined, merge);
  return statements;
}
const rowsOf = async (table: string) =>
  (
    await pg.query<Record<string, unknown>>(
      `SELECT * FROM app_data.app__${table} ORDER BY 2, 3`,
      [],
      { parsers: PG_RAW_PARSERS },
    )
  ).rows;
const WRITE = (kind: string) => ["BEGIN", kind, "insert", "COMMIT"];

describe("the statements of an exchange's rows", () => {
  it("are two reads per table, and four for each row, new or changed", async () => {
    const ids = ["a", "b", "c"];
    const members = [
      { album: "x", photo: 1 },
      { album: "x", photo: 2 },
      { album: "y", photo: 1 },
    ];
    const made = [
      ...ids.map((id) => sent("todos", 1, todo(id), [])),
      ...members.map((key) => sent("members", 1, { ...key, note: "n" }, [])),
    ];
    const created = await exchange(made);
    const reads = Array.from({ length: 4 }, () => "select");
    expect(created).toEqual([...reads, ...made.flatMap(() => WRITE("insert"))]);

    // Every row changed here and on the phone, each in another field, so every row merges.
    await exchange([
      ...ids.map((id) => sent("todos", 2, todo(id, { title: "Oat milk" }), ["title"])),
      ...members.map((key) => sent("members", 2, { ...key, note: "n2" }, ["note"])),
    ]);
    const later = [
      ...ids.map((id) => sent("todos", 3, todo(id, { done: true }), ["done"])),
      ...members.map((key) => sent("members", 3, { ...key, note: "n3" }, ["note"])),
    ];
    const merged = await exchange(later);
    expect(merged).toEqual([...reads, ...later.flatMap(() => WRITE("update"))]);

    // A replay of rows that the cloud holds reads its tables and writes nothing.
    expect(await exchange(later)).toEqual(reads);
    const todos = await rowsOf("todos");
    expect(todos.map((r) => [r["id"], r["title"], r["done"], r["size"], r["due"]])).toEqual(
      ids.map((id) => [id, "Oat milk", true, 9_007_199_254, "2026-05-01T00:00:00.000Z"]),
    );
  });

  it("read only the keys that arrive, of a key with two columns too", async () => {
    const keys = [
      ["x", 1],
      ["x", 2],
      ["y", 1],
      ["y", 2],
    ] as const;
    const member = ([album, photo]: readonly [string, number], second: number) =>
      sent("members", second, { album, photo, note: `${album}${photo}` }, []);
    await exchange(keys.map((key) => member(key, 1)));
    const stored = await applier.readStored([member(["x", 1], 2), member(["y", 2], 2)]);
    expect([...stored.keys()]).toEqual(
      [
        ["x", 1],
        ["y", 2],
      ].map(([album, photo]) =>
        storedRowKey("app", "members", MEMBERS.pkColumns, { album, photo }),
      ),
    );
    expect([...stored.values()].map((row) => row?.["updated_at"])).toEqual(
      Array.from({ length: 2 }, () => serializeHLC(at(1))),
    );
  });

  it("do not read the stored values, which can be far larger than the rows that arrive", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const large = "x".repeat(100_000);
    await exchange(ids.map((id) => sent("todos", 2, todo(id, { title: large }), ["title"])));
    answered = 0;
    // One device clears the large title of half the rows. Another one has not heard of the title.
    await exchange([
      ...ids.slice(0, 10).map((id) => sent("todos", 3, todo(id, { title: null }), ["title"])),
      ...ids.slice(10).map((id) => sent("todos", 3, todo(id, { done: true }), ["done"])),
    ]);
    // One stored row at most, for the names of the table's columns.
    expect(answered).toBeLessThan(2 * large.length);
    const rows = new Map((await rowsOf("todos")).map((row) => [row["id"], row]));
    expect(ids.map((id) => rows.get(id)!["title"])).toEqual(
      ids.map((_, i) => (i < 10 ? null : large)),
    );
  });

  it("read the rows one by one when the read before them fails", async () => {
    await exchange([sent("todos", 1, todo("a"), [])]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failing = true;
    before = (text) => {
      if (failing && text.startsWith("select")) {
        failing = false;
        throw new Error("too large");
      }
    };
    const run = await exchange([sent("todos", 2, todo("a", { title: "New" }), ["title"])]);
    expect(run).toEqual(["select", "BEGIN", "select", "update", "insert", "COMMIT"]);
    expect(String(warn.mock.calls[0]![0])).toContain("app.todos");
    warn.mockRestore();
    expect((await rowsOf("todos"))[0]!["title"]).toBe("New");
  });
});

describe("a row that another container writes in between", () => {
  const other = serializeHLC(at(5, "cloud-2"));
  /** What another container stores after this exchange read the row. */
  const otherWrite = async () => {
    const hlcs = { at: other, rest: serializeHLC(at(1)), fields: { title: other } };
    await pg.query(
      `UPDATE app_data.app__todos SET title = 'Theirs', updated_at = $1, node_id = 'cloud-2', _starkeep_field_hlcs = $2`,
      [other, JSON.stringify(hlcs)],
    );
  };
  const mine = sent("todos", 4, todo("a", { done: true }), ["done"]);

  it("is read and merged again, and both changes stay", async () => {
    await exchange([sent("todos", 1, todo("a"), [])]);
    let once = true;
    before = async (text) => {
      if (!once || !text.startsWith("update")) return;
      once = false;
      await otherWrite();
    };
    const run = await exchange([mine]);
    expect(run).toEqual([
      "select",
      "select",
      "BEGIN",
      "update",
      "select",
      "update",
      "insert",
      "COMMIT",
    ]);
    const [row] = await rowsOf("todos");
    expect(row).toMatchObject({ title: "Theirs", done: true, node_id: "cloud-1" });
    expect(String(row!["updated_at"]) > other).toBe(true);
  });

  it("is read and merged again when the database refuses the COMMIT", async () => {
    await exchange([sent("todos", 1, todo("a"), [])]);
    let refusals = 1;
    before = async (text) => {
      if (text !== "COMMIT" || refusals === 0) return;
      refusals -= 1;
      await pg.query("ROLLBACK");
      await otherWrite();
      await pg.query("BEGIN");
      throw Object.assign(new Error("change conflicts with another transaction"), {
        code: "OC000",
      });
    };
    await exchange([mine]);
    const [row] = await rowsOf("todos");
    expect(row).toMatchObject({ title: "Theirs", done: true, node_id: "cloud-1" });
    expect(String(row!["updated_at"]) > other).toBe(true);
  });

  it("keeps the value of a column that an upgrade adds between the two reads", async () => {
    await exchange([sent("todos", 1, todo("a"), [])]);
    let reads = 0;
    before = async (text) => {
      if (!text.startsWith("select") || (reads += 1) !== 2) return;
      await pg.exec(`ALTER TABLE app_data.app__todos ADD COLUMN note TEXT`);
      const hlcs = { at: other, rest: serializeHLC(at(1)), fields: { note: other } };
      await pg.query(
        `UPDATE app_data.app__todos SET note = 'Theirs', updated_at = $1, node_id = 'cloud-2', _starkeep_field_hlcs = $2`,
        [other, JSON.stringify(hlcs)],
      );
    };
    // The phone has not heard of the column, and its row is later in every field that it knows.
    const later = sent("todos", 6, todo("a", { title: "Mine" }), []);
    const { fieldHlcs: _every, ...whole } = later;
    await exchange([whole]);
    const [row] = await rowsOf("todos");
    // The phone's change time stands for a row without the note, so this row needs another one.
    expect(row).toMatchObject({ title: "Mine", note: "Theirs", node_id: "cloud-1" });
    expect(JSON.parse(String(row!["_starkeep_field_hlcs"])).fields).toEqual({ note: other });
  });

  it("ends in an error when the row changes before every write", async () => {
    await exchange([sent("todos", 1, todo("a"), [])]);
    let second = 10;
    before = async (text) => {
      if (!text.startsWith("update")) return;
      const updatedAt = serializeHLC(at((second += 1), "cloud-2"));
      const hlcs = JSON.stringify({ at: updatedAt, rest: serializeHLC(at(1)), fields: {} });
      await pg.query(`UPDATE app_data.app__todos SET updated_at = $1, _starkeep_field_hlcs = $2`, [
        updatedAt,
        hlcs,
      ]);
    };
    await expect(exchange([mine])).rejects.toThrow("a row of app.todos kept changing");
    expect(statements.at(-1)).toBe("ROLLBACK");
  });
});

describe("the coverage after a merge", () => {
  it("names the change that landed, and not the peer's change that did not", async () => {
    await exchange([sent("todos", 1, todo("a"), [])]);
    await pg.query(
      `UPDATE app_data.app__todos SET updated_at = $1, node_id = 'cloud-2', _starkeep_field_hlcs = NULL`,
      [serializeHLC(at(2, "cloud-2"))],
    );
    await exchange([sent("todos", 3, todo("a", { title: "New" }), ["title"])]);
    const [row] = await rowsOf("todos");
    const coverage = await applier.getNodeWatermarks("app", "todos");
    expect(serializeHLC(coverage["cloud-1"]!)).toBe(row!["updated_at"]);
    expect(coverage["phone"]).toEqual(at(1));
  });
});
