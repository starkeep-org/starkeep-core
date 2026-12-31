/**
 * The entries that all users of an app keep together (STA-463): who may change
 * one, what a write stores, and what happens when two writes meet.
 *
 * PGlite runs the statements. It has one connection and shows no conflict at
 * COMMIT, so these tests make one up: they undo the transaction, let the other
 * write land, and refuse the COMMIT as DSQL does. The cloud steps run two real
 * writers.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  SHARED_ENTRY_MAX_BYTES,
  createHLCClock,
  deserializeHLC,
  serializeHLC,
} from "@starkeep/protocol-primitives";
import { sharedTableInfo } from "@starkeep/common-data-api";
import type { AppSyncableNamespace, AppSyncableRowEntry } from "@starkeep/sync-engine";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import {
  DsqlSharedEntryApplier,
  EntryTooLarge,
  NotTheAuthor,
  UnknownChangeRule,
  type SharedEntryWriter,
} from "../../src/app-syncable/apply-shared.js";
import { loadSharedNamespace } from "../../src/app-syncable/namespace.js";
import type { DatabaseClient } from "../../src/types.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { isRetryableDsqlConflict } from "../../src/occ-retry.js";
import { guardSingleFlight } from "../../src/single-flight.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { createAppNodeWatermarks, createCloudSchema } from "../pg-cloud-schema.js";
import { createDatabasePool } from "../pglite-pool.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const SET = "set-everyone";
const ANNA: SharedEntryWriter = { personId: "anna", mayWrite: true, mayDeleteAny: false };
const BEN: SharedEntryWriter = { personId: "ben", mayWrite: true, mayDeleteAny: false };
const ADMIN: SharedEntryWriter = { personId: "carla", mayWrite: true, mayDeleteAny: true };

const text = (name: string, primaryKey = false) =>
  ({ name, type: "text", notNull: primaryKey, primaryKey }) as const;
const table = (name: string, changeBy: string) =>
  sharedTableInfo({
    name,
    changeBy,
    columns: [text("id", true), text("title"), text("note"), text("constructor")],
  });
const APP: AppSyncableNamespace = {
  appId: "app",
  tables: [table("results", "author"), table("todos", "everyone"), table("scores", "app")],
  filesEnabled: false,
  tableNames: ["results", "todos", "scores"],
};
const stored = (name: string) => `app_data.app___starkeep_set_${name}`;

let pg: PGlite;
let client: DatabaseClient;
/** Runs before a statement reaches the database, and may refuse it. */
let before: (text: string) => Promise<void> | void;
/** The wall time of every clock. */
let now: number;
/** Each writer comes from a container of its own, so with a clock of its own. */
const applierOf = (writer: SharedEntryWriter, behindMs = 0) =>
  new DsqlSharedEntryApplier(
    client,
    APP,
    SET,
    writer,
    createHLCClock({
      nodeId: `cloud-${writer.personId}`,
      wallClockFunction: () => now - behindMs,
    }),
  );

beforeEach(async () => {
  pg = await takeDatabase();
  now = 1_000_000;
  before = () => {};
  const columns = `user_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT, note TEXT, constructor TEXT,
    updated_at TEXT NOT NULL, node_id TEXT NOT NULL, deleted_at TEXT, _starkeep_field_hlcs TEXT`;
  const shared = APP.tableNames.map(
    (name) =>
      `CREATE TABLE ${stored(name)} (${columns}, created_by TEXT NOT NULL, PRIMARY KEY (user_id, id));`,
  );
  await pg.exec(`
    CREATE SCHEMA app_data;
    ${shared.join("\n")}
    CREATE TABLE app_data.app__todos (${columns}, PRIMARY KEY (user_id, id));
  `);
  await createAppNodeWatermarks(pg, "app_data.app__");
  const raw: DatabaseClient = {
    async query(sql: string, values?: unknown[]) {
      await before(sql);
      const { rows } = await pg.query(sql, values, { parsers: PG_RAW_PARSERS });
      return { rows: rows as Record<string, unknown>[] };
    },
    async end() {},
  };
  client = guardSingleFlight(guardNodeWatermarks(raw), { onOverlap: "throw" });
});

