/**
 * The cloud database's schema for cloud-data-server.
 *
 * The cloud database keeps a migration ledger, `platform.schema_migrations`
 * (STA-295). Each install ensures the roles, runs the pending migrations
 * through `dsql-migrations/runner.ts`, and rebinds the installer's IAM
 * mapping. `applyBaselineDdl` below is migration `0001_baseline`: it runs
 * once on a new cluster, and stamps a cluster from before the ledger after
 * its guards bring the cluster to the baseline's layout. Released schemas
 * change only through a new migration in `dsql-migrations/`. Every statement
 * stays idempotent (CREATE ... IF NOT EXISTS for tables, pre-check for
 * roles), so a run that stopped repeats safely.
 *
 * IMPORTANT — Aurora DSQL has a much narrower PostgreSQL surface than stock
 * Postgres. Things that WILL break here:
 *
 *   1. Multiple DDL statements in one transaction → SQLSTATE 0A000
 *      "multiple ddl statements not supported in a transaction". The pg driver
 *      runs a multi-statement string as a single simple-query, which is
 *      implicitly one transaction — so we CANNOT batch DDL by sending one big
 *      SQL blob. Every DDL statement here is executed individually so each
 *      runs in its own implicit transaction.
 *
 *   2. DO $$ ... $$ blocks (PL/pgSQL anonymous code blocks) → SQLSTATE 0A000
 *      "unsupported statement: Do". DSQL does not support PL/pgSQL. To make
 *      `CREATE ROLE` idempotent we do an explicit `SELECT FROM pg_roles`
 *      pre-check and conditionally issue the CREATE — see `ensureRole` below.
 *
 *   3. FOREIGN KEY constraints (including `REFERENCES ... ON DELETE ...`)
 *      → SQLSTATE 0A000 "FOREIGN KEY constraint not supported" when this file
 *      was written, so the baseline has none, and application code keeps its
 *      rows together (cloud-data-server's delete paths, etc.). AWS documents
 *      them today, and migration `0011_public_share_previews` uses one.
 *
 *   4. Partial indexes (`CREATE INDEX ... WHERE ...`) → SQLSTATE 0A000
 *      "WHERE not supported for CREATE INDEX". Fold the predicate columns
 *      into the index key instead (DSQL allows multiple NULLs in a unique
 *      index, so nullable columns can preserve "ignore these rows" semantics).
 *
 *   5. Synchronous secondary indexes → SQLSTATE 0A000 "unsupported mode.
 *      please use CREATE INDEX ASYNC.". DSQL builds secondary indexes
 *      asynchronously. `IF NOT EXISTS` IS accepted on the async form and is
 *      how every index here is made idempotent — see `ensureIndex` below.
 *
 *      This entry used to claim the opposite, and the claim was wrong for
 *      three months. The error above names `ASYNC` as the remedy, so hitting
 *      it while writing `CREATE INDEX IF NOT EXISTS` reads as a rejection of
 *      the guard rather than of the synchronous form. Probed against the live
 *      cluster on 2026-09-10 (`debug:dsql-capabilities --ddl`): the guarded
 *      async form succeeds both when the index is absent and when it already
 *      exists, and the unguarded form fails with 42P07 against an existing
 *      index — so the guard is doing real work rather than being tolerated.
 *
 *   6. `ALTER TABLE ALTER COLUMN SET NOT NULL` → SQLSTATE 0A000 "unsupported
 *      ALTER TABLE ALTER COLUMN ...", and `ALTER TABLE ADD CONSTRAINT ...
 *      CHECK` likewise. A column added to a table that already exists is
 *      therefore nullable forever, and a CHECK constraint can only arrive with
 *      the `CREATE TABLE` that declares the column. `ADD COLUMN` does work, and
 *      `ADD COLUMN IF NOT EXISTS` works and suppresses the duplicate — the
 *      unguarded form fails with 42701 against an existing column, so the guard
 *      does real work and needs no `information_schema` pre-check. A CHECK
 *      constraint written into `CREATE TABLE` is accepted and enforced (23514
 *      on an out-of-domain row). All probed against the live cluster on
 *      2026-09-10 (`debug:dsql-capabilities --ddl`).
 *
 *      The ordering these facts impose: add a column *before* any index or
 *      write naming it. `CREATE TABLE IF NOT EXISTS` is silent about a table it
 *      does not create, so a new column in the DDL text never reaches an
 *      existing table, and the first statement referencing the column dies with
 *      42703.
 *
 * If you add to this file, keep every entry to a single non-PL/pgSQL
 * statement with no FK constraints or partial-index predicates, and use the
 * role/index pre-check pattern for anything Postgres would normally express
 * as `IF NOT EXISTS ... DO`.
 */

import { Kysely, PostgresDialect, sql } from "kysely";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import {
  CATEGORIES,
  pgMetadataDdl,
  metadataIndexDdls,
  hasMetadataTable,
  OWNER_COLUMN,
} from "@starkeep/protocol-primitives";
import { backfillNodeWatermarks, createNodeWatermarkTable } from "./node-watermark-ddl";
import { createDsqlPool } from "./dsql-pool";
import { retryOnTransientDbError } from "./retry-on-access-denied";
import {
  kyselyRunner,
  migrateCloudDatabase,
  recordNothingToCleanUp,
  type CloudMigrateOptions,
  type CloudMigrateResult,
  type SqlRunner,
} from "./dsql-migrations";
import { commonDataKeysInUse } from "./old-layout-records";

export interface SchemaInitOptions {
  /** How the install runs the cloud database's migrations. */
  migrate?: CloudMigrateOptions;
  hostname: string;
  region: string;
  stackPrefix: string;
  accountId: string;
  credentials: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
}

/**
 * PG identifier for the privileged installer user. Matches the convention
 * used elsewhere in dsql-ddl.ts (lowercase, hyphens → underscores).
 */
export function installerPgUser(stackPrefix: string): string {
  return `${stackPrefix}_installer`.toLowerCase().replace(/-/g, "_");
}

async function makeDb(opts: SchemaInitOptions): Promise<Kysely<Record<string, never>>> {
  const signer = new DsqlSigner({
    hostname: opts.hostname,
    region: opts.region,
    credentials: opts.credentials,
  });
  const token = await signer.getDbConnectAdminAuthToken();
  const pgPool = createDsqlPool(
    {
      host: opts.hostname,
      port: 5432,
      database: "postgres",
      user: "admin",
      password: token,
      ssl: { rejectUnauthorized: true },
      max: 1,
    },
    { label: opts.hostname },
  );
  return new Kysely({ dialect: new PostgresDialect({ pool: pgPool }) });
}

/**
 * Idempotent CREATE ROLE for DSQL. DSQL has no DO blocks, so we pre-check
 * pg_roles and only run CREATE when the role is absent. `createSql` must be a
 * single statement (no trailing semicolon, no PL/pgSQL).
 */
