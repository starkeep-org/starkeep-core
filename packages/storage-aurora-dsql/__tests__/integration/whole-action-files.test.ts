/** The files of deleted entries (STA-679): which IDs the caller gets, and when. */
import type { PGlite } from "@electric-sql/pglite";
import type { DeclaredSharedTable } from "@starkeep/common-data-api";
import { createHLCClock } from "@starkeep/protocol-primitives";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { DsqlSharedEntryApplier } from "../../src/app-syncable/apply-shared.js";
import { loadGroupNamespace } from "../../src/app-syncable/namespace.js";
import { PARTS_AT_ONCE } from "../../src/app-syncable/whole-action.js";
import type { DatabaseClient } from "../../src/types.js";
import { createDatabasePool } from "../pglite-pool.js";
import { guardedClient, installSharedTables } from "../shared-entries-cloud.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const GROUP = "set-00000000-0000-4000-8000-000000000001";
const OTHER = "set-00000000-0000-4000-8000-000000000002";
const FILES = "app_data.app___starkeep_shared_files";
const columns = [
  { name: "id", type: "text", primaryKey: true, notNull: true },
  { name: "task_id", type: "text" },
] as const;
const TABLES: DeclaredSharedTable[] = [
  { name: "tasks", in: "groups", changeBy: "everyone", columns },
  {
    name: "attachments",
    in: "groups",
    changeBy: "everyone",
    belongsTo: [{ table: "tasks", field: "task_id" }],
    holdsFiles: true,
    columns,
  },
];

let pg: PGlite;
let client: DatabaseClient;
let before: (sql: string) => void;
let gone: string[][];

beforeEach(async () => {
  pg = await takeDatabase();
  await installSharedTables(pg, "app", TABLES);
  await pg.exec(`
    CREATE TABLE ${FILES} (user_id text NOT NULL, id text NOT NULL, kept_at timestamptz,
      removed_at timestamptz, PRIMARY KEY (user_id, id))`);
  before = () => {};
  gone = [];
  client = guardedClient(pg, (sql) => before(sql));
  await apply("insert", "tasks", "t1");
});

async function apply(op: "insert" | "delete", table: string, id: string) {
  const clock = createHLCClock({ nodeId: "cloud" });
  const namespace = (await loadGroupNamespace(client, "app"))!;
  const writer = { personId: "anna", mayWrite: true, mayDeleteAny: false };
  const applier = new DsqlSharedEntryApplier(client, namespace, GROUP, writer, clock, (ids) =>
    gone.push([...ids]),
  );
  return applier.apply({
    appId: "app",
    table,
    op,
    timestamp: { wallTime: 1, counter: 0, nodeId: "ignored" },
    ...(op === "insert"
      ? { row: { id, task_id: table === "tasks" ? null : "t1", deleted_at: null } }
      : { where: { id } }),
  });
}
const keepFiles = (group: string, count: number) =>
  pg.query(
    `INSERT INTO ${FILES} (user_id, id, kept_at)
     SELECT $1, 'f' || n, now() FROM generate_series(1, $2::int) AS n`,
    [group, count],
  );
const left = async (group: string) =>
  (
    await pg.query<{ id: string }>(
      `SELECT id FROM ${FILES} WHERE user_id = $1 AND removed_at IS NULL ORDER BY id`,
      [group],
    )
  ).rows.map((row) => row.id);

describe("the files of deleted entries", () => {
  it("go in the group of the entry alone, and once", async () => {
    for (const group of [GROUP, OTHER]) await keepFiles(group, 2);
    await apply("insert", "attachments", "f1");
    await apply("delete", "tasks", "t1");
    expect(gone).toEqual([["f1"]]);
    expect([await left(GROUP), await left(OTHER)]).toEqual([["f2"], ["f1", "f2"]]);
    await apply("delete", "tasks", "t1");
    await apply("delete", "attachments", "f1");
    expect(gone).toEqual([["f1"]]);
  });

  it("are named only after the commit, also when the first try meets another change", async () => {
    await keepFiles(GROUP, 1);
    await apply("insert", "attachments", "f1");
    let commits = 0;
    before = (sql) => {
      if (sql !== "COMMIT" || (commits += 1) > 1) return;
      expect(gone).toEqual([]);
      throw Object.assign(new Error("change conflicts with another transaction"), {
        code: "40001",
      });
    };
    await apply("delete", "tasks", "t1");
    expect(commits).toBe(2);
    expect(gone).toEqual([["f1"]]);
  });

  it("stay when the deletion fails", async () => {
    await keepFiles(GROUP, 1);
    await apply("insert", "attachments", "f1");
    before = (sql) => {
      if (sql === "COMMIT") throw new Error("the connection is gone");
    };
    await expect(apply("delete", "tasks", "t1")).rejects.toThrow("the connection is gone");
    expect(gone).toEqual([]);
    before = () => {};
    expect(await left(GROUP)).toEqual(["f1"]);
  });

  it("go with each part of a large deletion", async () => {
    const count = PARTS_AT_ONCE + 20;
    await keepFiles(GROUP, count);
    await pg.query(
      `INSERT INTO app_data.app___starkeep_group_attachments
         (user_id, id, task_id, created_by, updated_at, node_id)
       SELECT $1, 'f' || n, 't1', 'anna', (SELECT updated_at FROM app_data.app___starkeep_group_tasks),
              'cloud' FROM generate_series(1, $2::int) AS n`,
      [GROUP, count],
    );
    await apply("delete", "tasks", "t1");
    expect(gone.map((ids) => ids.length)).toEqual([PARTS_AT_ONCE, 20]);
    expect(await left(GROUP)).toEqual([]);
  });
});
