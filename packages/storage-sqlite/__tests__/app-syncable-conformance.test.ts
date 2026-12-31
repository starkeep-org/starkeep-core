/**
 * `SqliteAppSyncableApplier` against the shared applier contract.
 *
 * The same suite runs against the sync-engine mock. Everything the sync tests
 * believe about app-syncable rows is believed on the mock's word, so the two
 * have to answer identically or those tests are asserting about a system that
 * does not exist. They did not: this file's tombstone cases fail outright
 * against the applier as it was, because a scanned tombstone carried no primary
 * key and the receiving `UPDATE` therefore matched every row in the table.
 */

import { describe, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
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
import type { AppSyncableNamespace, AppSyncableNamespaceStore } from "@starkeep/common-data-api";
import { SqliteAppSyncableApplier } from "../src/app-syncable/apply.js";
import { appSyncableTableName } from "../src/app-syncable/namespace.js";

const APP = "conformance-app";
const TABLE = "test_rows";
const COMPOSITE_TABLE = "tenant_rows";

function makeHarness(): ConformanceHarness & WriteConformanceHarness {
  const db = new DatabaseSync(":memory:");
  const fullName = appSyncableTableName(APP, TABLE);
  const compositeName = appSyncableTableName(APP, COMPOSITE_TABLE);
  // The same column set the installer creates for a syncable table: the caller's
  // columns plus the three the protocol owns.
  db.exec(
    `CREATE TABLE ${fullName} (
       id TEXT PRIMARY KEY,
       payload TEXT,
       updated_at TEXT,
       deleted_at TEXT,
       node_id TEXT
     )`,
  );
  db.exec(`CREATE INDEX idx_${fullName}_node_watermark ON ${fullName} (node_id, updated_at)`);
  db.exec(
    `CREATE TABLE ${compositeName} (
       tenant TEXT,
       id TEXT,
       payload TEXT,
       updated_at TEXT,
       deleted_at TEXT,
       node_id TEXT,
       PRIMARY KEY (tenant, id)
     )`,
  );
  db.exec(
    `CREATE INDEX idx_${compositeName}_node_watermark ON ${compositeName} (node_id, updated_at)`,
  );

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
    applier: new SqliteAppSyncableApplier(db as never, namespaces) as never,
    appId: APP,
    table: TABLE,
    compositeTable: COMPOSITE_TABLE,
    async liveIds() {
      return db
        .prepare(`SELECT id FROM ${fullName} WHERE deleted_at IS NULL ORDER BY id`)
        .all()
        .map((row) => String((row as { id: string }).id));
    },
    async readRow(id) {
      return db
        .prepare(`SELECT payload, updated_at, deleted_at FROM ${fullName} WHERE id = ?`)
        .get(id) as { payload: unknown; updated_at: unknown; deleted_at: unknown } | undefined;
    },
    async breakReads() {
      // The table still exists — `tableExists` goes on answering true — and
      // every read the applier issues names `node_id`, so each of them now
      // fails. That is the shape the contract cares about: present, and will
      // not read.
      //
      // The index goes first: SQLite refuses to drop a column an index refers
      // to, and the refusal happens in the harness rather than in the applier —
      // so leaving it made the two "unreadable table" cases fail for a reason
      // that had nothing to do with what they assert.
      db.exec(`DROP INDEX idx_${fullName}_node_watermark`);
      db.exec(`ALTER TABLE ${fullName} DROP COLUMN node_id`);
    },
    async peer() {
      return makeHarness();
    },
  };
}

/** A table that records the HLC of each field, beside one that does not. */
function makeFieldHlcsHarness(): FieldHlcsHarness {
  const db = new DatabaseSync(":memory:");
  const [table, unmarkedTable, changingTable] = ["marked_rows", "unmarked_rows", "changing_rows"];
  const columns = "id TEXT PRIMARY KEY, title TEXT, body TEXT, updated_at TEXT, deleted_at TEXT";
  db.exec(`
    CREATE TABLE ${appSyncableTableName(APP, table)} (${columns}, node_id TEXT, _starkeep_field_hlcs TEXT);
    CREATE TABLE ${appSyncableTableName(APP, unmarkedTable)} (${columns}, node_id TEXT);
    CREATE TABLE ${appSyncableTableName(APP, changingTable)} (${columns}, note TEXT, node_id TEXT, _starkeep_field_hlcs TEXT);
  `);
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
    applier: new SqliteAppSyncableApplier(db as never, namespaces) as never,
    appId: APP,
    table,
    unmarkedTable,
    changingTable,
    declare: (fields) => void Object.assign(changing, declared(fields)),
    async storedRow(name, id) {
      return db.prepare(`SELECT * FROM ${appSyncableTableName(APP, name)} WHERE id = ?`).get(id) as
        | Record<string, unknown>
        | undefined;
    },
    async changeAsOlderCode(id, title, updatedAt) {
      db.prepare(
        `UPDATE ${appSyncableTableName(APP, table)} SET title = ?, updated_at = ? WHERE id = ?`,
      ).run(title, updatedAt, id);
    },
  };
}

describe("the HLC of each field — SQLite", () => {
  for (const testCase of appSyncableFieldHlcsConformance) {
    it(testCase.name, async () => {
      await testCase.run(makeFieldHlcsHarness());
    });
  }
});

describe("the merge of a peer's row — SQLite", () => {
  for (const testCase of appSyncableMergeConformance) {
    it(testCase.name, async () => {
      await testCase.run(makeFieldHlcsHarness());
    });
  }
});

describe("the size of an entry that an app saves — SQLite", () => {
  for (const testCase of appSyncableEntrySizeConformance) {
    it(testCase.name, async () => {
      await testCase.run(makeFieldHlcsHarness());
    });
  }
});

describe("app-syncable applier conformance — SQLite", () => {
  for (const testCase of appSyncableApplierConformance) {
    it(testCase.name, async () => {
      await testCase.run(makeHarness());
    });
  }
});

describe("app-syncable write conformance — SQLite", () => {
  for (const testCase of appSyncableWriteConformance) {
    it(testCase.name, async () => {
      await testCase.run(makeHarness());
    });
  }
});
