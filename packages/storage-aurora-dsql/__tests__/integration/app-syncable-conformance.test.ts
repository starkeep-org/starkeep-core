/**
 * `DsqlAppSyncableApplier` executed rather than merely spelled.
 *
 * `apply.test.ts` can only pin *statement shapes* — it runs against a fake
 * client that records SQL and returns nothing — and it says so. That is a real
 * limit, not a stylistic one: the two things this applier most depends on are
 * `ON CONFLICT … WHERE excluded.updated_at > table.updated_at` and the
 * `updated_at IS NULL OR updated_at < ?` guard, and both are *behaviours* of
 * whatever executes them rather than facts about the text. A shape assertion
 * cannot tell you that `ON CONFLICT DO UPDATE … WHERE` skips the row rather
 * than erroring, or that `<` is unknown against NULL, or that a `WHERE`-less
 * `UPDATE` matches the whole table — which is precisely the defect the tombstone
 * cases exist for.
 *
 * ## What this does and does not establish
 *
 * The engine in this repo is **Aurora DSQL**. Postgres is not part of the
 * system; DSQL is Postgres-*compatible*, and this applier only ever emits SQL
 * from the compatible subset — plain `INSERT … ON CONFLICT`, `UPDATE … WHERE`,
 * `GROUP BY`, string comparison on a `TEXT` column. PGlite is Postgres compiled
 * to WASM, so running these statements through it exercises that subset with a
 * real planner and executor, in process, with no server and no native
 * dependency.
 *
 * So what this file proves is: *the SQL this applier emits means what the
 * contract requires, under an engine that implements the dialect it is written
 * in.* It is not a DSQL conformance test and must not be read as one — DSQL's
 * OCC, its distributed commit and its own restrictions are not modelled here,
 * and `occ-retry.ts` and the live cloud e2e are where those are covered. What
 * was being taken purely on trust before this was the far more basic claim, and
 * that is the claim this closes.
 */

import { describe, it, afterAll, afterEach } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  appSyncableApplierConformance,
  appSyncableEntrySizeConformance,
  appSyncableFieldHlcsConformance,
  appSyncableMergeConformance,
  appSyncableWriteConformance,
  type ConformanceHarness,
  type FieldHlcsHarness,
  type WriteConformanceHarness,
} from "@starkeep/storage-adapter/conformance";
import type { AppSyncableNamespace, AppSyncableNamespaceStore } from "@starkeep/sync-engine";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import type { DatabaseClient } from "../../src/types.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { guardSingleFlight } from "../../src/single-flight.js";
import { createAppNodeWatermarks } from "../pg-cloud-schema.js";
import { createDatabasePool } from "../pglite-pool.js";

const APP = "conformance-app";
const TABLE = "test_rows";
const COMPOSITE_TABLE = "tenant_rows";
/** What the applier derives from `APP`: dashes become underscores. */
const APP_TABLES = `app_data.${APP.replace(/-/g, "_")}__`;

/**
 * One database per harness.
 *
 * A table prefix per harness would be cheaper, but it cannot work: the prefix is
 * *derived from the appId*, and `peer()` exists so a scanned page can be applied
 * verbatim into a second node — which means the peer has to answer to the same
 * appId as the sender. Two databases is the honest way to get two stores with
 * one identity.
 *
 * The databases come from the file-level pool in `../pglite-pool.ts`, which
 * settles at two: a case's own database and its `peer()`.
 */
const { takeDatabase, releaseAll, closeAll } = createDatabasePool();

afterEach(releaseAll);
afterAll(closeAll);

/** The `DatabaseClient` shape the applier talks to, over PGlite. */
function clientFor(pg: PGlite): DatabaseClient {
  return guardSingleFlight(
    guardNodeWatermarks({
      async query(text: string, values?: unknown[]) {
        const result = await pg.query(text, values as unknown[] | undefined);
        return { rows: result.rows as Record<string, unknown>[] };
      },
      async end() {},
    }),
    { onOverlap: "throw" },
  );
}

