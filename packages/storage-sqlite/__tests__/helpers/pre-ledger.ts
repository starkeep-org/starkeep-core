/**
 * A local store as the build before the migration ledger left it (STA-295):
 * origin/main 61e644c8's schema from `../fixtures/pre-ledger-schema.ts`.
 */
import { DatabaseSync } from "node:sqlite";
import { PRE_LEDGER_SCHEMA } from "../fixtures/pre-ledger-schema.js";

export { PRE_LEDGER_SCHEMA };

/** A library written by the build before the ledger, with a record and an installed app. */
export function preLedgerStore(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(PRE_LEDGER_SCHEMA);
  db.exec(`INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash,
             object_storage_key, size_bytes, original_filename, origin_app_id)
           VALUES ('r1', 'image', '2026-11-01', '2026-11-01', 'n1', 'h1',
             'shared/u1/h1', 10, 'a.jpg', 'photos')`);
  db.exec(`INSERT INTO shared_app_registry (app_id, name, version, manifest, status, hmac_secret)
           VALUES ('photos', 'Photos', '1.0.0', '{}', 'active', 'secret')`);
  return db;
}
