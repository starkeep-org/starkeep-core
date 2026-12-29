/**
 * Migration `0002_common_data` of a SQLite store (STA-295, plan for release
 * 2, section C4): a store in release 1's layout, with the sync engine's own
 * tables, ends in the common data layout with every row and every constraint.
 * The tests run on Node's SQLite and, in the browser suite, on the
 * WebAssembly build.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  CATEGORIES,
  hasMetadataTable,
  LOCAL_FILENAME_HASH_INDEX,
  LOCAL_TABLES,
  sqliteMetadataTableName,
} from "@starkeep/protocol-primitives";
import { defineMigration, MigrationError } from "@starkeep/storage-adapter";
import { LOCAL_MIGRATIONS } from "../src/migrations/local.js";
import { migrateLocalStore, readLocalLedger } from "../src/migrations/runner.js";
import { preLedgerStore } from "./helpers/pre-ledger.js";
import { RELEASE_1 } from "./helpers/test-migrations.js";

/** A store as release 1 leaves it, with a row in each place that holds a key. */
function releaseOneStore(): DatabaseSync {
  const db = preLedgerStore();
  migrateLocalStore(db as never, { migrations: RELEASE_1 });
  db.exec(`
    INSERT INTO shared_record_labels (record_id, app_id, key, value, record_type, created_at,
      updated_at, node_id) VALUES ('r1', 'photos', 'photos/album', 'a', 'image', 'c', 'u', 'n1');
    INSERT INTO shared_access_grants (app_id, type_id, access) VALUES ('photos', 'image', 'read');
    INSERT INTO shared_app_install_steps (app_id, operation, step, status)
      VALUES ('photos', 'install', 'grants', 'done');
    INSERT INTO shared_app_label_keys (app_id, key) VALUES ('photos', 'photos/album');
    INSERT INTO app_syncable_namespaces (app_id, tables_json) VALUES ('photos', '[]');
    INSERT INTO retained_app_data (app_id, name, tables_json) VALUES ('old', 'Old', '[]');
    INSERT INTO shared_record_image_metadata (record_id, record_type) VALUES ('r1', 'image/jpeg');
    INSERT INTO shared_object_availability (object_storage_key, state, observed_at_ms)
      VALUES ('shared/u1/h1', 'instant', 1);
    CREATE TABLE resident_keys (object_storage_key TEXT PRIMARY KEY, record_id TEXT NOT NULL);
    INSERT INTO resident_keys VALUES ('shared/u1/h1', 'r1'), ('shared/u1/h2', 'shared/u1/h2'),
      ('apps/photos/u1/syncable/f', 'apps/photos/u1/syncable/f');
    CREATE TABLE upload_queue (channel TEXT, key TEXT, file_hash TEXT, PRIMARY KEY (channel, key));
    INSERT INTO upload_queue VALUES ('drive', 'shared/u1/h1', 'h1'),
      ('app:photos', 'apps/photos/u1/syncable/f', 'hf');
    CREATE TABLE upload_sent (channel TEXT, key TEXT, file_hash TEXT, PRIMARY KEY (channel, key));
    INSERT INTO upload_sent VALUES ('drive', 'shared/u1/h2', 'h2');
    CREATE TABLE photos_syncable__starkeep_sync_records (id TEXT PRIMARY KEY, object_storage_key TEXT);
    INSERT INTO photos_syncable__starkeep_sync_records
      VALUES ('apps/photos/u1/syncable/f', 'apps/photos/u1/syncable/f');
  `);
  return db;
}

const names = (db: DatabaseSync, type: "table" | "index"): string[] =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all(type) as Array<{ name: string }>
  ).map((r) => r.name);

