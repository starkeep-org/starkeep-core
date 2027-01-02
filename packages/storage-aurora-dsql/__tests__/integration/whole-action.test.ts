/**
 * One change that finishes the whole action (STA-679): what the store does with
 * the entries that belong to another one, and with the numbers.
 *
 * As in `app-shared-entries.test.ts`, PGlite shows no conflict at COMMIT, so the
 * tests make one up. Its unique index refuses a taken number as DSQL's does.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createHLCClock, deserializeHLC, type HLCClock } from "@starkeep/protocol-primitives";
import { sharedTableInfo } from "@starkeep/common-data-api";
import type { AppSyncableRowEntry } from "@starkeep/sync-engine";
import {
  DsqlSharedEntryApplier,
  NotTheAuthor,
  ParentDeleted,
  type SharedEntryWriter,
} from "../../src/app-syncable/apply-shared.js";
import { PARTS_AT_ONCE } from "../../src/app-syncable/whole-action.js";
import type { DatabaseClient } from "../../src/types.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { isRetryableDsqlConflict } from "../../src/occ-retry.js";
import { guardSingleFlight } from "../../src/single-flight.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { createAppNodeWatermarks } from "../pg-cloud-schema.js";
import { createDatabasePool } from "../pglite-pool.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const SET = "set-1";
const ANNA: SharedEntryWriter = { personId: "anna", mayWrite: true, mayDeleteAny: false };
const BEN: SharedEntryWriter = { personId: "ben", mayWrite: true, mayDeleteAny: false };

const column = (name: string, type: "text" | "integer" = "text", primaryKey = false) =>
  ({ name, type, notNull: primaryKey, primaryKey }) as const;
const id = column("id", "text", true);
const TABLES = [
  sharedTableInfo({
    name: "tasks",
    changeBy: "everyone",
    numberedBy: "number",
    columns: [id, column("title"), column("number", "integer")],
  }),
  sharedTableInfo({
    name: "comments",
    changeBy: "author",
    belongsTo: [{ table: "tasks", field: "task_id" }],
    columns: [id, column("body"), column("task_id")],
  }),
  // Two fields for one table, and a key of two columns.
  sharedTableInfo({
    name: "links",
    changeBy: "everyone",
    belongsTo: [
      { table: "tasks", field: "from_id" },
      { table: "tasks", field: "to_id" },
    ],
    columns: [
      column("from_id", "text", true),
      column("place", "integer", true),
      column("to_id"),
      column("note"),
    ],
  }),
  sharedTableInfo({
    name: "labels",
    changeBy: "everyone",
    columns: [id, column("body"), column("task_id")],
  }),
];
const stored = (name: string) => `app_data.app___starkeep_set_${name}`;

let pg: PGlite;
let client: DatabaseClient;
let before: (text: string) => Promise<void> | void;
let sent: string[];
let clocks: Map<string, HLCClock>;
/** The wall time of every clock. */
const NOW = 1_000_000;

beforeEach(async () => {
  pg = await takeDatabase();
  clocks = new Map();
  before = () => {};
  sent = [];
  await pg.exec(`CREATE SCHEMA app_data;`);
  for (const { name, columns, pkColumns } of TABLES) {
    const own = columns.map((c) => `${c.name} ${c.type}${c.notNull ? " NOT NULL" : ""}`);
    await pg.exec(
      `CREATE TABLE ${stored(name)} (user_id TEXT NOT NULL, ${own.join(", ")},
         _starkeep_field_hlcs TEXT,
         PRIMARY KEY (user_id, ${pkColumns.join(", ")}));`,
    );
  }
  await pg.exec(
    `CREATE UNIQUE INDEX "tasks$number$number" ON ${stored("tasks")} (user_id, number)`,
  );
  await createAppNodeWatermarks(pg, "app_data.app__");
  const raw: DatabaseClient = {
    async query(sql: string, values?: unknown[]) {
      sent.push(sql);
      await before(sql);
      const { rows } = await pg.query(sql, values, { parsers: PG_RAW_PARSERS });
      return { rows: rows as Record<string, unknown>[] };
    },
    async end() {},
  };
  client = guardSingleFlight(guardNodeWatermarks(raw), { onOverlap: "throw" });
});

