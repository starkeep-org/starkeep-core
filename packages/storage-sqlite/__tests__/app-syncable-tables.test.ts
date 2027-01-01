/**
 * An app's syncable tables, created from its manifest's `appSpecificSyncable`
 * block on any SQLite database. The desktop's local installer and Photos
 * Mobile both call this code, so the tables a phone syncs into are the ones a
 * desktop syncs into. Photos' fixture manifest is the input, because Photos
 * Mobile is the node that depends on this.
 */

import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { serializeHLC } from "@starkeep/protocol-primitives";
// A JSON import rather than a file read, so the suite also runs in a browser.
import photosManifest from "../../admin-manifest/__tests__/fixtures/photos.manifest.json" with { type: "json" };
import { FILE_RECORDS_TABLE } from "@starkeep/common-data-api";
import { initializeLocalSchema, tableColumns } from "../src/schema/bootstrap.js";
import {
  SqliteAppSyncableNamespaceStore,
  appSyncableTableName,
} from "../src/app-syncable/namespace.js";
import { SqliteAppSyncableApplier } from "../src/app-syncable/apply.js";
import {
  appSyncableNamespaceTables,
  type AppSyncableDeclaration,
} from "../src/app-syncable/tables.js";
import { registerAppSyncableNamespace } from "../src/app-syncable/register.js";

const photosSyncable = (
  photosManifest as unknown as {
    infraRequirements: { appSpecificSyncable: AppSyncableDeclaration };
  }
).infraRequirements.appSpecificSyncable;

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  initializeLocalSchema(db);
  return db;
}