async function makeHarness(): Promise<ConformanceHarness & WriteConformanceHarness> {
  const pg = await takeDatabase();

  // The same column set `dsql-ddl.ts` emits for a syncable table: the owner,
  // the app's own columns plus the three the protocol owns, and the index the
  // delta scan and the digest both seek. The owner leads the primary key.
  await pg.exec(`
    CREATE SCHEMA app_data;
    CREATE TABLE ${APP_TABLES}${TABLE} (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      payload TEXT,
      updated_at TEXT,
      node_id TEXT,
      deleted_at TEXT,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX idx_${TABLE}_node_watermark
      ON ${APP_TABLES}${TABLE} (user_id, node_id, updated_at);
    CREATE TABLE ${APP_TABLES}${COMPOSITE_TABLE} (
      user_id TEXT NOT NULL,
      tenant TEXT,
      id TEXT,
      payload TEXT,
      updated_at TEXT,
      node_id TEXT,
      deleted_at TEXT,
      PRIMARY KEY (user_id, tenant, id)
    );
    CREATE INDEX idx_${COMPOSITE_TABLE}_node_watermark
      ON ${APP_TABLES}${COMPOSITE_TABLE} (user_id, node_id, updated_at);
  `);
  await createAppNodeWatermarks(pg, APP_TABLES);

  const ns: AppSyncableNamespace = {
    appId: APP,
    tables: [
      { name: TABLE, pkColumns: ["id"] },
      { name: COMPOSITE_TABLE, pkColumns: ["tenant", "id"] },
    ],
    filesEnabled: false,
    tableNames: [TABLE, COMPOSITE_TABLE],
  };
  const namespaces: AppSyncableNamespaceStore = {
    get: (id) => (id === APP ? ns : null),
    list: () => [ns],
  };

  return {
    applier: new DsqlAppSyncableApplier(clientFor(pg), namespaces, "user-a") as never,
    appId: APP,
    table: TABLE,
    compositeTable: COMPOSITE_TABLE,
    async liveIds() {
      const result = await pg.query<{ id: string }>(
        `SELECT id FROM ${APP_TABLES}${TABLE} WHERE deleted_at IS NULL ORDER BY id`,
      );
      return result.rows.map((r) => String(r.id));
    },
    async readRow(id) {
      const result = await pg.query<{
        payload: unknown;
        updated_at: unknown;
        deleted_at: unknown;
      }>(`SELECT payload, updated_at, deleted_at FROM ${APP_TABLES}${TABLE} WHERE id = $1`, [id]);
      return result.rows[0];
    },
    async breakReads() {
      // The table still exists — `tableExists` goes on answering true — and
      // every read the applier issues names `node_id`, so each of them now
      // fails. Present, and will not read: the third answer the contract
      // distinguishes and the one no test could reach before. Coverage reads
      // come from the channel's watermark table, so it breaks the same way.
      await pg.exec(`ALTER TABLE ${APP_TABLES}${TABLE} DROP COLUMN node_id CASCADE`);
      await pg.exec(
        `ALTER TABLE ${APP_TABLES}_starkeep_node_watermarks DROP COLUMN node_id CASCADE`,
      );
    },
    peer: makeHarness,
  };
}

/** A table that records the HLC of each field, beside one that does not. */
async function makeFieldHlcsHarness(): Promise<FieldHlcsHarness> {
  const pg = await takeDatabase();
  const [table, unmarkedTable, changingTable] = ["marked_rows", "unmarked_rows", "changing_rows"];
  const columns = `user_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT, body TEXT,
    updated_at TEXT NOT NULL, node_id TEXT NOT NULL, deleted_at TEXT, PRIMARY KEY (user_id, id)`;
  await pg.exec(`
    CREATE SCHEMA app_data;
    CREATE TABLE ${APP_TABLES}${table} (${columns}, _starkeep_field_hlcs TEXT);
    CREATE TABLE ${APP_TABLES}${unmarkedTable} (${columns});
    CREATE TABLE ${APP_TABLES}${changingTable} (${columns}, note TEXT, _starkeep_field_hlcs TEXT);
  `);
  await createAppNodeWatermarks(pg, APP_TABLES);
  const declared = (fields: readonly string[]) => ({
    pkColumns: ["id"],
    columns: ["id", ...fields].map((name) => ({
      name,
      type: "text" as const,
      notNull: name === "id",
      primaryKey: name === "id",
    })),
  });
  const info = declared(["title", "body"]);
  const changing = { ...info, name: changingTable, fieldHlcs: true as const };
  const ns: AppSyncableNamespace = {
    appId: APP,
    tables: [{ ...info, name: table, fieldHlcs: true }, { ...info, name: unmarkedTable }, changing],
    filesEnabled: false,
    tableNames: [table, unmarkedTable, changingTable],
  };
  const namespaces = { get: () => ns, list: () => [ns] };
  return {
    applier: new DsqlAppSyncableApplier(clientFor(pg), namespaces, "user-a") as never,
    appId: APP,
    table,
    unmarkedTable,
    changingTable,
    declare: (fields) => void Object.assign(changing, declared(fields)),
    async storedRow(name, id) {
      const { rows } = await pg.query(`SELECT * FROM ${APP_TABLES}${name} WHERE id = $1`, [id]);
      return rows[0] as Record<string, unknown> | undefined;
    },
    async changeAsOlderCode(id, title, updatedAt) {
      await pg.query(`UPDATE ${APP_TABLES}${table} SET title = $1, updated_at = $2 WHERE id = $3`, [
        title,
        updatedAt,
        id,
      ]);
    },
  };
}

describe("the HLC of each field — the DSQL applier, executed", () => {
  for (const testCase of appSyncableFieldHlcsConformance) {
    it(
      testCase.name,
      async () => {
        await testCase.run(await makeFieldHlcsHarness());
      },
      60_000,
    );
  }
});

describe("the size of an entry that an app saves — the DSQL applier, executed", () => {
  for (const testCase of appSyncableEntrySizeConformance) {
    it(
      testCase.name,
      async () => {
        await testCase.run(await makeFieldHlcsHarness());
      },
      60_000,
    );
  }
});

describe("the merge of a peer's row — the DSQL applier, executed", () => {
  for (const testCase of appSyncableMergeConformance) {
    it(
      testCase.name,
      async () => {
        await testCase.run(await makeFieldHlcsHarness());
      },
      60_000,
    );
  }
});

describe("app-syncable applier conformance — the DSQL applier, executed", () => {
  for (const testCase of appSyncableApplierConformance) {
    it(
      testCase.name,
      async () => {
        await testCase.run(await makeHarness());
      },
      60_000,
    );
  }
});

describe("app-syncable write conformance — the DSQL applier, executed", () => {
  for (const testCase of appSyncableWriteConformance) {
    it(
      testCase.name,
      async () => {
        await testCase.run(await makeHarness());
      },
      60_000,
    );
  }
});