/** Each person's requests reach one container, which keeps the clock of the set. */
function clockOf({ personId }: SharedEntryWriter): HLCClock {
  const clock =
    clocks.get(personId) ??
    createHLCClock({ nodeId: `cloud-${personId}`, wallClockFunction: () => NOW });
  clocks.set(personId, clock);
  return clock;
}
const store = (
  who: SharedEntryWriter,
  write: Pick<AppSyncableRowEntry, "table" | "op" | "row" | "where">,
) =>
  new DsqlSharedEntryApplier(
    client,
    { appId: "app", tables: TABLES, filesEnabled: false, tableNames: TABLES.map((t) => t.name) },
    SET,
    who,
    clockOf(who),
  ).apply({ timestamp: { wallTime: 1, counter: 0, nodeId: "ignored" }, appId: "app", ...write });
const add = (who: SharedEntryWriter, table: string, row: Record<string, unknown>) =>
  store(who, { table, op: "insert", row: { ...row, deleted_at: null } });
const change = (who: SharedEntryWriter, table: string, key: string, row: Record<string, unknown>) =>
  store(who, { table, op: "update", where: { id: key }, row });
const remove = (who: SharedEntryWriter, table: string, where: Record<string, unknown>) =>
  store(who, { table, op: "delete", where });

const rowsOf = async (name: string) =>
  (await pg.query<Record<string, unknown>>(`SELECT * FROM ${stored(name)} ORDER BY 2, 3`)).rows;
const live = async (name: string, field = "id") =>
  (await rowsOf(name)).filter((r) => r["deleted_at"] === null).map((r) => r[field]);
const numbers = async () =>
  Object.fromEntries((await rowsOf("tasks")).map((r) => [r["id"], r["number"]]));

/** Comments on the task `t1`, past the store. */
const manyComments = (count: number) =>
  pg.query(
    `INSERT INTO ${stored("comments")}
       (user_id, id, task_id, body, updated_at, node_id, created_by)
     SELECT $1, 'c' || i, 't1', 'x', '0000000f4240:0000:old', 'old', 'ben'
     FROM generate_series(1, $2::int) i`,
    [SET, count],
  );

/** Refuse the next COMMITs as DSQL does when `theirs` committed first. */
function losesTo(theirs: () => Promise<unknown>, times = 1) {
  let left = times;
  before = async (sql) => {
    if (sql !== "COMMIT" || left === 0) return;
    left -= 1;
    await pg.query("ROLLBACK");
    await theirs();
    throw Object.assign(new Error("change conflicts with another transaction (OC000)"), {
      code: "40001",
    });
  };
}