type Write = Pick<AppSyncableRowEntry, "table" | "op" | "row" | "where">;
/** An app's write as the row routes hand it over, with a time that counts for nothing. */
const entry = (write: Write): AppSyncableRowEntry => ({
  timestamp: { wallTime: 1, counter: 0, nodeId: "ignored" },
  appId: "app",
  ...write,
});
const add = (who: SharedEntryWriter, name: string, row: Record<string, unknown>, when = {}) =>
  applierOf(who).apply(
    entry({ table: name, op: "insert", row: { ...row, deleted_at: null } }),
    when,
  );
const change = (
  who: SharedEntryWriter,
  name: string,
  id: string,
  patch: Record<string, unknown>,
  when = {},
  behindMs = 0,
) =>
  applierOf(who, behindMs).apply(
    entry({ table: name, op: "update", where: { id }, row: patch }),
    when,
  );
const remove = (who: SharedEntryWriter, name: string, id: string) =>
  applierOf(who).apply(entry({ table: name, op: "delete", where: { id } }));

async function entryOf(name: string, id: string) {
  const { rows } = await pg.query<Record<string, string | null>>(
    `SELECT * FROM ${stored(name)} WHERE id = $1`,
    [id],
  );
  expect(rows.length).toBeLessThanOrEqual(1);
  const row = rows[0];
  if (!row) return null;
  expect(row["user_id"]).toBe(SET);
  expect(row["node_id"]).toBe(deserializeHLC(row["updated_at"]!).nodeId);
  return row;
}

