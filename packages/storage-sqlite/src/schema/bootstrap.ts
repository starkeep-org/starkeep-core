import type { RawDatabase } from "@starkeep/storage-adapter";
import { sql } from "kysely";
import {
  CATEGORIES,
  sqliteMetadataDdl,
  metadataIndexDdls,
  hasMetadataTable,
} from "@starkeep/protocol-primitives";
import { compiler as qb } from "../query-builder.js";
import { migrateLocalStore, type LocalMigrateOptions } from "../migrations/runner.js";

/**
 * Local sqlite schema bootstrap, in the names of migration `0001_baseline`.
 * `0002_common_data` in `../migrations/local.ts` renames them to the names the
 * code reads, `LOCAL_TABLES` in protocol-primitives.
 *
 * Layout follows desired-state-roles-and-permissions.md "DSQL DDL ... Local
 * SQLite asymmetry" section: prefix-named tables in one file instead of
 * separate schemas. Only tables that something in phase 1 actually reads or
 * writes are created here — promotion, metadata enrichment, and the janitor
 * land as separate workstreams with their own DDL.
 *
 *   - shared_records           — all common data, all types (file-backed only)
 *   - shared_record_<category>_metadata — per-category metadata rows (typed columns)
 *   - shared_record_labels     — cross-app assertions about common records
 *   - shared_access_grants     — per-app, per-type permissions
 *   - shared_app_label_keys    — manifest-declared label keys, per app
 *   - shared_app_registry      — installed apps + HMAC secrets
 *   - shared_app_install_steps — idempotent install/uninstall ledger
 *
 * This DDL is migration `0001_baseline` of every SQLite store (STA-295):
 * a computer's `data.db`, a phone's database and a browser's offline copy.
 * `migrateLocalStore` in `../migrations/runner.ts` runs it once on a new
 * store, and stamps an existing store from before the ledger at the baseline
 * after `applyLegacyGuards`. The baseline is released, so a change to a
 * table, a column or an index here is a change to stored data that no
 * existing store would receive: write a new migration in
 * `../migrations/local.ts` instead. The shape test in
 * `__tests__/migrations-baseline.test.ts` fails when this DDL changes.
 */
/**
 * Connection settings the query grammar's portability depends on.
 *
 * Separate from the schema DDL and exported because a connection can be opened
 * without the full local schema — the conformance harness creates one table and
 * nothing else — and a setting that the real server has and the conformance
 * suite does not is a setting whose divergence the suite cannot catch.
 *
 * `case_sensitive_like` is the whole list today. SQLite's LIKE folds ASCII case
 * by default and Postgres's does not, so `like: "photo%"` would otherwise match
 * `PHOTO123` locally and not in the cloud. DSQL uses the `C` collation only, so
 * with the fold turned off the two agree byte for byte. Turning it off also
 * lets SQLite use a btree index for an anchored pattern, which the fold rules
 * out.
 */
export function applyConnectionPragmas(db: RawDatabase): void {
  db.exec("PRAGMA case_sensitive_like = ON");
}

/** The settings of every connection to a local store, run outside any transaction. */
export function applyLocalPragmas(db: RawDatabase): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  applyConnectionPragmas(db);
}

/**
 * The columns that builds from before the ledger added to existing tables
 * with temporary guards. A store from before the ledger may lack them, and
 * `applyLegacyGuards` adds them before the stamp at `0001_baseline`.
 */
export const LEGACY_GUARD_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  // Added 2026-11-13: the source file's own dates.
  shared_records: ["original_created_at", "original_updated_at"],
  // The folder an app was installed from.
  shared_app_registry: ["source_dir"],
};

/** Add each legacy guard column that an existing table lacks, as nullable text. */
export function applyLegacyGuards(db: RawDatabase): void {
  for (const [table, columns] of Object.entries(LEGACY_GUARD_COLUMNS)) {
    const have = tableColumns(db, table);
    if (have.length === 0) continue;
    for (const column of columns) {
      if (!have.includes(column)) {
        db.exec(qb.schema.alterTable(table).addColumn(column, "text").compile().sql);
      }
    }
  }
}