describe("the entries that belong to a deleted one", () => {
  it("go with it, each at a time of its own, and raise the marks", async () => {
    await add(ANNA, "tasks", { id: "t1" });
    await add(ANNA, "tasks", { id: "t2" });
    for (const [key, task] of [
      ["c1", "t1"],
      ["c2", "t1"],
      ["c3", "t2"],
    ]) {
      await add(BEN, "comments", { id: key, task_id: task });
    }
    await add(BEN, "labels", { id: "l1", task_id: "t1" });
    await remove(ANNA, "tasks", { id: "t1" });
    expect(await live("tasks")).toEqual(["t2"]);
    expect(await live("comments")).toEqual(["c3"]);
    expect(await live("labels")).toEqual(["l1"]);

    const gone = (await rowsOf("comments")).slice(0, 2);
    for (const row of gone) {
      expect(row).toMatchObject({ created_by: "ben", deleted_at: row["updated_at"] });
      expect(row["node_id"]).toBe(deserializeHLC(String(row["updated_at"])).nodeId);
    }
    expect(new Set(gone.map((r) => r["updated_at"])).size).toBe(2);
    const { rows } = await pg.query<{ updated_at: string }>(
      `SELECT updated_at FROM app_data.app___starkeep_node_watermarks
       WHERE table_name = '_starkeep_set_comments' AND node_id = 'cloud-anna'`,
    );
    expect(rows[0]!.updated_at).toBe(gone.map((r) => String(r["updated_at"])).sort()[1]);
  });

  it("record the time of the deletion and keep those of their other fields", async () => {
    await add(ANNA, "tasks", { id: "t1" });
    await add(BEN, "comments", { id: "c1", task_id: "t1", body: "Hi" });
    const first = (await rowsOf("comments"))[0]!["updated_at"];
    await remove(ANNA, "tasks", { id: "t1" });
    const [row] = await rowsOf("comments");
    const hlcs = JSON.parse(String(row!["_starkeep_field_hlcs"]));
    expect(hlcs).toMatchObject({ at: row!["updated_at"], rest: first });
    expect(hlcs.fields).toEqual({ deleted_at: row!["updated_at"] });
  });

  it("go once although two fields name the deleted one, also with a key of two columns", async () => {
    for (const key of ["t1", "t2", "t3"]) await add(ANNA, "tasks", { id: key });
    await add(ANNA, "links", { from_id: "t1", place: 1, to_id: "t1" });
    await add(ANNA, "links", { from_id: "t1", place: 2, to_id: "t2" });
    await add(ANNA, "links", { from_id: "t2", place: 1, to_id: "t1" });
    await add(ANNA, "links", { from_id: "t2", place: 2, to_id: "t3" });
    await remove(BEN, "tasks", { id: "t1" });
    const left = (await rowsOf("links")).filter((r) => r["deleted_at"] === null);
    expect(left).toMatchObject([{ from_id: "t2", place: 2, to_id: "t3" }]);
  });

  it.each([
    [0.8 * PARTS_AT_ONCE, 0.9 * PARTS_AT_ONCE],
    [0.9 * PARTS_AT_ONCE, 1_200],
  ])("go all although %i of %i name the deleted one in both fields", async (both, all) => {
    await add(ANNA, "tasks", { id: "t1" });
    await pg.query(
      `INSERT INTO ${stored("links")}
         (user_id, from_id, place, to_id, updated_at, node_id, created_by)
       SELECT $1, CASE WHEN i <= $2::int THEN 't1' ELSE 't2' END, i, 't1',
         '0000000f4240:0000:old', 'old', 'ben'
       FROM generate_series(1, $3::int) i`,
      [SET, both, all],
    );
    await remove(ANNA, "tasks", { id: "t1" });
    expect(await live("links", "place")).toEqual([]);
  });

  it("go in their own set alone, also when another one holds the same keys", async () => {
    await add(ANNA, "tasks", { id: "t1" });
    await manyComments(2);
    await pg.query(
      `INSERT INTO ${stored("comments")}
         (user_id, id, task_id, body, updated_at, node_id, created_by)
       SELECT 'set-2', id, task_id, body, updated_at, node_id, created_by
       FROM ${stored("comments")}`,
    );
    await remove(ANNA, "tasks", { id: "t1" });
    const left = (await rowsOf("comments")).filter((r) => r["deleted_at"] === null);
    expect(left.map((r) => [r["user_id"], r["id"]])).toEqual([
      ["set-2", "c1"],
      ["set-2", "c2"],
    ]);
  });

  it("stay with a deletion that the person may not make", async () => {
    await add(ANNA, "tasks", { id: "t1" });
    await add(BEN, "comments", { id: "c1", task_id: "t1" });
    const reader = { ...ANNA, mayWrite: false };
    await expect(remove(reader, "tasks", { id: "t1" })).rejects.toThrow("only read");
    await expect(remove(ANNA, "comments", { id: "c1" })).rejects.toBeInstanceOf(NotTheAuthor);
    expect(await live("comments")).toEqual(["c1"]);
  });

  it("go in several transactions when there are 1,200, and the same change goes on after a failure", async () => {
    await add(ANNA, "tasks", { id: "t1" });
    await manyComments(1_200);
    let commits = 0;
    before = (sql) => {
      if (sql === "COMMIT" && ++commits === 2) throw new Error("Connection terminated");
    };
    await expect(remove(ANNA, "tasks", { id: "t1" })).rejects.toThrow("Connection terminated");
    expect(await live("tasks")).toEqual(["t1"]);
    expect(await live("comments")).toHaveLength(1_200 - PARTS_AT_ONCE);

    commits = 10;
    await expect(remove(ANNA, "tasks", { id: "t1" })).resolves.toEqual({ changes: 1 });
    expect(commits).toBe(10 + Math.ceil(1_200 / PARTS_AT_ONCE) - 1);
    expect(await live("tasks")).toEqual([]);
    expect(await live("comments")).toEqual([]);
    const times = (await rowsOf("comments")).map((r) => r["updated_at"]);
    expect(new Set(times).size).toBe(1_200);
  });

  it("go in one transaction up to the limit", async () => {
    await add(ANNA, "tasks", { id: "t1" });
    await manyComments(PARTS_AT_ONCE);
    sent = [];
    await remove(ANNA, "tasks", { id: "t1" });
    expect(sent.filter((sql) => sql === "COMMIT")).toHaveLength(1);
    expect(await live("comments")).toEqual([]);
  });

  it("include one that landed just before the deletion", async () => {
    await add(ANNA, "tasks", { id: "t1" });
    losesTo(() => manyComments(1));
    await remove(ANNA, "tasks", { id: "t1" });
    expect(await live("comments")).toEqual([]);
  });
});