async function ensureRole(
  db: Kysely<Record<string, never>>,
  rolname: string,
  createSql: string,
): Promise<void> {
  const existing = await sql<{ exists: boolean }>`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${rolname}) AS exists
  `.execute(db);
  if (existing.rows[0]?.exists) return;
  await sql.raw(createSql).execute(db);
}

/**
 * Run one `CREATE INDEX ASYNC ... IF NOT EXISTS`.
 *
 * A wrapper rather than a bare `sql.raw` so the requirement stays visible at
 * every call site: DSQL refuses a synchronous secondary index, and the guard is
 * what makes a re-run of the installer a no-op.
 *
 * This used to pre-check `pg_indexes` because the file's header claimed the
 * async form refused `IF NOT EXISTS`. It does not — see note 5 above. The
 * pre-check was a round trip per index and a race between the check and the
 * create; the guard is neither.
 */
async function ensureIndex(db: Kysely<Record<string, never>>, createSql: string): Promise<void> {
  if (!/\bIF NOT EXISTS\b/i.test(createSql)) {
    throw new Error(`ensureIndex requires an IF NOT EXISTS guard: ${createSql}`);
  }
  await sql.raw(createSql).execute(db);
}

/**
 * Apply the full cloud schema DDL. Each statement runs in its own implicit
 * transaction — see the DSQL note at the top of this file.
 *
 * A DSQL optimistic-concurrency conflict (`OC001`, "schema has been updated by
 * another transaction") or a dropped connection replays the whole body on a
 * fresh connection, as the per-app DDL in `dsql-ddl.ts` does. An asynchronous
 * index build changes the catalog under the next statement, so a run that
 * creates tables and indexes back to back can meet one. Every statement here
 * is idempotent, so a replay converges.
 */
export async function initializeCloudSchema(opts: SchemaInitOptions): Promise<CloudMigrateResult> {
  return retryOnTransientDbError("cloud schema DDL", () => applyCloudSchema(opts));
}

async function applyCloudSchema(opts: SchemaInitOptions): Promise<CloudMigrateResult> {
  const installer = installerPgUser(opts.stackPrefix);

  const db = await makeDb(opts);
  try {
    // Roles first: the baseline's grants and the ledger's grants name them.
    // Every run, because they are access, not schema.
    await ensureRole(db, "manager_ddl", `CREATE ROLE manager_ddl LOGIN`);
    await ensureRole(db, "user_data_owner", `CREATE ROLE user_data_owner`);
    await ensureRole(db, installer, `CREATE ROLE "${installer}" LOGIN`);

    const result = await migrateCloudDatabase(db as unknown as Kysely<never>, {
      installer,
      baseline: () => applyBaselineDdl(db, installer),
      ...opts.migrate,
    });

    await ensureInstallerMapping(db, opts, installer);
    return result;
  } finally {
    await db.destroy();
  }
}

/**
 * Record that nothing of the layout before `migrationId` remains. Only `admin`
 * writes the ledger. A second run keeps the first record.
 */
export async function recordCleanUp(
  opts: Omit<SchemaInitOptions, "migrate">,
  cleaned: { migrationId: string; build: string },
): Promise<void> {
  await asAdmin("cleanup record", opts, (run) =>
    recordNothingToCleanUp(run, [cleaned.migrationId], cleaned.build),
  );
}

/** {@link commonDataKeysInUse} as `admin`, the one role that reads every member's records. */
export async function readCommonDataKeysInUse(
  opts: Omit<SchemaInitOptions, "migrate">,
  keys: readonly string[],
): Promise<string[]> {
  return asAdmin("records of old files", opts, (run) => commonDataKeysInUse(run, keys));
}

async function asAdmin<T>(
  label: string,
  opts: Omit<SchemaInitOptions, "migrate">,
  body: (run: SqlRunner) => Promise<T>,
): Promise<T> {
  return retryOnTransientDbError(label, async () => {
    const db = await makeDb(opts);
    try {
      return await body(kyselyRunner(db as unknown as Kysely<never>));
    } finally {
      await db.destroy();
    }
  });
}

/**
 * Migration `0001_baseline` of the cloud database: every schema, table,
 * index and grant of the shared schema as the build before the ledger left
 * it. The `ADD COLUMN IF NOT EXISTS` guards and the backfills that follow
 * them bring a cluster from before the ledger to that layout when the runner
 * adopts it, and do nothing on a new cluster. The baseline is released: a
 * change to the layout goes into a new migration in `dsql-migrations/`, never
 * into this function.
 */