describe("the rule of a shared table", () => {
  it('lets only the author change an entry under "author", and an admin delete it', async () => {
    await add(ANNA, "results", { id: "1", title: "3:1" });
    for (const write of [
      () => add(BEN, "results", { id: "1", title: "0:9" }),
      () => add(BEN, "results", { id: "1", title: "0:9" }, { ifAbsent: true }),
      () => change(BEN, "results", "1", { title: "0:9" }),
      () => change(BEN, "results", "1", { title: "0:9" }, { ifUpdatedAt: "wrong" }),
      () => remove(BEN, "results", "1"),
      () => change(ADMIN, "results", "1", { title: "0:9" }),
      () => add(ADMIN, "results", { id: "1", title: "0:9" }),
    ]) {
      await expect(write()).rejects.toBeInstanceOf(NotTheAuthor);
    }
    expect(await entryOf("results", "1")).toMatchObject({ title: "3:1", created_by: "anna" });
    // A refusal leaves no transaction open for the next statement of the request.
    await expect(pg.query("SAVEPOINT open")).rejects.toThrow("transaction block");

    await expect(change(ANNA, "results", "1", { title: "3:2" })).resolves.toEqual({ changes: 1 });
    const own = await entryOf("results", "1");
    now += 1000;
    await expect(remove(ADMIN, "results", "1")).resolves.toEqual({ changes: 1 });
    const gone = await entryOf("results", "1");
    expect(gone).toMatchObject({ title: "3:2", note: null, created_by: "anna" });
    expect(gone!["deleted_at"]).toBe(gone!["updated_at"]);
    // The deletion leaves the times of the other fields.
    expect(gone!["_starkeep_field_hlcs"]).toContain(own!["updated_at"]!);
    // The ID keeps its author, also after the deletion.
    await expect(add(BEN, "results", { id: "1" })).rejects.toBeInstanceOf(NotTheAuthor);
    await expect(add(ADMIN, "results", { id: "1" })).rejects.toBeInstanceOf(NotTheAuthor);
    await expect(remove(ADMIN, "results", "1")).resolves.toEqual({
      changes: 0,
      skipped: "deleted",
    });
    await expect(add(ANNA, "results", { id: "1", title: "back" })).resolves.toEqual({ changes: 1 });
  });

  it('lets everybody change an entry under "everyone", and the author stays', async () => {
    await add(ANNA, "todos", { id: "1", title: "Milk" });
    await change(BEN, "todos", "1", { title: "Bread", created_by: "ben" });
    expect(await entryOf("todos", "1")).toMatchObject({ title: "Bread", created_by: "anna" });
    await remove(BEN, "todos", "1");
    await add(BEN, "todos", { id: "1", title: "Salt", created_by: "ben" });
    expect(await entryOf("todos", "1")).toMatchObject({
      title: "Salt",
      created_by: "anna",
      deleted_at: null,
    });
  });

  it("takes the author from the sign-in and never from the request", async () => {
    await add(BEN, "results", { id: "1", created_by: "anna", user_id: "anna" });
    expect(await entryOf("results", "1")).toMatchObject({ created_by: "ben" });
    await change(BEN, "results", "1", { title: "x", created_by: "anna", user_id: "anna" });
    expect(await entryOf("results", "1")).toMatchObject({ created_by: "ben", title: "x" });
  });

  it("writes nothing under a rule that it does not know, and still reads", async () => {
    for (const write of [
      () => add(ANNA, "scores", { id: "1" }),
      () => change(ADMIN, "scores", "1", {}),
      () => remove(ADMIN, "scores", "1"),
    ]) {
      await expect(write()).rejects.toBeInstanceOf(UnknownChangeRule);
    }
    const read = await applierOf(ANNA).runQuery("app", "scores", {
      mode: "rows",
      table: "scores",
      select: null,
      joins: [],
      where: [],
      order: [{ column: "id", direction: "asc", nulls: "last" }],
      limit: 10,
      pageToken: null,
      include: [],
    });
    expect(read).toMatchObject({ mode: "rows", rows: [] });
  });

  it("stores a column that has the name of a property of every object", async () => {
    await add(ANNA, "todos", { id: "1", constructor: "Lego" });
    expect(await entryOf("todos", "1")).toMatchObject({ constructor: "Lego" });
    await change(BEN, "todos", "1", { constructor: "Brio" });
    expect(await entryOf("todos", "1")).toMatchObject({ constructor: "Brio" });
  });

  it("judges one whole key, and never moves an entry to another one", async () => {
    await add(ANNA, "todos", { id: "1", title: "Milk" });
    const write = (over: Omit<Write, "table">) =>
      applierOf(ANNA).apply(entry({ table: "todos", ...over }));
    await expect(write({ op: "insert", row: { title: "x" } })).rejects.toThrow("whole key: id");
    await expect(write({ op: "delete", where: {} })).rejects.toThrow("whole key: id");
    await expect(write({ op: "delete", where: { id: "1", title: "Milk" } })).rejects.toThrow(
      "the key alone: id",
    );
    await expect(change(ANNA, "todos", "1", { id: "2" })).rejects.toThrow("never changes: id");
    await expect(change(ANNA, "todos", "1", { id: "1", note: "n" })).resolves.toEqual({
      changes: 1,
    });
    await expect(add(ANNA, "drafts", { id: "1" })).rejects.toThrow(
      'keeps no shared table "drafts"',
    );
  });

  it("answers the conditions of a write as for a person's own row", async () => {
    await expect(change(ANNA, "todos", "1", { title: "x" })).resolves.toMatchObject({
      skipped: "missing",
    });
    await expect(remove(ANNA, "todos", "1")).resolves.toMatchObject({ skipped: "missing" });
    await add(ANNA, "todos", { id: "1", title: "Milk" }, { ifAbsent: true });
    await expect(add(BEN, "todos", { id: "1" }, { ifAbsent: true })).resolves.toEqual({
      changes: 0,
      skipped: "live",
    });
    const { updated_at: first } = (await entryOf("todos", "1"))!;
    await expect(
      change(BEN, "todos", "1", { title: "Bread" }, { ifUpdatedAt: first }),
    ).resolves.toEqual({ changes: 1 });
    await expect(
      change(ANNA, "todos", "1", { title: "Salt" }, { ifUpdatedAt: first }),
    ).resolves.toEqual({ changes: 0, skipped: "stale" });
    await remove(ANNA, "todos", "1");
    await expect(change(BEN, "todos", "1", { title: "x" })).resolves.toMatchObject({
      skipped: "deleted",
    });
    await expect(add(BEN, "todos", { id: "1" }, { ifAbsent: true })).resolves.toMatchObject({
      skipped: "deleted",
    });
  });

  it("lands the later write of a container with a slow clock, and raises the marks of the set", async () => {
    await add(ANNA, "todos", { id: "1", title: "Milk" });
    const first = (await entryOf("todos", "1"))!["updated_at"]!;
    await expect(change(BEN, "todos", "1", { title: "Bread" }, {}, 60_000)).resolves.toEqual({
      changes: 1,
    });
    const second = (await entryOf("todos", "1"))!["updated_at"]!;
    expect(second > first).toBe(true);
    const { rows } = await pg.query(
      `SELECT user_id, table_name, node_id, updated_at FROM app_data.app___starkeep_node_watermarks
       ORDER BY node_id`,
    );
    const mark = { user_id: SET, table_name: "_starkeep_set_todos" };
    expect(rows).toEqual([
      { ...mark, node_id: "cloud-anna", updated_at: first },
      { ...mark, node_id: "cloud-ben", updated_at: second },
    ]);
  });
});