describe("an entry that belongs to a deleted one", () => {
  beforeEach(async () => {
    await add(ANNA, "tasks", { id: "t1" });
    await add(ANNA, "tasks", { id: "t2" });
    await add(BEN, "comments", { id: "c1", task_id: "t1" });
    await add(BEN, "comments", { id: "c2", task_id: "t2" });
    await remove(ANNA, "tasks", { id: "t1" });
  });

  it("gets refused as a new one, as an earlier one, and after a move", async () => {
    for (const write of [
      () => add(BEN, "comments", { id: "c3", task_id: "t1" }),
      () => add(BEN, "comments", { id: "c1", task_id: "t1" }),
      () => change(BEN, "comments", "c2", { task_id: "t1" }),
    ]) {
      await expect(write()).rejects.toBeInstanceOf(ParentDeleted);
    }
    expect(await live("comments")).toEqual(["c2"]);
  });

  it("tells a person who may not change it nothing about the deletion", async () => {
    await expect(change(ANNA, "comments", "c2", { task_id: "t1" })).rejects.toBeInstanceOf(
      NotTheAuthor,
    );
  });

  it("gets refused when the deletion lands during the write", async () => {
    losesTo(() =>
      pg.query(`UPDATE ${stored("tasks")} SET deleted_at = updated_at WHERE id = 't2'`),
    );
    await expect(add(BEN, "comments", { id: "c4", task_id: "t2" })).rejects.toBeInstanceOf(
      ParentDeleted,
    );
  });

  it("locks the other entry, so that a deletion at the same moment meets the write", async () => {
    sent = [];
    await add(BEN, "comments", { id: "c5", task_id: "t2" });
    expect(sent.filter((sql) => /for update$/.test(sql))).toHaveLength(1);
  });

  it("stays when the other one never arrived, or when it names none", async () => {
    await add(BEN, "comments", { id: "c6", task_id: "t9" });
    await add(BEN, "comments", { id: "c7" });
    expect(await live("comments")).toEqual(["c2", "c6", "c7"]);
  });
});