const counts = (db: DatabaseSync): number[] =>
  names(db, "table")
    .filter((t) => t !== "platform_schema_migrations")
    .map((t) => Number((db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n))
    .sort();

const column = (db: DatabaseSync, table: string, name: string): string[] =>
  (
    db.prepare(`SELECT "${name}" AS v FROM "${table}" ORDER BY 1`).all() as Array<{ v: string }>
  ).map((r) => r.v);

const moved: string[] = [];
const objects = { movePrefix: (from: string, to: string) => void moved.push(`${from}→${to}`) };

describe("the move to the common data layout", () => {
  it("renames every table and index to the names the code reads, and keeps every row", () => {
    const db = releaseOneStore();
    const before = counts(db);
    const migrations = LOCAL_MIGRATIONS.slice(0, 2);
    const result = migrateLocalStore(db as never, { migrations, objects });
    expect(result.ran).toEqual(["0002_common_data"]);
    expect(moved.splice(0)).toEqual(["shared/→common-data/"]);

    const metadata = CATEGORIES.filter((c) => hasMetadataTable(c.id)).map((c) =>
      sqliteMetadataTableName(c.id),
    );
    // The tables of the copies of shared entries come with a later migration.
    const platform = Object.values(LOCAL_TABLES).filter(
      (name) => !name.startsWith("platform_app_shared_"),
    );
    expect(names(db, "table")).toEqual(expect.arrayContaining([...platform, ...metadata]));
    for (const name of [...names(db, "table"), ...names(db, "index")]) {
      expect(name).not.toMatch(/shared/);
    }
    expect(names(db, "index")).toContain(LOCAL_FILENAME_HASH_INDEX);
    expect(counts(db)).toEqual(before);
    expect(column(db, LOCAL_TABLES.appRegistry, "hmac_secret")).toEqual(["secret"]);
  });

  it("rewrites every stored key of a common file, and leaves an app's own keys", () => {
    const db = releaseOneStore();
    migrateLocalStore(db as never, { objects });
    expect(column(db, LOCAL_TABLES.records, "object_storage_key")).toEqual(["common-data/u1/h1"]);
    expect(column(db, LOCAL_TABLES.objectAvailability, "object_storage_key")).toEqual([
      "common-data/u1/h1",
    ]);
    expect(column(db, "resident_keys", "object_storage_key")).toEqual([
      "apps/photos/u1/syncable/f",
      "common-data/u1/h1",
      "common-data/u1/h2",
    ]);
    // An entry adopted from a manifest names its record by the key.
    expect(column(db, "resident_keys", "record_id")).toEqual([
      "apps/photos/u1/syncable/f",
      "common-data/u1/h2",
      "r1",
    ]);
    expect(column(db, "upload_queue", "key")).toEqual([
      "apps/photos/u1/syncable/f",
      "common-data/u1/h1",
    ]);
    expect(column(db, "upload_sent", "key")).toEqual(["common-data/u1/h2"]);
    expect(column(db, "photos_syncable__starkeep_sync_records", "id")).toEqual([
      "apps/photos/u1/syncable/f",
    ]);
  });

  it("keeps refusing a second file with one name and content under one parent", () => {
    const db = releaseOneStore();
    migrateLocalStore(db as never, { objects });
    const insert = (id: string) =>
      db.exec(`INSERT INTO ${LOCAL_TABLES.records} (id, type, created_at, updated_at, node_id,
                 content_hash, object_storage_key, size_bytes, original_filename, origin_app_id)
               VALUES ('${id}', 'image', 'c', 'u', 'n1', 'h1', 'common-data/u1/h1', 10, 'a.jpg',
                 'photos')`);
    expect(() => insert("r2")).toThrow(new RegExp(`UNIQUE.*${LOCAL_FILENAME_HASH_INDEX}`));
    db.exec(`UPDATE ${LOCAL_TABLES.records} SET deleted_at = 'd' WHERE id = 'r1'`);
    expect(() => insert("r2")).not.toThrow();
  });

  it("gives a new store and an upgraded store one schema", () => {
    const schema = (db: DatabaseSync) =>
      db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND tbl_name NOT IN ('resident_keys', 'upload_queue', 'upload_sent', 'photos_syncable__starkeep_sync_records') ORDER BY name",
        )
        .all();
    const created = new DatabaseSync(":memory:");
    migrateLocalStore(created as never);
    const upgraded = releaseOneStore();
    migrateLocalStore(upgraded as never, { objects });
    expect(schema(upgraded)).toEqual(schema(created));
  });

  it("names every index after its table", () => {
    const db = releaseOneStore();
    migrateLocalStore(db as never, { objects });
    const indexes = db
      .prepare(
        "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND (tbl_name LIKE 'common_data_%' OR tbl_name LIKE 'platform_%')",
      )
      .all() as Array<{ name: string; tbl_name: string }>;
    expect(indexes).toHaveLength(12);
    expect(
      indexes.filter(
        (i) => !["idx_", "uq_"].some((kind) => i.name.startsWith(`${kind}${i.tbl_name}_`)),
      ),
    ).toEqual([]);
  });

  it("finishes at the next open after a stop between the files and the database", () => {
    const db = releaseOneStore();
    const migration = LOCAL_MIGRATIONS[1]!;
    const stopped = defineMigration({
      ...migration,
      steps: [...migration.steps, { kind: "createTable", table: "x", sql: "CREATE TABLE ((" }],
    });
    expect(() =>
      migrateLocalStore(db as never, { migrations: [...RELEASE_1, stopped], objects }),
    ).toThrow(MigrationError);
    expect(column(db, "shared_records", "object_storage_key")).toEqual(["shared/u1/h1"]);
    expect(readLocalLedger(db as never)?.map((r) => r.id)).toEqual(["0001_baseline"]);

    migrateLocalStore(db as never, { objects });
    expect(column(db, LOCAL_TABLES.records, "object_storage_key")).toEqual(["common-data/u1/h1"]);
  });

  it("carries a device's changes not yet synced (R58)", () => {
    expect(LOCAL_MIGRATIONS[1]).toMatchObject({
      id: "0002_common_data",
      pendingChanges: "carried",
    });
  });

  it("takes no copy of a new store, which holds nothing yet", () => {
    const db = new DatabaseSync(":memory:");
    const result = migrateLocalStore(db as never, {
      copies: {
        path: () => {
          throw new Error("no copy is due");
        },
        begin: (path) => path,
        remove: () => {},
        rename: () => {},
      },
    });
    expect(result).toMatchObject({ outcome: "created", backups: [] });
  });
});