describe("the size of one entry", () => {
  /** What stays for the other columns beside an ID of one byte. */
  const REST = SHARED_ENTRY_MAX_BYTES - 1;

  it("ends at the limit, for a new entry and for one that several changes let grow", async () => {
    const full = { id: "1", title: "t".repeat(REST - 3), note: "abc" };
    await expect(add(ANNA, "todos", full)).resolves.toEqual({ changes: 1 });
    await expect(add(ANNA, "todos", { ...full, id: "22" })).rejects.toBeInstanceOf(EntryTooLarge);
    expect(await entryOf("todos", "22")).toBeNull();
    // The change is small, and the entry after it is too large. A text counts in UTF-8.
    for (const note of ["abcd", "\u00e9\u00e9"]) {
      await expect(change(BEN, "todos", "1", { note })).rejects.toBeInstanceOf(EntryTooLarge);
    }
    await expect(add(BEN, "todos", { id: "1", note: "abcd" })).rejects.toBeInstanceOf(
      EntryTooLarge,
    );
    expect(await entryOf("todos", "1")).toMatchObject({ note: "abc", created_by: "anna" });
    // Another text may take the place.
    await change(BEN, "todos", "1", { title: null, note: "n".repeat(REST) });
  });

  it("never stops a deletion, also of an entry from a time with a higher limit", async () => {
    await add(ANNA, "todos", { id: "1" });
    await pg.query(`UPDATE ${stored("todos")} SET note = repeat('n', $1::int)`, [
      SHARED_ENTRY_MAX_BYTES,
    ]);
    await expect(remove(BEN, "todos", "1")).resolves.toEqual({ changes: 1 });
  });

  it("is no answer about an entry that the person may not change", async () => {
    await add(ANNA, "results", { id: "1", title: "Anna's" });
    const long = { title: "x".repeat(SHARED_ENTRY_MAX_BYTES) };
    await expect(change(BEN, "results", "1", long)).rejects.toBeInstanceOf(NotTheAuthor);
  });
});