describe("the numbers of a group", () => {
  it("count up, and no value of the app changes one", async () => {
    await add(ANNA, "tasks", { id: "a", number: 9 });
    await add(BEN, "tasks", { id: "b" });
    await change(BEN, "tasks", "a", { title: "x", number: 7 });
    await remove(ANNA, "tasks", { id: "b" });
    await add(BEN, "tasks", { id: "c" });
    await add(BEN, "tasks", { id: "b" });
    expect(await numbers()).toEqual({ a: 1, b: 2, c: 3 });
  });

  it("go to an older entry with its next change, and not with its deletion", async () => {
    await add(ANNA, "tasks", { id: "a" });
    for (const key of ["old", "older"]) {
      await pg.query(
        `INSERT INTO ${stored("tasks")} (user_id, id, updated_at, node_id, created_by)
         VALUES ($1, $2, '000000000001:0000:old', 'old', 'anna')`,
        [SET, key],
      );
    }
    await change(ANNA, "tasks", "old", { title: "x" });
    await remove(ANNA, "tasks", { id: "older" });
    expect(await numbers()).toEqual({ a: 1, old: 2, older: null });
    const old = (await rowsOf("tasks")).find((r) => r["id"] === "old")!;
    const { fields } = JSON.parse(String(old["_starkeep_field_hlcs"]));
    // The browsers take the number over an empty value that has an older time.
    expect(fields).toEqual({ title: old["updated_at"], number: old["updated_at"] });
  });

  const takes = (key: string, number: number) => () =>
    pg.query(
      `INSERT INTO ${stored("tasks")} (user_id, id, number, updated_at, node_id, created_by)
       VALUES ($1, $2, $3, '000000000001:0000:old', 'old', 'ben')`,
      [SET, key, number],
    );

  it("go on after another entry took the number at the same moment", async () => {
    losesTo(takes("theirs", 1));
    await add(ANNA, "tasks", { id: "ours" });
    expect(await numbers()).toEqual({ theirs: 1, ours: 2 });
  });

  it("go on after the unique index refused a number", async () => {
    let refused = 0;
    before = (sql) => {
      if (!sql.startsWith("insert into") || !sql.includes("_set_tasks") || refused > 0) return;
      refused += 1;
      throw Object.assign(new Error("duplicate key value violates unique constraint"), {
        code: "23505",
        constraint: "tasks$number$number",
      });
    };
    await add(ANNA, "tasks", { id: "a" });
    expect(refused).toBe(1);
    expect(await numbers()).toEqual({ a: 1 });
  });

  it("end in a conflict that the app can repeat, and no other unique index does", async () => {
    const refuse = (constraint: string) => {
      before = (sql) => {
        if (!sql.startsWith("insert into") || !sql.includes("_set_tasks")) return;
        throw Object.assign(new Error("duplicate key"), { code: "23505", constraint });
      };
      return add(ANNA, "tasks", { id: "a" }).then(
        () => null,
        (error: unknown) => error,
      );
    };
    expect(isRetryableDsqlConflict(await refuse("tasks$number$number"))).toBe(true);
    expect(isRetryableDsqlConflict(await refuse("tasks$title"))).toBe(false);
    expect(await numbers()).toEqual({});
  }, 20_000);
});

describe("a table without links and numbers", () => {
  it("takes the statements of one entry and no more", async () => {
    const count = async (write: () => Promise<unknown>) => {
      sent = [];
      await write();
      return sent.map((sql) => sql.split(" ")[0]!.toLowerCase());
    };
    const insert = ["begin", "select", "insert", "insert", "commit"];
    const update = ["begin", "select", "update", "insert", "commit"];
    expect(await count(() => add(ANNA, "labels", { id: "1", task_id: "t1" }))).toEqual(insert);
    expect(await count(() => change(BEN, "labels", "1", { body: "x" }))).toEqual(update);
    expect(await count(() => remove(BEN, "labels", { id: "1" }))).toEqual(update);
  });
});

describe("the code that stores one entry", () => {
  it("has no other caller", () => {
    const folder = join(import.meta.dirname, "../../src/app-syncable");
    const callers = readdirSync(folder).filter((file) =>
      /\bawait storeSharedEntry\(|return storeSharedEntry\(/.test(
        readFileSync(join(folder, file), "utf8"),
      ),
    );
    expect(callers.sort()).toEqual(["whole-action.ts"]);
  });
});