/** The column names of a table, or none when the table does not exist. */
export function tableColumns(db: RawDatabase, table: string): string[] {
  return (
    db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>
  ).map((c) => c.name);
}

/** Migration `0001_baseline`'s DDL: every table, index and metadata table of a local store. */
export function applyBaselineDdl(db: RawDatabase): void {
  // shared_records: node_id is denormalized from updated_at (its nodeId
  // component) on every write — it feeds the sync responder's per-node
  // coverage watermark via the (node_id, updated_at) index without scanning
  // the table. label is an advisory appId/purpose interest-filter marker
  // (e.g. photos/thumbnail); NULL = general interest. See DataRecord.label.
  db.exec(
    qb.schema
      .createTable("shared_records")
      .ifNotExists()
      .addColumn("id", "text", (c) => c.primaryKey())
      .addColumn("type", "text", (c) => c.notNull())
      .addColumn("created_at", "text", (c) => c.notNull())
      .addColumn("updated_at", "text", (c) => c.notNull())
      .addColumn("node_id", "text", (c) => c.notNull())
      .addColumn("deleted_at", "text")
      .addColumn("version", "integer", (c) => c.notNull().defaultTo(1))
      .addColumn("content_hash", "text", (c) => c.notNull())
      .addColumn("object_storage_key", "text", (c) => c.notNull())
      .addColumn("mime_type", "text")
      .addColumn("size_bytes", "integer", (c) => c.notNull())
      .addColumn("original_filename", "text")
      // The source file's own dates, in ISO 8601; see DataRecord.originalCreatedAt.
      .addColumn("original_created_at", "text")
      .addColumn("original_updated_at", "text")
      .addColumn("origin_app_id", "text", (c) => c.notNull())
      .addColumn("parent_id", "text")
      // Stand-ins: a role, a reported fidelity, and the derived slot the unique
      // index below keys on. See `stand-ins/rules.ts` in protocol-primitives.
      .addColumn("stand_in_role", "text", (c) =>
        c.check(sql`stand_in_role IN ('canonical', 'smaller')`),
      )
      .addColumn("fidelity", "integer")
      // The threshold the platform judged an original by, and whether it
      // stands in for itself because no canonical encode could shrink it.
      // Platform-owned, like `fidelity` on an original.
      .addColumn("canonical_threshold", "integer")
      .addColumn("self_canonical", "integer")
      .addColumn("stand_in_slot", "text")
      .compile().sql,
  );

  const sharedRecordsIndexes = [
    qb.schema
      .createIndex("idx_shared_records_type")
      .ifNotExists()
      .on("shared_records")
      .column("type"),
    qb.schema
      .createIndex("idx_shared_records_node_watermark")
      .ifNotExists()
      .on("shared_records")
      .columns(["node_id", "updated_at"]),
    qb.schema
      .createIndex("idx_shared_records_origin_app")
      .ifNotExists()
      .on("shared_records")
      .column("origin_app_id"),
    qb.schema
      .createIndex("idx_shared_records_parent_id")
      .ifNotExists()
      .on("shared_records")
      .column("parent_id"),
    // Record-level dedup: "is there already a live record for these bytes
    // under this parent?", asked on **every** registration.
    //
    // The (filename, content_hash) unique index below cannot serve it — its
    // leading column is the filename, so a hash-only lookup would scan the
    // table once per write. Leading with content_hash is what makes the dedup
    // check affordable enough to be unconditional, and unconditional is what
    // makes "one object key, one record" an invariant rather than a hope.
    qb.schema
      .createIndex("idx_shared_records_content_hash")
      .ifNotExists()
      .on("shared_records")
      .columns(["content_hash", "parent_id", "deleted_at"]),
  ];
  for (const index of sharedRecordsIndexes) {
    db.exec(index.compile().sql);
  }

  // One live canonical stand-in per original, and one live stand-in per size.
  //
  // A plain column index rather than SQLite's partial index, so both engines
  // hold one index shape: DSQL rejects `WHERE` on CREATE INDEX, and the
  // serializers compute `stand_in_slot` — null on every record the rules do
  // not cover, including tombstones — so the partial predicate lives in the
  // column instead. NULL is distinct from NULL in a SQLite unique index, which
  // is exactly the reading wanted here: ordinary records never collide.
  db.exec(
    qb.schema
      .createIndex("uq_shared_records_stand_in_slot")
      .ifNotExists()
      .unique()
      .on("shared_records")
      .columns(["parent_id", "stand_in_slot"])
      .compile().sql,
  );

  // Duplicate-file prevention: (parent + filename + bytes) is unique among live
  // records. Tombstoned rows (deleted_at IS NOT NULL) are excluded so a
  // re-upload after delete is allowed.
  //
  // **This predicate is also the id rule.** `createDataRecord`
  // content-addresses a record's id from exactly these columns, so that two
  // nodes producing one file produce one row instead of colliding here. The two
  // are the same decision written in two languages: widen or narrow this index
  // and `identifiers/content-id.ts` has to move with it, or the class of record
  // that stops matching gets the sync wedge back. The DSQL index in
  // `admin-installer/src/dsql-schema-init.ts` is the third place, and says the
  // same thing.
  //
  // `parent_id` is in the key because the store cannot represent a shared
  // child: `parent_id` is one scalar column, so two originals whose derived
  // files are byte-identical under one name do not come to share a rendition —
  // the second registration overwrites the first record's parentage. Without
  // parentage in the key that overwrite is silent, and it needs no sync and no
  // carelessness to happen. See
  // `~/projects/starkeep/sync-duplicate-derivation-wedge-2026-08-29.md`.
  //
  // Both nullable columns are wrapped in `COALESCE`, which is why this is an
  // expression index rather than a column list. SQLite follows the standard and
  // treats NULL as distinct from NULL in a unique index, so naming `parent_id`
  // directly would silently stop constraining every top-level record — the
  // exact rows the constraint was originally written for. Coalescing to the
  // empty string makes a missing value equal to itself, which is what DSQL's
  // `NULLS NOT DISTINCT` does there and what `content-id.ts` does when it
  // hashes.
  //
  // Nothing drops the `uq_shared_records_filename_hash` this replaces, which
  // predates the ledger. A database carrying the superseded index would keep
  // enforcing the narrower rule and reject exactly the derived children this
  // key exists to separate; dropping it needs a migration.
  db.exec(
    qb.schema
      .createIndex("uq_shared_records_parent_filename_hash")
      .ifNotExists()
      .unique()
      .on("shared_records")
      .expression(sql`COALESCE(parent_id, ''), COALESCE(original_filename, ''), content_hash`)
      .where(sql.ref("deleted_at"), "is", null)
      .compile().sql,
  );

  db.exec(
    qb.schema
      .createTable("shared_access_grants")
      .ifNotExists()
      .addColumn("app_id", "text", (c) => c.notNull())
      .addColumn("type_id", "text", (c) => c.notNull())
      .addColumn("access", "text", (c) => c.notNull().check(sql`access IN ('read', 'readwrite')`))
      .addColumn("metadata_write", "integer", (c) => c.notNull().defaultTo(0))
      .addColumn("created_at", "text", (c) => c.notNull().defaultTo(sql`(datetime('now'))`))
      .addPrimaryKeyConstraint("pk_shared_access_grants", ["app_id", "type_id"] as never[])
      .compile().sql,
  );
  db.exec(
    qb.schema
      .createIndex("idx_shared_access_grants_app")
      .ifNotExists()
      .on("shared_access_grants")
      .column("app_id")
      .compile().sql,
  );

  // shared_record_labels — cross-app assertions about common records; the
  // local mirror of DSQL's shared.record_labels. See records/labels.ts in
  // protocol-primitives for what a label is and why app_id is a column rather
  // than a string prefix.
  db.exec(
    qb.schema
      .createTable("shared_record_labels")
      .ifNotExists()
      .addColumn("record_id", "text", (c) => c.notNull())
      .addColumn("app_id", "text", (c) => c.notNull())
      .addColumn("key", "text", (c) => c.notNull())
      // In the primary key, so a key is set-valued (faces=Alice and faces=Bob
      // are two rows), and therefore NOT NULL — a bare flag is "". See the
      // matching comment in dsql-schema-init.ts.
      .addColumn("value", "text", (c) => c.notNull())
      // Denormalized from shared_records.type (immutable), so read gating
      // never joins back — on the reverse path that join is unbounded.
      .addColumn("record_type", "text", (c) => c.notNull())
      .addColumn("created_at", "text", (c) => c.notNull())
      .addColumn("updated_at", "text", (c) => c.notNull())
      .addColumn("node_id", "text", (c) => c.notNull())
      .addColumn("deleted_at", "text")
      .addPrimaryKeyConstraint("pk_shared_record_labels", [
        "record_id",
        "app_id",
        "key",
        "value",
      ] as never[])
      .compile().sql,
  );
  const sharedRecordLabelsIndexes = [
    // The reverse path. Column order mirrors DSQL's idx_record_labels_reverse
    // exactly — see the long comment there for why each column is where it is.
    // SQLite *does* support partial indexes, so `deleted_at` could have been a
    // WHERE clause here; it is a key column instead so the two backends have
    // one index shape between them and a query planned on one is planned the
    // same on the other.
    qb.schema
      .createIndex("idx_shared_record_labels_reverse")
      .ifNotExists()
      .on("shared_record_labels")
      .columns(["app_id", "key", "deleted_at", "value", "record_id"]),
    qb.schema
      .createIndex("idx_shared_record_labels_node_watermark")
      .ifNotExists()
      .on("shared_record_labels")
      .columns(["node_id", "updated_at"]),
  ];
  for (const index of sharedRecordLabelsIndexes) {
    db.exec(index.compile().sql);
  }

  // shared_object_availability — whether this node can serve an object's bytes
  // right now.
  //
  // Keyed by object key rather than record id: keys are content-addressed, so
  // two records legitimately share one object, and readability is a property of
  // the object. Per-record rows could disagree about one blob.
  //
  // Rows exist only for objects something has told us about; absence means the
  // default (instant). That is what "maintained, not computed" buys — a listing
  // costs one batched read instead of a HeadObject per record.
  db.exec(
    qb.schema
      .createTable("shared_object_availability")
      .ifNotExists()
      .addColumn("object_storage_key", "text", (c) => c.primaryKey())
      .addColumn("state", "text", (c) => c.notNull())
      .addColumn("tier", "text")
      .addColumn("expected_latency_hours", "integer")
      .addColumn("ready_at_ms", "integer")
      .addColumn("restored_until_ms", "integer")
      .addColumn("observed_at_ms", "integer", (c) => c.notNull())
      .compile().sql,
  );

  // shared_app_label_keys — manifest-declared label keys, written by the
  // installer and readable by every app. Cross-app readability is the point:
  // discoverability is why keys are declared in a manifest rather than counted
  // at runtime. Local mirror of DSQL's shared.app_label_keys.
  db.exec(
    qb.schema
      .createTable("shared_app_label_keys")
      .ifNotExists()
      .addColumn("app_id", "text", (c) => c.notNull())
      .addColumn("key", "text", (c) => c.notNull())
      .addColumn("description", "text")
      .addColumn("created_at", "text", (c) => c.notNull().defaultTo(sql`(datetime('now'))`))
      .addPrimaryKeyConstraint("pk_shared_app_label_keys", ["app_id", "key"] as never[])
      .compile().sql,
  );

  db.exec(
    qb.schema
      .createTable("shared_app_registry")
      .ifNotExists()
      .addColumn("app_id", "text", (c) => c.primaryKey())
      .addColumn("name", "text", (c) => c.notNull())
      .addColumn("version", "text", (c) => c.notNull())
      .addColumn("tier", "text", (c) => c.notNull().defaultTo("app"))
      .addColumn("manifest", "text", (c) => c.notNull())
      .addColumn("status", "text", (c) => c.notNull().defaultTo("installing"))
      .addColumn("hmac_secret", "text", (c) => c.notNull())
      .addColumn("installed_at", "text", (c) => c.notNull().defaultTo(sql`(datetime('now'))`))
      .addColumn("updated_at", "text", (c) => c.notNull().defaultTo(sql`(datetime('now'))`))
      // The folder the app was installed from; null for a built-in app.
      .addColumn("source_dir", "text")
      .compile().sql,
  );

  db.exec(
    qb.schema
      .createTable("shared_app_install_steps")
      .ifNotExists()
      .addColumn("app_id", "text", (c) => c.notNull())
      .addColumn("operation", "text", (c) =>
        c.notNull().check(sql`operation IN ('install', 'uninstall')`),
      )
      .addColumn("step", "text", (c) => c.notNull())
      .addColumn("status", "text", (c) =>
        c.notNull().check(sql`status IN ('pending', 'done', 'failed')`),
      )
      .addColumn("error", "text")
      .addColumn("updated_at", "text", (c) => c.notNull().defaultTo(sql`(datetime('now'))`))
      .addPrimaryKeyConstraint("pk_shared_app_install_steps", [
        "app_id",
        "operation",
        "step",
      ] as never[])
      .compile().sql,
  );

  // App-specific syncable namespace registry. One row per installed app that
  // declared `infraRequirements.appSpecificSyncable`. Lists the tables the
  // installer materialized as `<app_id>_syncable_<name>` and whether the app
  // opted into the `apps/<app_id>/syncable/` file prefix. Read by the SDK to
  // gate row CRUD/file ops and by the sync engine to enumerate what to sync.
  db.exec(
    qb.schema
      .createTable("app_syncable_namespaces")
      .ifNotExists()
      .addColumn("app_id", "text", (c) => c.primaryKey())
      .addColumn("tables_json", "text", (c) => c.notNull())
      .addColumn("files_enabled", "integer", (c) => c.notNull().defaultTo(0))
      .addColumn("created_at", "text", (c) => c.notNull().defaultTo(sql`(datetime('now'))`))
      .compile().sql,
  );

  // App data kept after uninstall. Uninstall removes the app and keeps its
  // syncable tables and files; this row records which tables those are once
  // the namespace row is gone. One row means "kept data with no app installed":
  // a reinstall adopts the tables and deletes the row, and deleting the data
  // deletes it too. Additive, so an existing DB gains it on the next start.
  db.exec(
    qb.schema
      .createTable("retained_app_data")
      .ifNotExists()
      .addColumn("app_id", "text", (c) => c.primaryKey())
      .addColumn("name", "text", (c) => c.notNull())
      .addColumn("tables_json", "text", (c) => c.notNull())
      .addColumn("files_enabled", "integer", (c) => c.notNull().defaultTo(0))
      .addColumn("retained_at", "text", (c) => c.notNull().defaultTo(sql`(datetime('now'))`))
      .compile().sql,
  );

  // Per-category metadata tables on parity with DSQL. Generated from CATEGORIES
  // so adding a category or a column is a single edit in @starkeep/protocol-primitives's
  // core-types.ts. `other` has no metadata columns and gets no table.
  for (const c of CATEGORIES) {
    if (!hasMetadataTable(c.id)) continue;
    const table = `shared_record_${c.id}_metadata`;
    db.exec(sqliteMetadataDdl(c, table));
    // Same index as the DSQL side, so a predicate that seeks in the cloud
    // seeks locally too.
    for (const index of metadataIndexDdls(c, "sqlite", table)) db.exec(index.sql);
  }
}

/**
 * Bring a local store to the newest migration this build knows: create a new
 * store, stamp a store from before the ledger, and run pending migrations.
 * Kept for callers that open a store without the adapter, such as tests.
 */
export function initializeLocalSchema(db: RawDatabase, options: LocalMigrateOptions = {}): void {
  migrateLocalStore(db, options);
}