describe("two changes at the same moment", () => {
  /** Refuse the next COMMITs as DSQL does when `theirs` committed first. */
  function losesTo(theirs: () => Promise<unknown>, times = 1) {
    let left = times;
    const commits: string[] = [];
    before = async (sql) => {
      if (sql !== "COMMIT") return;
      commits.push(sql);
      if (left === 0) return;
      left -= 1;
      // Nothing of the loser stays, and the winner's write lands whole.
      await pg.query("ROLLBACK");
      await theirs();
      throw Object.assign(new Error("change conflicts with another transaction (OC000)"), {
        code: "40001",
      });
    };
    return commits;
  }
  /** What Ben stored through another container, past this file's client. */
  const theirs = async (name: string, id: string, set: Record<string, string | null>) => {
    const at = serializeHLC({ wallTime: now + 5, counter: 0, nodeId: "c2" });
    const row = Object.entries({ updated_at: at, ...set });
    const columns = row.map(([c]) => c);
    await pg.query(
      `INSERT INTO ${stored(name)} (user_id, id, node_id, created_by, ${columns.join(", ")})
       VALUES ('${SET}', $1, 'c2', 'ben', ${columns.map((_, i) => `$${i + 2}`).join(", ")})
       ON CONFLICT (user_id, id) DO UPDATE SET node_id = 'c2',
         ${columns.map((c) => `${c} = excluded.${c}`).join(", ")}`,
      [id, ...row.map(([, value]) => value)],
    );
  };

  it("keeps both changes of different fields", async () => {
    await add(ANNA, "todos", { id: "1", title: "Milk", note: "two" });
    const commits = losesTo(() => theirs("todos", "1", { note: "three" }));
    await expect(change(ANNA, "todos", "1", { title: "Bread" })).resolves.toEqual({ changes: 1 });
    expect(commits).toHaveLength(2);
    const row = (await entryOf("todos", "1"))!;
    expect(row).toMatchObject({ title: "Bread", note: "three", created_by: "anna" });
    expect(deserializeHLC(row["updated_at"]!).wallTime).toBe(now + 5);
  });

  it("answers a change that named the entry's time with stale", async () => {
    await add(ANNA, "todos", { id: "1", title: "Milk" });
    const { updated_at } = (await entryOf("todos", "1"))!;
    losesTo(() => theirs("todos", "1", { title: "Theirs" }));
    await expect(
      change(ANNA, "todos", "1", { title: "Mine" }, { ifUpdatedAt: updated_at }),
    ).resolves.toEqual({ changes: 0, skipped: "stale" });
    expect(await entryOf("todos", "1")).toMatchObject({ title: "Theirs" });
  });

  it("never brings back an entry that somebody deleted in between", async () => {
    await add(ANNA, "todos", { id: "1", title: "Milk" });
    losesTo(() => theirs("todos", "1", { deleted_at: "then" }));
    await expect(change(ANNA, "todos", "1", { title: "Mine" })).resolves.toEqual({
      changes: 0,
      skipped: "deleted",
    });
    expect(await entryOf("todos", "1")).toMatchObject({ title: "Milk", deleted_at: "then" });
  });

  it("gives an ID that two people add to the first one", async () => {
    losesTo(() => theirs("results", "1", { title: "Ben's" }));
    await expect(add(ANNA, "results", { id: "1", title: "Anna's" })).rejects.toBeInstanceOf(
      NotTheAuthor,
    );
    expect(await entryOf("results", "1")).toMatchObject({ title: "Ben's", created_by: "ben" });

    losesTo(() => theirs("todos", "1", { title: "Ben's" }));
    await expect(
      add(ANNA, "todos", { id: "1", title: "Anna's" }, { ifAbsent: true }),
    ).resolves.toEqual({ changes: 0, skipped: "live" });
    expect(await entryOf("todos", "1")).toMatchObject({ title: "Ben's", created_by: "ben" });
  });

  it("gives up after six conflicts and stores nothing", async () => {
    await add(ANNA, "todos", { id: "1", title: "Milk" });
    const commits = losesTo(async () => {}, 100);
    const failure = await change(ANNA, "todos", "1", { title: "Mine" }).catch((e: unknown) => e);
    expect(isRetryableDsqlConflict(failure)).toBe(true);
    expect(commits).toHaveLength(6);
    expect(await entryOf("todos", "1")).toMatchObject({ title: "Milk" });
  });

  /** Let the other write land between the read and the write, outside this transaction. */
  function meetsBeforeTheWrite(other: () => Promise<unknown>) {
    let once = true;
    before = async (sql) => {
      if (!once || !/^update/i.test(sql)) return;
      once = false;
      await pg.query("ROLLBACK");
      await other();
      await pg.query("BEGIN");
    };
  }

  it("counts the other person's change for the size of the entry", async () => {
    await add(ANNA, "todos", { id: "1" });
    meetsBeforeTheWrite(() =>
      theirs("todos", "1", { note: "n".repeat(SHARED_ENTRY_MAX_BYTES - 1) }),
    );
    await expect(change(ANNA, "todos", "1", { title: "x" })).rejects.toBeInstanceOf(EntryTooLarge);
    expect(await entryOf("todos", "1")).toMatchObject({ title: null });
  });

  it("starts again when the entry is no longer the one it read", async () => {
    await add(ANNA, "todos", { id: "1", title: "Milk" });
    meetsBeforeTheWrite(() => theirs("todos", "1", { note: "theirs" }));
    await expect(change(ANNA, "todos", "1", { title: "Mine" })).resolves.toEqual({ changes: 1 });
    const row = (await entryOf("todos", "1"))!;
    expect(row).toMatchObject({ title: "Mine", note: "theirs" });
    // The note keeps the time of the other change, which only a second read shows.
    const { fields, rest } = JSON.parse(row["_starkeep_field_hlcs"]!) as {
      fields: Record<string, string>;
      rest: string;
    };
    expect(deserializeHLC(fields["note"] ?? rest).nodeId).toBe("c2");
  });

  it("never writes over an entry that turned into another person's", async () => {
    await add(ANNA, "results", { id: "1", title: "Anna's" });
    meetsBeforeTheWrite(() =>
      pg.query(`UPDATE ${stored("results")} SET created_by = 'ben', title = 'Ben''s'`),
    );
    await expect(change(ANNA, "results", "1", { title: "x" })).rejects.toBeInstanceOf(NotTheAuthor);
    expect(await entryOf("results", "1")).toMatchObject({ title: "Ben's", created_by: "ben" });
  });
});