export async function applyBaselineDdl(
  db: Kysely<Record<string, never>>,
  installer: string,
): Promise<void> {
  const grantStatements: string[] = [
    `GRANT CREATE, USAGE ON SCHEMA shared TO manager_ddl`,
    `GRANT ALL PRIVILEGES ON SCHEMA shared TO user_data_owner`,
    // Installer connects as <stackPrefix>_installer to read/write the
    // install-step ledger and app registry, both in `shared`. Table grants
    // alone aren't enough — schema-level USAGE is required to resolve the
    // qualified names.
    `GRANT USAGE ON SCHEMA shared TO "${installer}"`,
    // PUBLIC needs USAGE too: shared.access_grants and
    // shared.app_syncable_namespaces are granted SELECT to PUBLIC below,
    // which is meaningless without schema USAGE.
    `GRANT USAGE ON SCHEMA shared TO PUBLIC`,
  ];

  await db.schema.createSchema("shared").ifNotExists().execute();
  for (const stmt of grantStatements) {
    await sql.raw(stmt).execute(db);
  }

  // shared.records — single flat table for all common data types.
  // parent_id is a plain text column: DSQL has no FK constraints, so the
  // app must clear/repoint dangling parent_id values on delete.
  // Every record is file-backed; no inline content column.
  // node_id is denormalized from updated_at (its nodeId component) on every
  // write. Feeds the sync responder's per-node coverage watermark via the
  // (node_id, updated_at) index without scanning the table.
  //
  // Owned tables — records, labels, availability and the metadata tables —
  // lead with `user_id`, first in the primary key and in every index. The
  // cloud holds every user's library in these tables, and the broker's
  // user-scoped compiler fills and filters the column on every statement;
  // see storage-aurora-dsql's `owner-scope.ts`. Record ids are
  // content-addressed, so two users holding one file hold one id each, and
  // the key keeps them two rows.
  await db.schema
    .createTable("shared.records")
    .ifNotExists()
    .addColumn(OWNER_COLUMN, "text", (c) => c.notNull())
    .addColumn("id", "text", (c) => c.notNull())
    .addColumn("type", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("node_id", "text", (c) => c.notNull())
    .addColumn("deleted_at", "text")
    .addColumn("version", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("content_hash", "text", (c) => c.notNull())
    .addColumn("object_storage_key", "text", (c) => c.notNull())
    .addColumn("mime_type", "text")
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("original_filename", "text")
    // The source file's own dates, in ISO 8601; see DataRecord.originalCreatedAt.
    .addColumn("original_created_at", "text")
    .addColumn("original_updated_at", "text")
    .addColumn("origin_app_id", "text", (c) => c.notNull())
    .addColumn("parent_id", "text")
    .addColumn("stand_in_role", "text", (c) =>
      c.check(sql`stand_in_role IN ('canonical', 'smaller')`),
    )
    .addColumn("fidelity", "integer")
    .addColumn("canonical_threshold", "integer")
    .addColumn("self_canonical", "boolean")
    .addColumn("stand_in_slot", "text")
    .addPrimaryKeyConstraint("records_pkey", [OWNER_COLUMN, "id"] as never[])
    .execute();

  // The stand-in columns, for a cluster whose `shared.records` predates
  // them. `CREATE TABLE IF NOT EXISTS` is silent about a table it does not
  // create, so without these the index below dies with 42703 (limitation 6).
  // An added column cannot take the CHECK the CREATE TABLE carries; the
  // serializers only ever write the two roles, so the check is defence the
  // fresh table has and an upgraded one does without.
  for (const [column, type] of [
    ["stand_in_role", "text"],
    ["fidelity", "integer"],
    ["canonical_threshold", "integer"],
    ["self_canonical", "boolean"],
    ["stand_in_slot", "text"],
    // TEMPORARY: the source file's dates, for a cluster created before
    // 2026-11-13. Replaced by the schema versioning plan at
    // ~/projects/starkeep/plan-schema-and-bootstrap-versioning-2026-11-08.md.
    ["original_created_at", "text"],
    ["original_updated_at", "text"],
  ] as const) {
    await sql
      .raw(`ALTER TABLE shared.records ADD COLUMN IF NOT EXISTS ${column} ${type}`)
      .execute(db);
  }

  // shared.node_watermarks_records — per user, type and author, the highest
  // updated_at that has landed in shared.records. The broker raises an entry
  // in every write's transaction and reads sync coverage from these rows
  // instead of grouping every record the user owns. See node-watermark-ddl.ts.
  //
  // Its grants mirror shared.records exactly: Drive's role holds ALL through
  // the default privileges below, and each per-app role holds SELECT, plus
  // writes only where it may write shared.records (dsql-ddl.ts). Only a role
  // that may land a record may raise its entry.
  await createNodeWatermarkTable(
    db,
    "shared.node_watermarks_records",
    "type",
    "node_watermarks_records_pkey",
  );
  await backfillNodeWatermarks(db, "shared.node_watermarks_records", "shared.records", {
    column: "type",
  });

  await sql
    .raw(`ALTER DEFAULT PRIVILEGES IN SCHEMA shared GRANT ALL ON TABLES TO user_data_owner`)
    .execute(db);
  await sql
    .raw(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA shared TO user_data_owner`)
    .execute(db);

  // shared.access_grants — source of truth for application-layer enforcement
  await db.schema
    .createTable("shared.access_grants")
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("type_id", "text", (c) => c.notNull())
    .addColumn("access", "text", (c) => c.notNull())
    .addColumn("metadata_write", "boolean", (c) => c.notNull().defaultTo(false))
    .addPrimaryKeyConstraint("access_grants_pkey", ["app_id", "type_id"] as never[])
    .execute();
  await sql.raw(`GRANT SELECT ON shared.access_grants TO PUBLIC`).execute(db);
  await sql
    .raw(`GRANT INSERT, UPDATE, DELETE ON shared.access_grants TO "${installer}"`)
    .execute(db);

  // shared.app_mobile_identities — the Android build each installed app
  // ships, from its manifest's `mobile.android`. The broker reads it when a
  // mobile app registers an attested key, to learn which app the key speaks
  // for, so every role may read it, as with access_grants. Written when the
  // mobile app is installed, in the same transaction as the registry's
  // `mobile_app`, and removed with it; the broker admits an attested key
  // only while the row exists.
  await db.schema
    .createTable("shared.app_mobile_identities")
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.notNull().primaryKey())
    .addColumn("android_package", "text", (c) => c.notNull())
    // A JSON array of lowercase hex SHA-256 digests.
    .addColumn("android_cert_digests", "text", (c) => c.notNull())
    .addColumn("callback_scheme", "text", (c) => c.notNull())
    .execute();
  await sql.raw(`GRANT SELECT ON shared.app_mobile_identities TO PUBLIC`).execute(db);
  await sql
    .raw(`GRANT INSERT, UPDATE, DELETE ON shared.app_mobile_identities TO "${installer}"`)
    .execute(db);

  // shared.record_labels — cross-app assertions about common records.
  //
  // app_id is a column, never a client-supplied prefix: both data servers
  // set it from the authenticated subject, so an app cannot express another
  // app's namespace. It is also in the primary key, which is what keeps two
  // different apps from ever contending on the same row — the OCC-abort
  // problem that ruled out widening shared.records instead.
  //
  // record_type is denormalized from records.type so read gating never joins
  // back to shared.records (on the reverse path that join is over an
  // unbounded set). It cannot go stale: type is declared at creation and
  // immutable. Same trade already made for node_id.
  //
  // No FK on record_id — DSQL has none — so record deletion must tombstone
  // label rows in application code, and orphans are possible and tolerated.
  //
  // value is in the primary key, which is what makes a key set-valued:
  // photos/faces=Alice and photos/faces=Bob are two rows on one photo, and
  // each is found by the equality match the reverse index already serves.
  // Packed into one row they would need a substring scan instead — unindexable
  // and wrong ("Alice" matches "Alicent").
  //
  // Which forces value NOT NULL, since a PK column cannot be nullable. A bare
  // flag is the empty string: the state that carries meaning is row-present vs
  // row-absent, and NULL only duplicated what absence already said. It also
  // removes a genuine backend divergence — SQLite sorts NULLs first in an ASC
  // scan, Postgres sorts them last, which the reverse cursor had to normalize.
  await db.schema
    .createTable("shared.record_labels")
    .ifNotExists()
    .addColumn(OWNER_COLUMN, "text", (c) => c.notNull())
    .addColumn("record_id", "text", (c) => c.notNull())
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("key", "text", (c) => c.notNull())
    .addColumn("value", "text", (c) => c.notNull())
    .addColumn("record_type", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("node_id", "text", (c) => c.notNull())
    .addColumn("deleted_at", "text")
    .addPrimaryKeyConstraint("record_labels_pkey", [
      OWNER_COLUMN,
      "record_id",
      "app_id",
      "key",
      "value",
    ] as never[])
    .execute();

  // Per-app PG GRANTs stay category-coarse, exactly as they are for
  // shared.records: DSQL has no row-level security, so the per-app cut is
  // application-layer in both data servers. Not a new weakening — the same
  // trade already documented in docs/data-roles-and-permissions.md.
  await sql
    .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON shared.record_labels TO PUBLIC`)
    .execute(db);

  // shared.node_watermarks_labels — the label half of the node watermarks,
  // keyed by the label's record_type so a type-scoped read narrows it the
  // way it narrows labels. Granted to PUBLIC, mirroring shared.record_labels:
  // every app may write labels on types it can read, so every role must be
  // able to raise their entries.
  await createNodeWatermarkTable(
    db,
    "shared.node_watermarks_labels",
    "record_type",
    "node_watermarks_labels_pkey",
  );
  await sql
    .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON shared.node_watermarks_labels TO PUBLIC`)
    .execute(db);
  await backfillNodeWatermarks(db, "shared.node_watermarks_labels", "shared.record_labels", {
    column: "record_type",
  });

  // shared.object_availability — whether the cloud can serve an object's
  // bytes right now.
  //
  // Keyed by object key rather than record id: keys are content-addressed, so
  // two records legitimately share one object, and readability is a property
  // of the object. Per-record rows could disagree about one blob.
  //
  // Rows exist only for objects something has told us about; absence means
  // the default (instant). That is what "maintained, not computed" buys — a
  // listing costs one batched read instead of a HeadObject per record, which
  // would be O(library) on every grid scroll.
  await db.schema
    .createTable("shared.object_availability")
    .ifNotExists()
    .addColumn(OWNER_COLUMN, "text", (c) => c.notNull())
    .addColumn("object_storage_key", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull())
    .addColumn("tier", "text")
    .addColumn("expected_latency_hours", "integer")
    .addColumn("ready_at_ms", "bigint")
    .addColumn("restored_until_ms", "bigint")
    .addColumn("observed_at_ms", "bigint", (c) => c.notNull())
    .addPrimaryKeyConstraint("object_availability_pkey", [
      OWNER_COLUMN,
      "object_storage_key",
    ] as never[])
    .execute();

  // Granted to PUBLIC for the same reason shared.record_labels is: every app
  // reads this table on every listing (loadAvailabilityForPage batches it per
  // page), and DSQL has no row-level security, so the per-app cut is
  // application-layer either way — the trade already documented in
  // docs/data-roles-and-permissions.md.
  //
  // Without this grant every `GET /data/records` 500s with "permission denied
  // for table object_availability", for every app, because the listing path
  // reads availability unconditionally. Relying on the `ALTER DEFAULT
  // PRIVILEGES … TO user_data_owner` above is not enough on two counts: it
  // covers Drive only, and the `GRANT ALL … ON ALL TABLES` beside it ran
  // before this table existed.
  //
  // INSERT and UPDATE (no DELETE): rows are written by the S3-event and
  // reconcile paths and by POST /thaw-archive recording `restoring`, always as an
  // upsert — putAvailability is the only writer and nothing removes a row.
  await sql.raw(`GRANT SELECT, INSERT, UPDATE ON shared.object_availability TO PUBLIC`).execute(db);

  // shared.app_label_keys — the manifest-declared key registry.
  //
  // Capping *distinct keys per app* is the limit that actually enforces the
  // intent: byte caps alone don't stop an app using keys as data
  // (`ocr-<first-40-chars>` as a flag) with an unbounded key space that
  // poisons the reverse index. Declaring them in the manifest forces keys to
  // be schema.
  //
  // SELECT is granted to PUBLIC deliberately. Discoverability is the whole
  // reason this is a manifest declaration rather than a cheaper runtime
  // counter — app B's developer being able to enumerate what app A publishes
  // is the thing being paid for, and a registry only its owner can read
  // would buy nothing. Which keys an app declares is public schema, not user
  // data. Mirrors shared.access_grants above.
  await db.schema
    .createTable("shared.app_label_keys")
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("key", "text", (c) => c.notNull())
    .addColumn("description", "text")
    .addPrimaryKeyConstraint("app_label_keys_pkey", ["app_id", "key"] as never[])
    .execute();
  await sql.raw(`GRANT SELECT ON shared.app_label_keys TO PUBLIC`).execute(db);
  await sql
    .raw(`GRANT INSERT, UPDATE, DELETE ON shared.app_label_keys TO "${installer}"`)
    .execute(db);

  // Per-category metadata tables, generated from @starkeep/protocol-primitives's
  // CATEGORIES (plain-string DDL, executed via sql.raw). `other` has no
  // metadata columns and gets no table. record_id is logically an FK to
  // shared.records(id); DSQL has no FK constraints or ON DELETE CASCADE, so
  // deletes must be performed in application code (delete the metadata row
  // alongside the records row).
  for (const c of CATEGORIES.filter((c) => hasMetadataTable(c.id))) {
    const table = `shared.record_${c.id}_metadata`;
    await sql.raw(pgMetadataDdl(c, table)).execute(db);
    // Without these every metadata predicate is a full scan, which is why
    // the `capturedAt` ordering the storage layer already implements was
    // never worth reaching from a route.
    for (const index of metadataIndexDdls(c, "pg", table)) {
      await ensureIndex(db, index.sql);
    }
  }

  // app_install_steps — per-step state for idempotent install/uninstall.
  // PK is (app_id, operation, step): the same step name appears under
  // both `install` and `uninstall` (e.g. `attach_temp_install_ddl_policy`
  // is reused symmetrically by uninstall), so the operation must be part
  // of the key. Mirrors local/registry.ts's platform_app_install_steps in
  // sqlite.
  await db.schema
    .createTable("shared.app_install_steps")
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("operation", "text", (c) => c.notNull())
    .addColumn("step", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("updated_at", "timestamptz", (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn("error", "text")
    .addPrimaryKeyConstraint("app_install_steps_pkey", ["app_id", "operation", "step"] as never[])
    .execute();
  await sql
    .raw(`GRANT INSERT, UPDATE, DELETE, SELECT ON shared.app_install_steps TO "${installer}"`)
    .execute(db);

  // app_registry — one row per installed cloud app. Source of truth for
  // "which apps are currently installed in this cloud stack" so the UI
  // can surface install state without probing AWS resources.
  //
  // A row means the app's data side exists. `web_app` and `mobile_app` say
  // which surfaces the operator installed on top; a row may have neither,
  // as Drive does, whose registration serves the desktop's sync alone.
  await db.schema
    .createTable("shared.app_registry")
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.notNull().primaryKey())
    .addColumn("version", "text", (c) => c.notNull())
    .addColumn("name", "text")
    .addColumn("installed_at", "timestamptz", (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn("updated_at", "timestamptz", (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn("web_app", "boolean", (c) => c.notNull().defaultTo(false))
    .addColumn("mobile_app", "boolean", (c) => c.notNull().defaultTo(false))
    // The validated manifest the app was installed with, so uninstall needs
    // no source checkout.
    .addColumn("manifest", "text")
    // The fingerprint of the code the web app last deployed (see
    // sourceFingerprint), so Admin can tell when the folder's code moved
    // past it.
    .addColumn("web_source_hash", "text")
    // The commit of the repository the last install built from, and
    // whether its tracked files had uncommitted changes then
    // (deployed-source.ts). The deploy guard and `starkeep cloud status`
    // compare them with the folder's checkout.
    .addColumn("source_commit", "text")
    .addColumn("source_dirty", "boolean")
    // The cloud operator's address choice for the web app, `own` or
    // `shared`, null for the deployment's default; and the own address the
    // app answers on now, null on the shared address (own-address-sync.ts).
    .addColumn("address_choice", "text")
    .addColumn("own_address", "text")
    .execute();
  await sql
    .raw(`GRANT INSERT, UPDATE, DELETE, SELECT ON shared.app_registry TO "${installer}"`)
    .execute(db);
  // Read by every role, like shared.access_grants: the broker's consent
  // page lists the installed apps that serve outside clients. The rows
  // hold app ids, names and manifests, none of them a secret.
  await sql.raw(`GRANT SELECT ON shared.app_registry TO PUBLIC`).execute(db);
  // The surface columns, for a registry that predates them. Nullable on an
  // upgraded table (limitation 6), so each is filled once from what the
  // install left behind: a completed compute stack is the web app, and an
  // Android identity row is the mobile app.
  for (const column of ["web_app", "mobile_app"]) {
    await sql
      .raw(`ALTER TABLE shared.app_registry ADD COLUMN IF NOT EXISTS ${column} boolean`)
      .execute(db);
  }
  // TEMPORARY: adds the manifest column to a registry that predates it.
  // Replaced by ~/projects/starkeep/plan-schema-and-bootstrap-versioning-2026-11-08.md.
  await sql
    .raw(`ALTER TABLE shared.app_registry ADD COLUMN IF NOT EXISTS manifest text`)
    .execute(db);
  // TEMPORARY, as above: adds the web_source_hash column.
  await sql
    .raw(`ALTER TABLE shared.app_registry ADD COLUMN IF NOT EXISTS web_source_hash text`)
    .execute(db);
  // TEMPORARY, as above: adds the source columns.
  await sql
    .raw(`ALTER TABLE shared.app_registry ADD COLUMN IF NOT EXISTS source_commit text`)
    .execute(db);
  await sql
    .raw(`ALTER TABLE shared.app_registry ADD COLUMN IF NOT EXISTS source_dirty boolean`)
    .execute(db);
  // TEMPORARY, as above: adds the address columns (STA-95).
  for (const column of ["address_choice", "own_address"]) {
    await sql
      .raw(`ALTER TABLE shared.app_registry ADD COLUMN IF NOT EXISTS ${column} text`)
      .execute(db);
  }
  const registry = db as unknown as Kysely<Record<string, Record<string, unknown>>>;
  await registry
    .updateTable("shared.app_registry")
    .set((eb) => ({
      web_app: eb.exists(
        eb
          .selectFrom("shared.app_install_steps")
          .select(sql`1`.as("one"))
          .whereRef("shared.app_install_steps.app_id", "=", "shared.app_registry.app_id")
          .where("shared.app_install_steps.operation", "=", "install")
          .where("shared.app_install_steps.step", "=", "install_compute_stack")
          .where("shared.app_install_steps.status", "=", "done"),
      ),
    }))
    .where("web_app", "is", null)
    .execute();
  await registry
    .updateTable("shared.app_registry")
    .set((eb) => ({
      mobile_app: eb.exists(
        eb
          .selectFrom("shared.app_mobile_identities")
          .select(sql`1`.as("one"))
          .whereRef("shared.app_mobile_identities.app_id", "=", "shared.app_registry.app_id"),
      ),
    }))
    .where("mobile_app", "is", null)
    .execute();

  // App-specific syncable namespace registry. Mirrors the local SQLite
  // app_syncable_namespaces table. One row per installed app that declared
  // infraRequirements.appSpecificSyncable. The tables_json column is a JSON
  // array of { name, pkColumns } objects. Read by the pull path to
  // enumerate per-app tables for inline-HLC change synthesis.
  await db.schema
    .createTable("shared.app_syncable_namespaces")
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.notNull().primaryKey())
    .addColumn("tables_json", "text", (c) => c.notNull())
    .addColumn("files_enabled", "boolean", (c) => c.notNull().defaultTo(false))
    .execute();
  await sql.raw(`GRANT SELECT ON shared.app_syncable_namespaces TO PUBLIC`).execute(db);
  await sql
    .raw(`GRANT INSERT, UPDATE, DELETE ON shared.app_syncable_namespaces TO "${installer}"`)
    .execute(db);

  // App data kept after a cloud uninstall. Uninstall keeps an app's
  // `app_<appId>` schema, its Postgres role and its files-bucket prefix, and
  // this row records them once the namespace row is gone. A row means "kept
  // data with no app installed": a reinstall adopts the data and deletes the
  // row, and `cli:delete-app-data` deletes both. The install DDL writes and
  // deletes it as admin. The installer role reads it, so an uninstall can
  // check that the table exists before it changes anything.
  await db.schema
    .createTable("shared.retained_app_data")
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.notNull().primaryKey())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("tables_json", "text", (c) => c.notNull())
    .addColumn("files_enabled", "boolean", (c) => c.notNull().defaultTo(false))
    .addColumn("retained_at", "timestamptz", (c) => c.notNull().defaultTo(sql`now()`))
    .execute();
  await sql.raw(`GRANT SELECT ON shared.retained_app_data TO "${installer}"`).execute(db);

  // Duplicate-file prevention: (parent + filename + bytes) is unique among
  // live records. DSQL doesn't support partial indexes (no `WHERE` on CREATE
  // INDEX), so we include `deleted_at` in the key and use NULLS NOT
  // DISTINCT (PG 15+) so two live rows with NULL deleted_at collide.
  // Tombstoned rows carry distinct HLC stamps in deleted_at so they don't
  // block re-upload after delete. DSQL requires CREATE INDEX ASYNC for
  // secondary indexes.
  //
  // If DSQL rejects NULLS NOT DISTINCT, install fails loudly here and we
  // fall back to a sentinel-value scheme (see plan-cloud-auth-foundational
  // -fixes-2026-06-11.md).
  //
  // `createDataRecord` content-addresses a record's id from these same
  // columns so two nodes producing one file produce one row rather than
  // colliding here. Change this index and `identifiers/content-id.ts` has to
  // change with it, along with the SQLite index in
  // `storage-sqlite/src/schema/bootstrap.ts`. The three say one thing.
  //
  // `NULLS NOT DISTINCT` now carries all three nullable columns rather than
  // being tolerated for `deleted_at` alone: a missing parent and a missing
  // filename are values here, which is what makes two nameless rows holding
  // identical bytes one record instead of one row per node. SQLite reaches
  // the same rule through `COALESCE`, because a partial index there cannot
  // make NULL equal itself.
  //
  // The predecessor index keyed `(original_filename, content_hash,
  // deleted_at)` and is dropped rather than left beside this one, because a
  // surviving copy would keep enforcing the narrower rule and reject exactly
  // the derived children this key exists to separate.
  await sql.raw(`DROP INDEX IF EXISTS shared.uq_records_filename_hash`).execute(db);
  await ensureIndex(
    db,
    `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS uq_records_parent_filename_hash
       ON shared.records (user_id, parent_id, original_filename, content_hash, deleted_at)
       NULLS NOT DISTINCT`,
  );

  // Record-level dedup: "is there already a live record for these bytes
  // under this parent?", asked on every registration.
  //
  // uq_records_filename_hash cannot serve it — its leading column is the
  // filename, so a hash-only lookup scans the table once per write. Leading
  // with content_hash is what makes the check affordable enough to be
  // unconditional, and unconditional is what makes "one object key, one
  // record" an invariant rather than a hope.
  //
  // deleted_at is folded in rather than expressed as a WHERE, because DSQL
  // rejects partial indexes (SQLSTATE 0A000) — the same reason the unique
  // index above carries it as a column.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_records_content_hash
       ON shared.records (user_id, content_hash, parent_id, deleted_at)`,
  );

  // One live canonical stand-in per original, and one live stand-in per
  // size. DSQL has no partial indexes, so the predicate lives in the column:
  // the serializers compute `stand_in_slot` and leave it null on every
  // record the rules do not cover, tombstones included. The default NULLS
  // DISTINCT is the point — ordinary records never collide — which is why
  // this index, unlike uq_records_parent_filename_hash, does not say NULLS
  // NOT DISTINCT. The SQLite bootstrap holds the same index shape.
  await ensureIndex(
    db,
    `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS uq_records_stand_in_slot
       ON shared.records (user_id, parent_id, stand_in_slot)`,
  );

  // Backs the sync responder's per-node coverage watermark
  // (getNodeWatermarks): MAX(updated_at) GROUP BY node_id as an
  // index-only scan instead of a per-exchange table scan.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_records_node_watermark
       ON shared.records (user_id, node_id, updated_at)`,
  );

  // The reverse label path: "which records has `alpha` labelled
  // `ocr-available`", and "…labelled `quality = high`". This is the query
  // that makes labels worth having — it is what replaces "ask app A about
  // every file". Every column earns its place, and the shape was verified
  // against a live DSQL cluster before it was written down (see §3b of
  // plan-cross-app-record-labels-2026-07-27.md):
  //
  //   deleted_at is the THIRD key column, before value, so live rows form a
  //   contiguous range. Retraction is a tombstone (it has to be — the
  //   retraction itself must sync) and DSQL has no partial indexes, so
  //   `WHERE deleted_at IS NULL` cannot be baked into the definition. DSQL
  //   plans it as a scan key: measured behind 20,000 tombstones, this scans
  //   20 index entries where the same index without the column scans 20,040.
  //   Moving or dropping it silently reintroduces that.
  //
  //   value is in the index so `labelValue=high` is a seek rather than a
  //   filter over every record the app ever labelled. It also costs nothing
  //   for flag-only keys, where it is constant within the range.
  //
  //   record_type is an INCLUDE payload, so the caller's readable-type set
  //   is applied while scanning rather than after fetching records — the
  //   plan comes back as an Index Only Scan with no heap access at all.
  //   INCLUDE rather than a key column because it is never a seek boundary,
  //   and promoting it would push it into the residual sort order that the
  //   pagination cursor is derived from.
  //
  //   user_id leads, pinned by equality on every statement: each user's
  //   labels are a range of their own.
  //
  // The residual order with user_id/app_id/key/deleted_at pinned is
  // (value, record_id) — which is exactly what the cursor encodes. Do not
  // "tidy" the column order.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_record_labels_reverse
       ON shared.record_labels (user_id, app_id, key, deleted_at, value, record_id)
       INCLUDE (record_type)`,
  );

  // Sync watermark, mirroring idx_records_node_watermark.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_record_labels_node_watermark
       ON shared.record_labels (user_id, node_id, updated_at)`,
  );

  // public_sharing — public links, outside the user cut.
  //
  // A public share is looked up by its link token before anyone knows whose
  // it is, so the table cannot lead with the owner column the way an owned
  // table does: the owner-scope compiler would pin every lookup to a user
  // the request has not named yet. It sits beside the registry and the
  // grants instead, and the broker checks `owner_user_id` against the
  // caller on every owner route. See `public-shares.ts` in the
  // cloud-data-server.
  //
  // `app_capabilities` records which installed apps the person approved to
  // publish public links (the manifest's `infraRequirements.publicSharing`).
  // Written by the installer, read by every role, like shared.access_grants.
  //
  // `public_shares` is read and written by every app role, like
  // shared.record_labels: DSQL has no row-level security, so the cut by app
  // and by owner is the broker's, and the installer may read and delete rows
  // for admin-web's list and for uninstall.
  await db.schema.createSchema("public_sharing").ifNotExists().execute();
  await sql.raw(`GRANT USAGE ON SCHEMA public_sharing TO PUBLIC`).execute(db);
  await db.schema
    .createTable("public_sharing.app_capabilities")
    .ifNotExists()
    .addColumn("app_id", "text", (c) => c.notNull().primaryKey())
    .execute();
  await sql.raw(`GRANT SELECT ON public_sharing.app_capabilities TO PUBLIC`).execute(db);
  await sql
    .raw(`GRANT INSERT, UPDATE, DELETE ON public_sharing.app_capabilities TO "${installer}"`)
    .execute(db);
  // A share names a label or one record (`source_kind`), and a record share
  // of an image or video serves its stand-in or its original (`serves`).
  await db.schema
    .createTable("public_sharing.public_shares")
    .ifNotExists()
    .addColumn("id", "text", (c) => c.notNull().primaryKey())
    .addColumn("link_token", "text", (c) => c.notNull())
    .addColumn("owner_user_id", "text", (c) => c.notNull())
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("source_kind", "text", (c) =>
      c.notNull().check(sql`source_kind IN ('label', 'record')`),
    )
    .addColumn("label_key", "text")
    .addColumn("label_value", "text")
    .addColumn("record_id", "text")
    .addColumn("serves", "text", (c) => c.notNull().check(sql`serves IN ('stand-in', 'original')`))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("item_id_salt", "text", (c) => c.notNull())
    .addColumn("created_at_ms", "bigint", (c) => c.notNull())
    .addColumn("expires_at_ms", "bigint")
    .execute();
  await sql
    .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON public_sharing.public_shares TO PUBLIC`)
    .execute(db);
  // The anonymous route's one lookup. Unique, so a rotated token can never
  // name two shares.
  await ensureIndex(
    db,
    `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS uq_public_shares_link_token
       ON public_sharing.public_shares (link_token)`,
  );
  // The owner's list, and the list of one label's or one record's public
  // shares.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_public_shares_owner
       ON public_sharing.public_shares
       (owner_user_id, app_id, source_kind, label_key, label_value, record_id)`,
  );

  // delegation — outside clients' access, outside the user cut.
  //
  // A delegation token names its row, and the broker finds the row before
  // the row names a user, as with a public share's link token. So the table
  // sits outside the owner-scope compiler, and the broker checks `user_id`
  // and `app_id` against the token on every call. The broker reads and
  // writes rows as Starkeep Drive, the platform's standing identity, and
  // the installer deletes an app's rows on uninstall. DSQL has no row-level
  // security, so every role may touch the table, as with public shares; the
  // stored Cognito refresh token is encrypted under a key only the broker
  // reads. See `delegation-store.ts` in the cloud-data-server.
  await db.schema.createSchema("delegation").ifNotExists().execute();
  await sql.raw(`GRANT USAGE ON SCHEMA delegation TO PUBLIC`).execute(db);
  await db.schema
    .createTable("delegation.grants")
    .ifNotExists()
    .addColumn("id", "text", (c) => c.notNull().primaryKey())
    .addColumn("user_id", "text", (c) => c.notNull())
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("channel", "text", (c) => c.notNull().check(sql`channel IN ('app', 'platform')`))
    .addColumn("mode", "text", (c) => c.notNull().check(sql`mode IN ('read', 'readwrite')`))
    .addColumn("client_name", "text", (c) => c.notNull())
    .addColumn("cognito_refresh_ciphertext", "text", (c) => c.notNull())
    .addColumn("created_at_ms", "bigint", (c) => c.notNull())
    .addColumn("expires_at_ms", "bigint", (c) => c.notNull())
    .addColumn("revoked_at_ms", "bigint")
    .addColumn("last_used_at_ms", "bigint")
    .addColumn("last_write_at_ms", "bigint")
    // An OAuth client's `client_id` URL and its redirect URI's host. Null
    // on a delegation created on the consent page with a pasted token.
    .addColumn("client_id", "text")
    .addColumn("redirect_host", "text")
    .execute();
  // TEMPORARY: adds the OAuth columns to a grants table that predates them.
  // Replaced by ~/projects/starkeep/plan-schema-and-bootstrap-versioning-2026-11-08.md.
  for (const column of ["client_id", "redirect_host"]) {
    await sql
      .raw(`ALTER TABLE delegation.grants ADD COLUMN IF NOT EXISTS ${column} text`)
      .execute(db);
  }
  await sql.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON delegation.grants TO PUBLIC`).execute(db);
  // The connections page's list.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_delegation_grants_user
       ON delegation.grants (user_id, app_id)`,
  );

  // An OAuth authorization in progress: the client's request, held from the
  // sign-in to the consent page's approval, then the authorization code's
  // hash until the client exchanges it. The row's id becomes the grant's
  // id, so the sealed Cognito refresh token's associated data stays valid
  // when the token moves to the grant. Rows live ten minutes. A person's own
  // request for a token or a job waits here too, from the sign-in to the
  // approval, with the client's fields empty.
  await db.schema
    .createTable("delegation.authorizations")
    .ifNotExists()
    .addColumn("id", "text", (c) => c.notNull().primaryKey())
    .addColumn("user_id", "text", (c) => c.notNull())
    .addColumn("user_email", "text", (c) => c.notNull())
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("resource", "text", (c) => c.notNull())
    .addColumn("client_id", "text", (c) => c.notNull())
    .addColumn("client_name", "text", (c) => c.notNull())
    .addColumn("redirect_uri", "text", (c) => c.notNull())
    .addColumn("state", "text")
    .addColumn("code_challenge", "text", (c) => c.notNull())
    .addColumn("requested_scope", "text", (c) => c.notNull())
    // Set by the approval.
    .addColumn("mode", "text", (c) => c.check(sql`mode IN ('read', 'readwrite')`))
    .addColumn("days", "integer")
    .addColumn("cognito_refresh_ciphertext", "text", (c) => c.notNull())
    .addColumn("code_hash", "text")
    .addColumn("code_expires_at_ms", "bigint")
    .addColumn("created_at_ms", "bigint", (c) => c.notNull())
    .addColumn("expires_at_ms", "bigint", (c) => c.notNull())
    .addColumn("used_at_ms", "bigint")
    .execute();
  await sql
    .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON delegation.authorizations TO PUBLIC`)
    .execute(db);
  // The token endpoint finds a row by its code's hash.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_delegation_authorizations_code
       ON delegation.authorizations (code_hash)`,
  );

  // An OAuth refresh token, by its SHA-256 hash. A refresh rotates the
  // token: the old row gains `rotated_at_ms`, and a new row takes its place.
  // A token never outlives its grant.
  await db.schema
    .createTable("delegation.refresh_tokens")
    .ifNotExists()
    .addColumn("token_hash", "text", (c) => c.notNull().primaryKey())
    .addColumn("grant_id", "text", (c) => c.notNull())
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("created_at_ms", "bigint", (c) => c.notNull())
    .addColumn("expires_at_ms", "bigint", (c) => c.notNull())
    .addColumn("rotated_at_ms", "bigint")
    .execute();
  await sql
    .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON delegation.refresh_tokens TO PUBLIC`)
    .execute(db);
  // Revoking a grant ends every refresh token under it.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_delegation_refresh_tokens_grant
       ON delegation.refresh_tokens (grant_id)`,
  );

  // A user's enrollment in one app's scheduled job: the job channel's
  // grant, and the job's schedule and last run. Its own table rather than a
  // `job` channel on `delegation.grants`, because DSQL cannot replace that
  // table's CHECK constraint on `channel` in place, and because the
  // schedule's columns mean nothing on an outside client's row. The id
  // derives from the user, the app and the job, so turning a job back on
  // reuses its row. The dispatcher claims a run by setting the lease
  // columns with a conditional UPDATE. See `job-store.ts` in the
  // cloud-data-server.
  await db.schema
    .createTable("delegation.jobs")
    .ifNotExists()
    .addColumn("id", "text", (c) => c.notNull().primaryKey())
    .addColumn("user_id", "text", (c) => c.notNull())
    .addColumn("app_id", "text", (c) => c.notNull())
    .addColumn("job", "text", (c) => c.notNull())
    .addColumn("mode", "text", (c) => c.notNull().check(sql`mode IN ('read', 'readwrite')`))
    .addColumn("time_zone", "text", (c) => c.notNull())
    // `HH:MM` in `time_zone`. Null: the job runs only when the user asks.
    .addColumn("time_of_day", "text")
    .addColumn("cognito_refresh_ciphertext", "text", (c) => c.notNull())
    .addColumn("created_at_ms", "bigint", (c) => c.notNull())
    .addColumn("updated_at_ms", "bigint", (c) => c.notNull())
    .addColumn("revoked_at_ms", "bigint")
    .addColumn("next_due_at_ms", "bigint")
    .addColumn("lease_id", "text")
    .addColumn("lease_until_ms", "bigint")
    .addColumn("last_started_at_ms", "bigint")
    .addColumn("last_finished_at_ms", "bigint")
    .addColumn("last_status", "text")
    .addColumn("last_message", "text")
    .addColumn("attention", "text")
    .addColumn("failures", "integer", (c) => c.notNull().defaultTo(0))
    .execute();
  await sql.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON delegation.jobs TO PUBLIC`).execute(db);
  // The dispatcher's due query, and the app's and the connections page's lists.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_delegation_jobs_due
       ON delegation.jobs (next_due_at_ms)`,
  );
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_delegation_jobs_user
       ON delegation.jobs (user_id, app_id)`,
  );

  // platform — the platform's own records about sign-ins, outside the user
  // cut.
  //
  // A sign-in handoff (STA-95): a session on its way from the main host's
  // `/auth/callback` to an app's own address, kept 60 seconds under a
  // single-use code. The broker reads and writes rows as Starkeep Drive.
  // DSQL has no row-level security, so every role may touch the table, as
  // with the delegation tables. A row holds nothing a reader can use: the id
  // is the SHA-256 of a code only the browser holds, and the session is
  // sealed under a key only the broker derives. See `sign-in-handoffs.ts`
  // in the cloud-data-server.
  await db.schema.createSchema("platform").ifNotExists().execute();
  await sql.raw(`GRANT USAGE ON SCHEMA platform TO PUBLIC`).execute(db);
  await db.schema
    .createTable("platform.sign_in_handoffs")
    .ifNotExists()
    .addColumn("id", "text", (c) => c.notNull().primaryKey())
    .addColumn("payload_ciphertext", "text", (c) => c.notNull())
    .addColumn("created_at_ms", "bigint", (c) => c.notNull())
    .addColumn("expires_at_ms", "bigint", (c) => c.notNull())
    .execute();
  await sql
    .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON platform.sign_in_handoffs TO PUBLIC`)
    .execute(db);

  // A browser key (STA-95): the public half of the key an offline-ready
  // app's browser copy signs its exchanges with, bound to one member and
  // one app. The broker finds a key by the id a request names before the
  // row names a user, as with a delegation, so the table sits outside the
  // owner-scope compiler and the broker compares `user_id` and `app_id`
  // with the request. The broker reads and writes rows as Starkeep Drive;
  // the installer deletes an app's rows on uninstall, and admin-web and the
  // CLI delete a member's rows on "Disable" and "Sign out all devices".
  // DSQL has no row-level security, so every
  // role may touch the table, as with the delegation tables. The rows hold
  // public keys only. See `browser-keys.ts` in the cloud-data-server.
  await db.schema
    .createTable("platform.browser_keys")
    .ifNotExists()
    .addColumn("key_id", "text", (c) => c.notNull().primaryKey())
    .addColumn("user_id", "text", (c) => c.notNull())
    .addColumn("app_id", "text", (c) => c.notNull())
    // SubjectPublicKeyInfo, DER, base64.
    .addColumn("public_key", "text", (c) => c.notNull())
    .addColumn("created_at_ms", "bigint", (c) => c.notNull())
    .addColumn("last_used_at_ms", "bigint", (c) => c.notNull())
    .execute();
  await sql
    .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON platform.browser_keys TO PUBLIC`)
    .execute(db);
  // A member's keys, for the deletes on "Disable" and the registration's
  // sweep of expired keys.
  await ensureIndex(
    db,
    `CREATE INDEX ASYNC IF NOT EXISTS idx_platform_browser_keys_user
       ON platform.browser_keys (user_id, app_id)`,
  );
}

/**
 * The installer's IAM-to-Postgres mapping, rebound on every run, outside the
 * ledger: a recreated IAM role keeps its ARN but needs the rebind.
 */
async function ensureInstallerMapping(
  db: Kysely<Record<string, never>>,
  opts: SchemaInitOptions,
  installer: string,
): Promise<void> {
  // DSQL-side IAM-to-PG mapping for the cloud install registry. The
  // orchestrator opens its registry connection as the admin-app IAM role
  // (federated entry point — the same identity the human admin used to
  // start the install) and authenticates to PG as `<stackPrefix>_installer`.
  // This is the only IAM-to-PG mapping the schema initializer sets up; the
  // per-app mappings are added by run_dsql_ddl during install.
  //
  // An existing row is rebound rather than trusted, for the reason given at
  // the matching site in dsql-ddl.ts: a recreated role keeps its ARN but
  // gets a new principal id that DSQL refuses. teardown-bootstrap.sh deletes
  // `<prefix>-app-admin-role` and skips a deletion-protected cluster. A
  // skipped grant here would leave the orchestrator unable to open the
  // registry connection, and so unable to run the install that repairs it.
  //
  // The probe stays because AWS IAM GRANT is not idempotent in DSQL: a
  // present row needs the revoke first, and the revoke errors on an absent
  // one. This session is `admin`, not the installer role, so the rebind
  // cannot cut its own connection. A registry connection open elsewhere
  // during the gap sees 28000 or an OCC conflict, which registry.ts's
  // retry reopens or replays.
  const adminAppRoleArn = `arn:aws:iam::${opts.accountId}:role/${opts.stackPrefix}-app-admin-role`;
  const existingMapping = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM sys.iam_pg_role_mappings
      WHERE pg_role_name = ${installer} AND arn = ${adminAppRoleArn}
    ) AS exists
  `.execute(db);
  if (existingMapping.rows[0]?.exists) {
    await sql.raw(`AWS IAM REVOKE "${installer}" FROM '${adminAppRoleArn}'`).execute(db);
  }
  await sql.raw(`AWS IAM GRANT "${installer}" TO '${adminAppRoleArn}'`).execute(db);
}