describe("registerAppSyncableNamespace", () => {
  it("creates Photos' tables and registers them, with the reserved file table", () => {
    const db = freshDb();
    registerAppSyncableNamespace(db, "photos", photosSyncable);

    const ns = new SqliteAppSyncableNamespaceStore(db).get("photos");
    expect(ns?.tableNames).toEqual(["image_enriched", "_starkeep_sync_records"]);
    expect(ns?.filesEnabled).toBe(true);
    const enriched = ns!.tables.find((t) => t.name === "image_enriched")!;
    expect(enriched.pkColumns).toEqual(["record_id"]);
    expect(enriched.columns?.map((c) => c.name)).toEqual([
      "record_id",
      "caption",
      "title",
      "date_taken_override",
      "updated_at",
      "node_id",
      "deleted_at",
    ]);
  });

  it("is idempotent, so a node may run it on every start", () => {
    const db = freshDb();
    registerAppSyncableNamespace(db, "photos", photosSyncable);
    registerAppSyncableNamespace(db, "photos", photosSyncable);
    expect(new SqliteAppSyncableNamespaceStore(db).list()).toHaveLength(1);
  });

  describe("the column that holds the HLC of each field", () => {
    const COLUMN = "_starkeep_field_hlcs";
    const has = (db: DatabaseSync, table: string) =>
      tableColumns(db, appSyncableTableName("todo", table)).includes(COLUMN);
    const mark = (db: DatabaseSync, table: string) =>
      new SqliteAppSyncableNamespaceStore(db).get("todo")!.tables.find((t) => t.name === table)!
        .fieldHlcs;
    const todos = (...names: string[]): AppSyncableDeclaration => ({
      files: true,
      tables: [
        {
          name: "todos",
          columns: [
            { name: "id", type: "text", primaryKey: true, notNull: true },
            ...names.map((name) => ({ name, type: "text" as const })),
          ],
        },
      ],
    });

    it("comes with an app's table and its mark, and not with the file index", () => {
      const db = freshDb();
      registerAppSyncableNamespace(db, "todo", todos("title"));
      expect([has(db, "todos"), mark(db, "todos")]).toEqual([true, true]);
      expect([has(db, FILE_RECORDS_TABLE), mark(db, FILE_RECORDS_TABLE)]).toEqual([
        false,
        undefined,
      ]);
    });

    it("comes to a table that an older build created, and keeps its rows", () => {
      const db = freshDb();
      const table = appSyncableTableName("todo", "todos");
      db.exec(
        `CREATE TABLE ${table} (id TEXT PRIMARY KEY, title TEXT, updated_at TEXT NOT NULL,
           node_id TEXT NOT NULL, deleted_at TEXT)`,
      );
      db.exec(`INSERT INTO ${table} VALUES ('t1', 'Old', '000000000001:0000:a', 'a', NULL)`);
      registerAppSyncableNamespace(db, "todo", todos("title"));
      expect([has(db, "todos"), mark(db, "todos")]).toEqual([true, true]);
      expect(db.prepare(`SELECT id, title, ${COLUMN} AS hlcs FROM ${table}`).all()).toEqual([
        { id: "t1", title: "Old", hlcs: null },
      ]);
    });

    it("never marks a table whose app declares the name", () => {
      const db = freshDb();
      registerAppSyncableNamespace(db, "todo", todos(COLUMN));
      expect(mark(db, "todos")).toBeUndefined();
    });

    it("records a field that an app names in another case, as SQLite changes it", async () => {
      const db = freshDb();
      registerAppSyncableNamespace(db, "todo", todos("title", "note"));
      const applier = new SqliteAppSyncableApplier(db, new SqliteAppSyncableNamespaceStore(db));
      const entry = (wallTime: number) => {
        const timestamp = { wallTime, counter: 0, nodeId: "laptop" };
        const at = serializeHLC(timestamp);
        return { at, entry: { timestamp, appId: "todo", table: "todos" } };
      };
      const first = entry(1);
      await applier.apply(
        {
          ...first.entry,
          op: "insert",
          row: { id: "t1", title: "Old", note: "n", updated_at: first.at, deleted_at: null },
        },
        {},
      );
      const second = entry(2);
      await applier.apply(
        {
          ...second.entry,
          op: "update",
          row: { Title: "New", updated_at: second.at },
          where: { id: "t1" },
        },
        {},
      );
      const row = db
        .prepare(`SELECT title, ${COLUMN} AS hlcs FROM ${appSyncableTableName("todo", "todos")}`)
        .get() as { title: string; hlcs: string };
      expect(row.title).toBe("New");
      expect(JSON.parse(row.hlcs)).toEqual({
        at: second.at,
        rest: first.at,
        fields: { title: second.at },
      });
    });

    it("keeps the HLCs of a row whose key an app names in another case, as SQLite finds it", async () => {
      const db = freshDb();
      registerAppSyncableNamespace(db, "todo", todos("title", "note"));
      const applier = new SqliteAppSyncableApplier(db, new SqliteAppSyncableNamespaceStore(db));
      const insert = async (wallTime: number, row: Record<string, unknown>) => {
        const timestamp = { wallTime, counter: 0, nodeId: "laptop" };
        const at = serializeHLC(timestamp);
        const entry = { timestamp, appId: "todo", table: "todos", op: "insert" as const };
        await applier.apply({ ...entry, row: { ...row, updated_at: at, deleted_at: null } }, {});
        return at;
      };
      const first = await insert(1, { id: "t1", title: "Old", note: "n" });
      const second = await insert(2, { Id: "t1", title: "New" });
      const row = db
        .prepare(
          `SELECT title, note, ${COLUMN} AS hlcs FROM ${appSyncableTableName("todo", "todos")}`,
        )
        .get() as { title: string; note: string; hlcs: string };
      expect([row.title, row.note]).toEqual(["New", "n"]);
      expect(JSON.parse(row.hlcs)).toEqual({ at: second, rest: first, fields: { title: second } });
    });

    it("never marks a table that lacks the column", () => {
      const db = freshDb();
      const table = appSyncableTableName("todo", "todos");
      db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, title TEXT)`);
      const [info] = appSyncableNamespaceTables(db, "todo", todos("title"));
      expect(info!.fieldHlcs).toBeUndefined();
    });
  });

  it("creates tables the applier writes into and a reader reads back", () => {
    const db = freshDb();
    registerAppSyncableNamespace(db, "photos", photosSyncable);
    const applier = new SqliteAppSyncableApplier(db, new SqliteAppSyncableNamespaceStore(db));
    applier.apply({
      timestamp: { wallTime: 1_000, counter: 0, nodeId: "desktop" },
      appId: "photos",
      table: "image_enriched",
      op: "insert",
      row: {
        record_id: "r1",
        caption: "A cat",
        title: "Cat",
        date_taken_override: null,
        updated_at: serializeHLC({ wallTime: 1_000, counter: 0, nodeId: "desktop" }),
        deleted_at: null,
      },
    });
    const rows = db
      .prepare(
        `SELECT record_id, caption, title, node_id FROM ${appSyncableTableName("photos", "image_enriched")}`,
      )
      .all();
    expect(rows).toEqual([{ record_id: "r1", caption: "A cat", title: "Cat", node_id: "desktop" }]);
  });

  it("refuses a file-index row whose created_at is not a serialized HLC", () => {
    const db = freshDb();
    registerAppSyncableNamespace(db, "photos", photosSyncable);
    const applier = new SqliteAppSyncableApplier(db, new SqliteAppSyncableNamespaceStore(db));
    const ts = { wallTime: 1_000, counter: 0, nodeId: "phone" };
    const fileRow = (id: string, createdAt: string) => ({
      timestamp: ts,
      appId: "photos",
      table: "_starkeep_sync_records",
      op: "insert" as const,
      row: {
        id,
        object_storage_key: id,
        content_hash: "a".repeat(64),
        mime_type: "image/jpeg",
        size_bytes: 3,
        original_filename: null,
        origin_app_id: "photos",
        created_at: createdAt,
        updated_at: serializeHLC(ts),
        deleted_at: null,
      },
    });
    // An ISO instant holds two colons, so a split on `:` alone would read it
    // as a moment in 1970. The applier refuses it before anything is written.
    expect(() => applier.apply(fileRow("iso.jpg", "2026-10-27T00:00:00.000Z"))).toThrow(
      'File index row iso.jpg has created_at "2026-10-27T00:00:00.000Z", not a serialized HLC',
    );
    applier.apply(fileRow("hlc.jpg", serializeHLC(ts)));
    const ids = db
      .prepare(`SELECT id FROM ${appSyncableTableName("photos", "_starkeep_sync_records")}`)
      .all();
    expect(ids).toEqual([{ id: "hlc.jpg" }]);
  });
});