describe("a field that an update of the app added", () => {
  /** The update puts the new column after the author's. */
  const update = async () => {
    await pg.exec(`ALTER TABLE ${stored("results")} ADD COLUMN due TEXT`);
    const results = APP.tables[0]!;
    const due = { name: "due", type: "text", notNull: false } as const;
    return { ...APP, tables: [{ ...results, columns: [...results.columns, due], added: ["due"] }] };
  };
  const applierAfter = (app: AppSyncableNamespace, writer: SharedEntryWriter) =>
    new DsqlSharedEntryApplier(
      client,
      app,
      SET,
      writer,
      createHLCClock({ nodeId: "cloud", wallClockFunction: () => now }),
    );
  const hlcsOf = async (id: string) =>
    JSON.parse((await entryOf("results", id))!["_starkeep_field_hlcs"]!) as {
      rest: string;
      fields: Record<string, string>;
    };

  it("stays apart from the fields that nobody has set, and an older page keeps its value", async () => {
    await add(ANNA, "results", { id: "1", title: "3:1" });
    const app = await update();
    const anna = applierAfter(app, ANNA);
    const put = (row: Record<string, unknown>) =>
      anna.apply(entry({ table: "results", op: "insert", row: { ...row, deleted_at: null } }), {});
    await put({ id: "1", title: "3:2" });
    expect((await hlcsOf("1")).fields["due"]).toBe("");
    await put({ id: "1", due: "Friday" });
    const { updated_at } = (await entryOf("results", "1"))!;
    expect((await hlcsOf("1")).fields["due"]).toBe(updated_at);
    await put({ id: "1", title: "4:2" });
    expect(await entryOf("results", "1")).toMatchObject({ title: "4:2", due: "Friday" });
    expect((await hlcsOf("1")).fields["due"]).toBe(updated_at);
  });

  it("gives nobody a way to the author, the owner or another member's entry", async () => {
    await add(ANNA, "results", { id: "1", title: "3:1" });
    const app = await update();
    const ben = applierAfter(app, BEN);
    const before = await entryOf("results", "1");
    for (const op of ["insert", "update"] as const) {
      const named =
        op === "insert"
          ? { row: { id: "1", due: "x" } }
          : { where: { id: "1" }, row: { due: "x" } };
      await expect(ben.apply(entry({ table: "results", op, ...named }), {})).rejects.toThrow(
        NotTheAuthor,
      );
    }
    expect(await entryOf("results", "1")).toEqual(before);
    const forged = { id: "2", due: "x", created_by: "anna", deleted_at: null };
    await ben.apply(entry({ table: "results", op: "insert", row: forged }), {});
    expect(await entryOf("results", "2")).toMatchObject({ due: "x", created_by: "ben" });
    const { fields } = await hlcsOf("2");
    expect(Object.keys(fields)).not.toEqual(expect.arrayContaining(["created_by"]));
    expect(Object.keys(fields)).not.toEqual(expect.arrayContaining(["user_id"]));
  });

  it("counts for the size of the entry", async () => {
    await add(ANNA, "results", { id: "1", title: "3:1" });
    const anna = applierAfter(await update(), ANNA);
    const row = { due: "x".repeat(SHARED_ENTRY_MAX_BYTES) };
    await expect(
      anna.apply(entry({ table: "results", op: "update", where: { id: "1" }, row }), {}),
    ).rejects.toThrow(EntryTooLarge);
  });
});

