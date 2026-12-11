/**
 * The legacy guard that adds the app registry's `source_dir` to a registry
 * created before the column existed. A store from before the migration ledger
 * gains the column when the runner adopts it at `0001_baseline` (STA-295).
 */

import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { initializeLocalSchema } from "../src/schema/bootstrap.js";

function columns(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM pragma_table_info('platform_app_registry')").all() as Array<{
      name: string;
    }>
  ).map((c) => c.name);
}

/**
 * A library from before `source_dir`: the records table, and the registry as
 * it was then, with one installed app.
 */
function oldRegistry(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE shared_records (
    id text PRIMARY KEY, type text NOT NULL, created_at text NOT NULL, updated_at text NOT NULL,
    node_id text NOT NULL, deleted_at text, version integer NOT NULL DEFAULT 1,
    content_hash text NOT NULL, object_storage_key text NOT NULL, mime_type text,
    size_bytes integer NOT NULL, original_filename text, origin_app_id text NOT NULL,
    parent_id text, stand_in_role text, fidelity integer, canonical_threshold integer,
    self_canonical integer, stand_in_slot text
  )`);
  db.exec(`CREATE TABLE shared_app_registry (
    app_id text PRIMARY KEY,
    name text NOT NULL,
    version text NOT NULL,
    tier text NOT NULL DEFAULT 'app',
    manifest text NOT NULL,
    status text NOT NULL DEFAULT 'installing',
    hmac_secret text NOT NULL,
    installed_at text NOT NULL DEFAULT (datetime('now')),
    updated_at text NOT NULL DEFAULT (datetime('now'))
  )`);
  db.prepare(
    `INSERT INTO shared_app_registry (app_id, name, version, manifest, status, hmac_secret)
     VALUES ('photos', 'Photos', '1.0.0', '{}', 'active', 'secret')`,
  ).run();
  return db;
}

describe("platform_app_registry.source_dir", () => {
  it("is created with a fresh registry", () => {
    const db = new DatabaseSync(":memory:");
    initializeLocalSchema(db, { objects: "none" });
    expect(columns(db)).toContain("source_dir");
  });

  it("is added to a registry created without it, leaving its rows intact", () => {
    const db = oldRegistry();
    initializeLocalSchema(db, { objects: "none" });
    expect(columns(db)).toContain("source_dir");
    expect(db.prepare("SELECT * FROM platform_app_registry").all()).toEqual([
      expect.objectContaining({
        app_id: "photos",
        status: "active",
        hmac_secret: "secret",
        source_dir: null,
      }),
    ]);
  });

  it("runs twice as a no-op", () => {
    const db = oldRegistry();
    initializeLocalSchema(db, { objects: "none" });
    initializeLocalSchema(db, { objects: "none" });
    expect(columns(db).filter((c) => c === "source_dir")).toHaveLength(1);
  });
});
