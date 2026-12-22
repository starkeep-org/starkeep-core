/**
 * Test-only migrations that stand for later releases, and readers of their
 * effect, for the SQLite runner's tests (STA-295).
 */
import type { DatabaseSync } from "node:sqlite";
import { defineMigration, type Migration } from "@starkeep/storage-adapter";
import { LOCAL_MIGRATIONS } from "../../src/migrations/local.js";
import { migrateLocalStore } from "../../src/migrations/runner.js";

/**
 * Release 1's migrations: the baseline alone. The runner's tests build on
 * its layout, so a later release's renames never change what they assert.
 */
export const RELEASE_1: readonly Migration[] = LOCAL_MIGRATIONS.slice(0, 1);

/** A later additive release: a column, its index and a backfill. */
export const ADDITIVE: Migration = defineMigration({
  id: "0002_record_note",
  steps: [
    { kind: "addColumn", table: "shared_records", column: "note", type: "TEXT" },
    {
      kind: "createIndex",
      name: "idx_shared_records_note",
      table: "shared_records",
      columns: ["note"],
    },
    { kind: "backfill", table: "shared_records", set: "note = 'none'", where: "note IS NULL" },
    {
      kind: "createTable",
      table: "record_notes",
      sql: "CREATE TABLE IF NOT EXISTS record_notes (id TEXT PRIMARY KEY)",
    },
    { kind: "grant", sql: "GRANT SELECT ON record_notes TO PUBLIC" },
    { kind: "grant", sql: "GRANT SELECT ON record_notes TO {drive}" },
  ],
});

/** A later breaking release: a key prefix move and two renames. */
export const BREAKING: Migration = defineMigration({
  id: "0003_keys",
  pendingChanges: "carried",
  steps: [
    {
      kind: "rewriteKeyPrefix",
      table: "shared_records",
      column: "object_storage_key",
      key: "id",
      from: "shared/",
      to: "moved/",
    },
    { kind: "renameColumn", table: "record_notes", from: "id", to: "record_id" },
    { kind: "renameTable", from: "record_notes", to: "record_remarks" },
  ],
});

export const PLATFORM = [...RELEASE_1, ADDITIVE, BREAKING];

export const keys = (db: DatabaseSync) =>
  (
    db
      .prepare("SELECT id, object_storage_key AS k FROM shared_records ORDER BY id")
      .all() as Array<{
      id: string;
      k: string;
    }>
  ).map((r) => `${r.id}=${r.k}`);

export function said(db: DatabaseSync, migrations: Migration[]): string[] {
  const out: string[] = [];
  migrateLocalStore(db as never, {
    migrations,
    onEvent: (e) => {
      if (e.type === "line") out.push(e.message);
    },
  });
  return out;
}