describe("the walls around the set", () => {
  it("keeps apart one ID of two people and of the set, in one app", async () => {
    const { changeBy: _rule, ...todos } = APP.tables[1]!;
    const personal = { ...APP, tables: [todos], tableNames: ["todos"] };
    const own = (person: string) =>
      new DsqlAppSyncableApplier(client, { get: () => personal, list: () => [personal] }, person);
    const time = (wallTime: number) => ({ wallTime, counter: 0, nodeId: "phone" });
    for (const person of ["anna", "ben"]) {
      const row = { id: "1", title: person, updated_at: serializeHLC(time(5)), deleted_at: null };
      await own(person).apply(
        { timestamp: time(5), appId: "app", table: "todos", op: "insert", row },
        {},
      );
    }
    await add(BEN, "todos", { id: "1", title: "ours" });
    await change(ANNA, "todos", "1", { note: "ours" });
    const { rows } = await pg.query(
      `SELECT user_id, title, note FROM app_data.app__todos ORDER BY user_id`,
    );
    expect(rows).toEqual([
      { user_id: "anna", title: "anna", note: null },
      { user_id: "ben", title: "ben", note: null },
    ]);
    await own("anna").apply(
      { timestamp: time(6), appId: "app", table: "todos", op: "delete", where: { id: "1" } },
      {},
    );
    expect(await entryOf("todos", "1")).toMatchObject({ title: "ours", deleted_at: null });
  });

  it("reads an app's shared tables from their own column, and none without it", async () => {
    await pg.exec(`DROP SCHEMA app_data CASCADE`);
    await createCloudSchema(pg);
    await pg.query(
      `INSERT INTO platform.app_syncable_namespaces
         (app_id, tables_json, files_enabled, shared_tables_json)
       VALUES ('app', '[]', false, $1), ('other', $1, false, NULL), ('empty', $1, false, '[]')`,
      [JSON.stringify([table("todos", "everyone")])],
    );
    expect(await loadSharedNamespace(client, "app")).toMatchObject({
      appId: "app",
      tableNames: ["todos"],
    });
    for (const app of ["other", "empty", "unknown"]) {
      expect(await loadSharedNamespace(client, app)).toBeNull();
    }
  });
});

describe("any order of writes", () => {
  /** The rule in the plainest form: one entry, or nothing yet. */
  interface Plain {
    author: string;
    title: string | null;
    live: boolean;
  }
  const PEOPLE = [ANNA, BEN, ADMIN];
  const ACTIONS = ["put", "add", "change", "delete"] as const;
  type Action = (typeof ACTIONS)[number];

  function plainly(
    held: Plain | null,
    rule: string,
    who: SharedEntryWriter,
    action: Action,
    title: string,
  ): { entry: Plain | null; answer: string } {
    if (held && rule === "author" && held.author !== who.personId) {
      if (!(action === "delete" && who.mayDeleteAny)) return { entry: held, answer: "not-author" };
    }
    if (action === "add" && held) return { entry: held, answer: held.live ? "live" : "deleted" };
    if (action === "put" || action === "add") {
      return { entry: { author: held?.author ?? who.personId, title, live: true }, answer: "ok" };
    }
    if (!held) return { entry: held, answer: "missing" };
    if (!held.live) return { entry: held, answer: "deleted" };
    return action === "delete"
      ? { entry: { ...held, live: false }, answer: "ok" }
      : { entry: { ...held, title }, answer: "ok" };
  }

  /** Numbers that a failure can repeat (mulberry32). */
  function numbers(seed: number) {
    let a = seed;
    return (below: number) => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
    };
  }

  it("ends as the plain rule says, 2,000 times", async () => {
    for (let run = 0; run < 2_000; run += 1) {
      const next = numbers(run);
      const name = next(2) === 0 ? "results" : "todos";
      const rule = name === "results" ? "author" : "everyone";
      const id = `run-${run}`;
      let expected: Plain | null = null;
      const history: string[] = [];
      for (let step = 0; step < 6; step += 1) {
        const who = PEOPLE[next(PEOPLE.length)]!;
        const action = ACTIONS[next(ACTIONS.length)]!;
        const title = `t${step}`;
        now += next(3) - 1;
        history.push(`${who.personId} ${action}`);
        const plain = plainly(expected, rule, who, action, title);
        const write =
          action === "put"
            ? add(who, name, { id, title, created_by: "forged" })
            : action === "add"
              ? add(who, name, { id, title }, { ifAbsent: true })
              : action === "change"
                ? change(who, name, id, { title, created_by: "forged" })
                : remove(who, name, id);
        const answer = await write.then(
          (outcome) => outcome.skipped ?? "ok",
          (err: unknown) => {
            if (err instanceof NotTheAuthor) return "not-author";
            throw err;
          },
        );
        const label = `run ${run}, ${rule}: ${history.join(", ")}`;
        expect(answer, label).toBe(plain.answer);
        expected = plain.entry;
        const row = await entryOf(name, id);
        const shown = row && {
          author: row["created_by"],
          title: row["title"],
          live: row["deleted_at"] === null,
        };
        expect(shown, label).toEqual(expected);
      }
    }
  }, 300_000);
});
