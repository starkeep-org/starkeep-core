/**
 * DSQL / PostgreSQL DDL for the cloud schema and per-app install/uninstall.
 *
 * All SQL is composed with Kysely (schema-builder API or sql`...` template
 * literals for statements Kysely doesn't model). The records-table query
 * builder in packages/storage-aurora-dsql also uses Kysely (compile-only,
 * DummyDriver) so the two sites share a single SQL builder.
 *
 * IAM→PG mapping: ${StackPrefix}-app-<appId>-role → ${stackPrefix}_app_<appId>
 * (lowercased, hyphens → underscores).
 *
 * DDL is run by the dedicated install-DDL role, temporarily granted
 * dsql:DbConnectAdmin by Manager around each install/uninstall. The session
 * connects as the DSQL admin PG role.
 */

import { Kysely, PostgresDialect, sql } from "kysely";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import type { FileAccess, LabelKey, SyncableTable } from "@starkeep/admin-manifest";
import {
  APP_GRANTABLE_CATEGORIES,
  typeCategory,
  type Category,
  pgColumnType,
  hasMetadataTable,
  OWNER_COLUMN,
  CLOUD_TABLES,
  COMMON_DATA_SCHEMA,
  pgMetadataTableName,
} from "@starkeep/protocol-primitives";
import {
  FILE_RECORDS_TABLE,
  FILE_RECORDS_COLUMNS,
  FILE_RECORDS_TABLE_INFO,
  BYTE_COVERAGE_TABLE,
  appSyncableTableInfo,
  parseAppSyncableTables,
  syncableIndexName,
} from "@starkeep/common-data-api";
import type { AppSyncableTableInfo } from "@starkeep/common-data-api";
import { createDsqlPool, DSQL_CONNECT_TIMEOUT_MS } from "./dsql-pool";
import { retryOnAccessDenied, retryOnTransientDbError } from "./retry-on-access-denied";
import {
  NODE_WATERMARKS_TABLE,
  RECORD_WATERMARKS_TABLE,
  backfillNodeWatermarks,
  createNodeWatermarkTable,
} from "./node-watermark-ddl";
import { USER_DATA_OWNER_APP_ID } from "./temp-policies";

/**
 * Flattens a manifest's fileAccess (+ fileAccessAll) into the per-type grants
 * written to `platform.access_grants` (one row per declared Starkeep type id),
 * and the distinct categories those grants imply (used for metadata-table
 * GRANTs). Drive's `fileAccessAll` cannot enumerate `other/*` types, so it
 * writes no per-type grant rows — its read/write authority is granted in the
 * runtime path by app-id — but it does imply every grantable category.
 */
export interface TypeGrant {
  type: string;
  access: "read" | "readwrite";
  metadataWrite: boolean;
}

export function flattenFileAccess(fileAccess: FileAccess[]): TypeGrant[] {
  const out: TypeGrant[] = [];
  for (const entry of fileAccess) {
    for (const type of entry.types) {
      out.push({ type, access: entry.access, metadataWrite: entry.metadataWrite });
    }
  }
  return out;
}

interface CategoryGrant {
  category: Category;
  /** True if any type in this category is writable. */
  write: boolean;
  /** True if any type in this category grants metadata write. */
  metadataWrite: boolean;
}

function categoriesFromGrants(grants: TypeGrant[], fileAccessAll: boolean): CategoryGrant[] {
  if (fileAccessAll) {
    // Drive: every grantable category, full access. `other` has no metadata
    // table so it is not in APP_GRANTABLE_CATEGORIES and needs no GRANT.
    return APP_GRANTABLE_CATEGORIES.map((category) => ({
      category,
      write: true,
      metadataWrite: true,
    }));
  }
  const byCategory = new Map<Category, CategoryGrant>();
  for (const g of grants) {
    const category = typeCategory(g.type);
    if (!hasMetadataTable(category)) continue; // no metadata table
    const existing = byCategory.get(category) ?? { category, write: false, metadataWrite: false };
    existing.write ||= g.access === "readwrite";
    existing.metadataWrite ||= g.metadataWrite || g.access === "readwrite";
    byCategory.set(category, existing);
  }
  return [...byCategory.values()];
}

export interface DsqlDdlOptions {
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

// Row types are validated by the live DSQL schema at runtime; the dynamic
// record shape keeps the query builder usable across common_data.* and app schemas.
type DdlDb = Record<string, Record<string, unknown>>;

async function makeDb(opts: DsqlDdlOptions): Promise<Kysely<DdlDb>> {
  // dsql:DbConnectAdmin is exercised at connect time when DSQL validates the
  // signed token against the caller's IAM policy. Manager has just attached
  // the temp-install-ddl-<appId> policy moments before this runs, and IAM
  // propagation to the DSQL data-plane authorizer is observed in the tens
  // of seconds — sometimes longer. Probing here with retry absorbs the
  // window cleanly; without it the very first DDL statement fails with an
  // opaque pg-shaped AccessDenied (see retry-on-access-denied.ts for the
  // pg-error detection we rely on).
  //
  // Each retry signs a fresh token so we don't wedge on an early-minted
  // token that DSQL might cache differently than later ones.
  return retryOnAccessDenied(
    `dsql:DbConnectAdmin ${opts.hostname}`,
    async () => {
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
      try {
        // Force an actual connection + round-trip. pg.Pool is lazy; without
        // this the propagation check would only fire on the first real query.
        // The probe waits for its answer no longer than a connect may take,
        // not the pool's six-minute statement limit: a server that stops
        // answering after the handshake then costs one connect's wait per
        // attempt of this retry (STA-308). pg reads `query_timeout` from a
        // query config, though its type declarations omit the field.
        const probe = { text: "SELECT 1", query_timeout: DSQL_CONNECT_TIMEOUT_MS };
        await pgPool.query(probe);
      } catch (err) {
        // Don't leak the pool on the retry path. The retry helper will
        // re-enter this function and build a fresh pool on the next attempt.
        await pgPool.end().catch(() => {});
        throw err;
      }
      return new Kysely({ dialect: new PostgresDialect({ pool: pgPool }) });
    },
    { maxAttempts: 30, maxDelayMs: 10_000 },
  );
}

/**
 * Per-app install DDL. Run under the app's STS-assumed session.
 * Creates the app's PG role, private schema, and common-data grants.
 */
export async function runAppInstallDdl(
  opts: DsqlDdlOptions,
  appId: string,
  fileAccess: FileAccess[],
  fileAccessAll: boolean,
  appSyncableTables: SyncableTable[] = [],
  appSyncableFilesEnabled: boolean = false,
  labelKeys: LabelKey[] = [],
  publicSharing: boolean = false,
): Promise<void> {
  const pgRole = appIdToPgRole(opts.stackPrefix, appId);
  // Every statement below is idempotent (IF [NOT] EXISTS, probe-then-act,
  // ON CONFLICT), so a transient DSQL drop mid-DDL can safely replay the whole
  // body on a fresh connection rather than failing the install.
  await retryOnTransientDbError(`install DDL ${appId}`, async () => {
    const db = await makeDb(opts);
    try {
      // Per-app PG role. DSQL doesn't support anonymous PL/pgSQL DO blocks
      // (SQLSTATE 0A000 "unsupported statement: Do"), so idempotency is done
      // in two statements: probe pg_roles, then CREATE ROLE only if absent.
      // Concurrent installs of the same appId can't happen — the orchestrator
      // is serialized per app — so there's no race to defend against here.
      const existingRole = await sql<{ exists: boolean }>`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${pgRole}) AS exists
    `.execute(db);
      if (!existingRole.rows[0]?.exists) {
        await sql.raw(`CREATE ROLE "${pgRole}" LOGIN`).execute(db);
      }

      // DSQL's `admin` isn't a true Postgres superuser — `CREATE SCHEMA …
      // AUTHORIZATION <role>` requires the creating session to be able to
      // SET ROLE to the target. Grant admin membership in the app role so
      // ownership transfer is permitted. This goes the *opposite* direction
      // of the load-bearing constraint in docs/data-roles-and-permissions.md ("the app
      // itself never holds DB admin"): admin gains membership in the app
      // role, not the other way around. Only install-ddl-role can reach
      // admin, so this membership is only exercised during install/uninstall.
      // Idempotent: re-granting an existing membership is a no-op in PG.
      await sql.raw(`GRANT "${pgRole}" TO admin`).execute(db);

      // DSQL-side IAM-to-PG mapping. CREATE ROLE LOGIN is not sufficient on its
      // own: DSQL has its own authorization layer that decides which IAM ARN may
      // log in as which PG role, separate from PG-level membership. Without this
      // grant the app's runtime sts:DbConnect attempts fail with an opaque
      // FATAL 28000 ("unable to accept connection, access denied", no hint).
      //
      // An existing row is rebound rather than trusted. A row proves only that
      // some principal once held this ARN. Deleting the app's IAM role leaves
      // the row behind (teardown-cloud-apps.sh does this, and so does an
      // uninstall that keeps the app's schema). Recreating the role keeps the
      // ARN but issues a new principal id, which DSQL refuses with 28000. The
      // catalog exposes pg_role_name, arn and grantor_pg_role_name but no
      // principal id, so the install asserts the binding instead of
      // inspecting it.
      //
      // The probe stays because AWS IAM GRANT is not idempotent in DSQL: a
      // present row needs the revoke first, and the revoke errors on an absent
      // one. DSQL rejects the pair inside one transaction (0A000). In the gap
      // between them a live session sees one retryable 40001/OC001 and new
      // connections see FATAL 28000. A rebind of a real app mapping took effect
      // in 0.8s when measured on 2026-09-19.
      const appRoleArn = `arn:aws:iam::${opts.accountId}:role/${opts.stackPrefix}-app-${appId}-role`;
      const existingMapping = await sql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM sys.iam_pg_role_mappings
        WHERE pg_role_name = ${pgRole} AND arn = ${appRoleArn}
      ) AS exists
    `.execute(db);
      if (existingMapping.rows[0]?.exists) {
        await sql.raw(`AWS IAM REVOKE "${pgRole}" FROM '${appRoleArn}'`).execute(db);
      }
      await sql.raw(`AWS IAM GRANT "${pgRole}" TO '${appRoleArn}'`).execute(db);

      // App-private schema
      await sql`
      CREATE SCHEMA IF NOT EXISTS ${sql.raw(`app_${appId.replace(/-/g, "_")}`)}
      AUTHORIZATION ${sql.raw(pgRole)}
    `.execute(db);
      await sql`
      GRANT ALL PRIVILEGES ON SCHEMA ${sql.raw(`app_${appId.replace(/-/g, "_")}`)}
      TO ${sql.raw(pgRole)}
    `.execute(db);
      await sql`
      ALTER DEFAULT PRIVILEGES IN SCHEMA ${sql.raw(`app_${appId.replace(/-/g, "_")}`)}
      GRANT ALL ON TABLES TO ${sql.raw(pgRole)}
    `.execute(db);

      // common_data.records access. Its node watermark table's grants mirror it
      // exactly: only a role that may land a record may raise its entry, and
      // every role that reads records reads their coverage. See
      // node-watermark-ddl.ts.
      await sql`GRANT USAGE ON SCHEMA ${sql.raw(COMMON_DATA_SCHEMA)} TO ${sql.raw(pgRole)}`.execute(
        db,
      );
      await sql`GRANT SELECT ON ${sql.raw(CLOUD_TABLES.records)} TO ${sql.raw(pgRole)}`.execute(db);
      await sql`GRANT SELECT ON ${sql.raw(RECORD_WATERMARKS_TABLE)} TO ${sql.raw(pgRole)}`.execute(
        db,
      );

      const grants = flattenFileAccess(fileAccess);
      const hasWriteAccess = fileAccessAll || grants.some((g) => g.access === "readwrite");
      if (hasWriteAccess) {
        await sql`GRANT INSERT, UPDATE, DELETE ON ${sql.raw(CLOUD_TABLES.records)} TO ${sql.raw(pgRole)}`.execute(
          db,
        );
        await sql`GRANT INSERT, UPDATE, DELETE ON ${sql.raw(RECORD_WATERMARKS_TABLE)} TO ${sql.raw(pgRole)}`.execute(
          db,
        );
      }

      // Per-category metadata table grants. access_grants stays extension-keyed
      // (below); the metadata tables and the IAM ceiling are category-granular
      // (D3). `other` has no metadata table.
      const categoryGrants = categoriesFromGrants(grants, fileAccessAll);
      for (const cg of categoryGrants) {
        const metaTable = pgMetadataTableName(cg.category);
        await sql`GRANT SELECT ON ${sql.raw(metaTable)} TO ${sql.raw(pgRole)}`.execute(db);
        if (cg.write || cg.metadataWrite) {
          await sql`GRANT INSERT, UPDATE ON ${sql.raw(metaTable)} TO ${sql.raw(pgRole)}`.execute(
            db,
          );
        }
      }

      // access_grants rows — one per declared Starkeep type (the exact app-layer
      // check). Drive (fileAccessAll) writes none: it cannot enumerate `other/*`
      // types, and its read/write authority is granted by app-id in the runtime
      // access path (see access-enforcer.ts).
      for (const g of grants) {
        await db
          .insertInto(CLOUD_TABLES.accessGrants)
          .values({
            app_id: appId,
            type_id: g.type,
            access: g.access,
            metadata_write: g.metadataWrite,
          })
          .onConflict((oc) =>
            oc.columns(["app_id", "type_id"]).doUpdateSet((eb) => ({
              access: eb.ref("excluded.access"),
              metadata_write: eb.ref("excluded.metadata_write"),
            })),
          )
          .execute();
      }

      // app_label_keys rows — the app's declared label schema. The label write
      // path rejects any key absent from this table, which is what makes the
      // per-app key-cardinality cap enforceable. The table is world-readable
      // (GRANT SELECT ... TO PUBLIC in dsql-schema-init.ts) because
      // discoverability is the reason keys are declared here at all.
      for (const entry of labelKeys) {
        await db
          .insertInto(CLOUD_TABLES.appLabelKeys)
          .values({ app_id: appId, key: entry.key, description: entry.description })
          .onConflict((oc) =>
            oc.columns(["app_id", "key"]).doUpdateSet((eb) => ({
              description: eb.ref("excluded.description"),
            })),
          )
          .execute();
      }
      // An upgrade that drops a key must revoke it, not merely stop re-adding
      // it. The label *rows* survive — see the uninstall path for why an
      // undeclared key with live rows is the intended steady state.
      {
        let stale = db.deleteFrom(CLOUD_TABLES.appLabelKeys).where("app_id", "=", appId);
        if (labelKeys.length > 0) {
          stale = stale.where(
            "key",
            "not in",
            labelKeys.map((e) => e.key),
          );
        }
        await stale.execute();
      }

      // The approved public-sharing capability. Written on every install, so
      // an upgrade that drops `publicSharing` revokes it. Revoking leaves the
      // app's existing public shares in place but unreadable: the broker
      // checks this row on every items page and every owner route.
      //
      // Starkeep Drive is the exception. Its manifest cannot declare the
      // capability (it has no cloud target), and the operator turns it on and
      // off with the "Enable sharing" checkbox on admin-web's Drive card
      // instead, so a Drive install leaves the row as the checkbox set it.
      if (appId === USER_DATA_OWNER_APP_ID) {
        // The admin-web switch owns this row.
      } else if (publicSharing) {
        await db
          .insertInto("public_sharing.app_capabilities")
          .values({ app_id: appId })
          .onConflict((oc) => oc.column("app_id").doNothing())
          .execute();
      } else {
        await db
          .deleteFrom("public_sharing.app_capabilities")
          .where("app_id", "=", appId)
          .execute();
      }

      // App-specific syncable tables under the app's private schema.
      // Each table gets reserved `updated_at` (HLC-serialized), `node_id`
      // (denormalized from updated_at by the applier) and `deleted_at`
      // columns for inline-HLC change tracking, plus an index on `updated_at`
      // for efficient pull scans and one on (node_id, updated_at) for the
      // responder's per-node coverage watermark.
      //
      // Every table also leads with the owner column, `user_id`, first in its
      // primary key and in every index: each user's rows are a library of
      // their own, and an app may use fixed row ids, so two users' rows with
      // one id are two rows. The broker's user-scoped compiler fills and
      // filters the column; see storage-aurora-dsql's `owner-scope.ts`.
      const schemaName = `app_${appId.replace(/-/g, "_")}`;
      for (const table of appSyncableTables) {
        let tb = db.schema
          .createTable(`${schemaName}.${table.name}`)
          .ifNotExists()
          .addColumn(OWNER_COLUMN, "text", (col) => col.notNull());
        for (const c of table.columns) {
          const pgType = pgColumnType(c.type);
          tb = tb.addColumn(c.name, sql.raw(pgType), (col) =>
            c.notNull || c.primaryKey ? col.notNull() : col,
          );
        }
        tb = tb
          .addColumn("updated_at", "text", (col) => col.notNull())
          .addColumn("node_id", "text", (col) => col.notNull())
          .addColumn("deleted_at", "text");
        const pks = table.columns.filter((c) => c.primaryKey).map((c) => c.name);
        if (pks.length > 0) {
          tb = tb.addPrimaryKeyConstraint(`pk_${schemaName}_${table.name}`, [
            OWNER_COLUMN,
            ...pks,
          ] as never[]);
        }
        await tb.execute();
        await sql
          .raw(
            `CREATE INDEX ASYNC IF NOT EXISTS "idx_${schemaName}_${table.name}_updated_at" ON ${schemaName}."${table.name}"("${OWNER_COLUMN}", "updated_at")`,
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX ASYNC IF NOT EXISTS "idx_${schemaName}_${table.name}_node_watermark" ON ${schemaName}."${table.name}"("${OWNER_COLUMN}", "node_id", "updated_at")`,
          )
          .execute(db);
        // App-declared indexes. The query grammar makes an expensive question
        // cheap to ask; these are what make it cheap to answer, and without a
        // matching one a new filter or a grouped count is a full scan.
        //
        // `ASYNC` because DSQL builds an index in the background and the
        // statement returns before it is usable; `IF NOT EXISTS` because
        // install is re-runnable and this is the same shape the two indexes
        // above already use. No `USING` — DSQL refuses the access method
        // (`0A000 USING not supported for CREATE INDEX`).
        for (const index of table.indexes) {
          await sql
            .raw(
              `CREATE INDEX ASYNC IF NOT EXISTS "${syncableIndexName(`${schemaName}_${table.name}`, index.columns)}" ` +
                `ON ${schemaName}."${table.name}"(${[OWNER_COLUMN, ...index.columns].map((c) => `"${c}"`).join(", ")})`,
            )
            .execute(db);
        }
        // Grant app role full DML on its own syncable tables.
        await sql
          .raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schemaName}."${table.name}" TO ${pgRole}`)
          .execute(db);
      }

      // Framework-owned reserved table for app-syncable file bookkeeping.
      // Created in the app's private schema when files are enabled. Same
      // updated_at/deleted_at HLC + GRANT pattern as the manifest-declared
      // syncable tables.
      if (appSyncableFilesEnabled) {
        let tb = db.schema
          .createTable(`${schemaName}.${FILE_RECORDS_TABLE}`)
          .ifNotExists()
          .addColumn(OWNER_COLUMN, "text", (col) => col.notNull());
        for (const c of FILE_RECORDS_COLUMNS) {
          // Through the one mapping, like every other table on both planes.
          // This was a hand-written `c.type === "integer" ? "bigint" : "text"`,
          // which is how the reserved table ended up with a physical type its
          // own declaration did not name — and how it ended up disagreeing with
          // the SQLite installer's ternary about the same column.
          tb = tb.addColumn(c.name, sql.raw(pgColumnType(c.type)), (col) =>
            c.notNull || c.primaryKey ? col.notNull() : col,
          );
        }
        tb = tb
          .addColumn("updated_at", "text", (col) => col.notNull())
          .addColumn("node_id", "text", (col) => col.notNull())
          .addColumn("deleted_at", "text");
        const reservedPks = FILE_RECORDS_COLUMNS.filter((c) => c.primaryKey).map((c) => c.name);
        if (reservedPks.length > 0) {
          tb = tb.addPrimaryKeyConstraint(`pk_${schemaName}_${FILE_RECORDS_TABLE}`, [
            OWNER_COLUMN,
            ...reservedPks,
          ] as never[]);
        }
        await tb.execute();
        await sql
          .raw(
            `CREATE INDEX ASYNC IF NOT EXISTS "idx_${schemaName}_${FILE_RECORDS_TABLE}_updated_at" ON ${schemaName}."${FILE_RECORDS_TABLE}"("${OWNER_COLUMN}", "updated_at")`,
          )
          .execute(db);
        await sql
          .raw(
            `CREATE INDEX ASYNC IF NOT EXISTS "idx_${schemaName}_${FILE_RECORDS_TABLE}_node_watermark" ON ${schemaName}."${FILE_RECORDS_TABLE}"("${OWNER_COLUMN}", "node_id", "updated_at")`,
          )
          .execute(db);
        await sql
          .raw(
            `GRANT SELECT, INSERT, UPDATE, DELETE ON ${schemaName}."${FILE_RECORDS_TABLE}" TO ${pgRole}`,
          )
          .execute(db);
      }

      // Framework-owned table for the cloud's own bytes watermark on this
      // app's sync channel: per author, how far every file the cloud wants is
      // in S3. The sync responder reports it so a phone knows which uploads it
      // still owes, and stores it so each exchange checks only newer files.
      //
      // In the app's own schema, under the app's own role, for every app —
      // the Drive channel is installed as an app and carries the common-data files,
      // and a files-enabled app's channel carries its private ones. Keeping it
      // here rather than in `common_data` is what stops one app's role from moving
      // another channel's value. Never registered as a syncable table: it is
      // one node's statement about its own storage, not data that travels.
      // Per user, like every other table here: each library's files are
      // covered apart.
      await db.schema
        .createTable(`${schemaName}.${BYTE_COVERAGE_TABLE}`)
        .ifNotExists()
        .addColumn(OWNER_COLUMN, "text", (col) => col.notNull())
        .addColumn("node_id", "text", (col) => col.notNull())
        .addColumn("hlc", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint(`pk_${schemaName}_${BYTE_COVERAGE_TABLE}`, [
          OWNER_COLUMN,
          "node_id",
        ] as never[])
        .execute();
      await sql
        .raw(`GRANT SELECT, INSERT, UPDATE ON ${schemaName}."${BYTE_COVERAGE_TABLE}" TO ${pgRole}`)
        .execute(db);
      // Drive's watermark alone is readable by every app's role. The cloud
      // data server reads it on an app's request to tell whether a common-data
      // file has reached S3 before it signs a URL for it. It holds one HLC per
      // device per user and no record content; writes stay with Drive's role,
      // because a forged watermark would make phones skip uploads. USAGE
      // exposes the names of Drive's other tables, not their rows.
      if (appId === USER_DATA_OWNER_APP_ID) {
        await sql.raw(`GRANT USAGE ON SCHEMA ${schemaName} TO PUBLIC`).execute(db);
        await sql
          .raw(`GRANT SELECT ON ${schemaName}."${BYTE_COVERAGE_TABLE}" TO PUBLIC`)
          .execute(db);
      }

      // Framework-owned table for the cloud's node watermarks on this app's
      // channel: per user, synced table and author, the highest updated_at
      // that has landed. The broker raises an entry in every write's
      // transaction and reads coverage from here instead of grouping every
      // row. In the app's own schema, under the app's own role, so uninstall's
      // DROP SCHEMA takes the entries with the rows. Never registered as a
      // syncable table: it is one node's statement about its own rows.
      await createNodeWatermarkTable(
        db,
        `${schemaName}.${NODE_WATERMARKS_TABLE}`,
        "table_name",
        `pk_${schemaName}_${NODE_WATERMARKS_TABLE}`,
      );
      await sql
        .raw(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON ${schemaName}."${NODE_WATERMARKS_TABLE}" TO ${pgRole}`,
        )
        .execute(db);
      const syncedTables = [
        ...appSyncableTables.map((t) => t.name),
        ...(appSyncableFilesEnabled ? [FILE_RECORDS_TABLE] : []),
      ];
      for (const table of syncedTables) {
        await backfillNodeWatermarks(
          db,
          `${schemaName}.${NODE_WATERMARKS_TABLE}`,
          `${schemaName}.${table}`,
          { tableName: table },
        );
      }

      // Upsert namespace registry row so the pull path knows which tables exist.
      if (appSyncableTables.length > 0 || appSyncableFilesEnabled) {
        // Column types travel with the registry row because the query parser
        // validates a filter value against its column before either engine
        // sees it, and the parser has nowhere else to read them from — it runs
        // in the data servers, which never see a manifest.
        const tablesInfo: AppSyncableTableInfo[] = appSyncableTables.map((t) =>
          appSyncableTableInfo(t.name, t.columns),
        );
        if (appSyncableFilesEnabled) {
          tablesInfo.push(FILE_RECORDS_TABLE_INFO);
        }
        const tablesJson = JSON.stringify(tablesInfo);
        await db
          .insertInto(CLOUD_TABLES.appSyncableNamespaces)
          .values({
            app_id: appId,
            tables_json: tablesJson,
            files_enabled: appSyncableFilesEnabled,
          })
          .onConflict((oc) =>
            oc.column("app_id").doUpdateSet((eb) => ({
              tables_json: eb.ref("excluded.tables_json"),
              files_enabled: eb.ref("excluded.files_enabled"),
            })),
          )
          .execute();
      }

      // Data an earlier uninstall kept is this install's data now: the
      // statements above adopted its schema and tables with IF NOT EXISTS, and
      // the namespace row names them. A kept table the new manifest no longer
      // declares stays in the schema unlisted, as a table an upgrade drops does.
      //
      // A cluster that predates the table holds no kept data,
      // so the install has no record to delete there. Probing keeps installs
      // working until the cloud data server is redeployed; only the uninstall
      // needs the table, and it refuses without it.
      const [schema, table] = CLOUD_TABLES.retainedAppData.split(".");
      const keptDataTable = await db
        .selectFrom("information_schema.tables")
        .select("table_name")
        .where("table_schema", "=", schema!)
        .where("table_name", "=", table!)
        .executeTakeFirst();
      if (keptDataTable) {
        await db.deleteFrom(CLOUD_TABLES.retainedAppData).where("app_id", "=", appId).execute();
      }
    } finally {
      await db.destroy().catch(() => {});
    }
  });
}

/**
 * Per-app uninstall DDL. Uninstall removes the app and keeps its data.
 *
 * It revokes the role's grants on `common_data.*`, deletes the app's access grants,
 * label-key declarations, public shares and delegations, and revokes the DSQL
 * IAM mapping. It keeps the `app_<appId>` schema, every row in it and the PG
 * role, which owns the schema: `DROP ROLE` fails while the role owns objects.
 * It records the kept data in `platform.retained_app_data` before it deletes the
 * namespace row, so the table list outlives the manifest.
 *
 * The mapping goes because the uninstall deletes the app's IAM role. A mapping
 * naming a deleted role names an ARN that anyone holding iam:CreateRole can
 * claim, and `<prefix>-app-<appId>-role` is predictable, so whoever created it
 * would inherit this PG role and its schema. The install rebinds the mapping.
 *
 * Deleting the kept data is {@link runAppDataDeleteDdl}, which only
 * `cli:delete-app-data` calls.
 */
export async function runAppUninstallDdl(
  opts: DsqlDdlOptions,
  appId: string,
  appName: string,
  fileAccess: FileAccess[],
  fileAccessAll: boolean,
): Promise<void> {
  const pgRole = appIdToPgRole(opts.stackPrefix, appId);
  // Idempotent throughout (REVOKE, DELETE, upsert, probe-then-act), so a
  // transient DSQL drop mid-DDL replays cleanly on a fresh connection. This is
  // the path that flaked in the Tier-3 e2e with a raw `read ETIMEDOUT`.
  await retryOnTransientDbError(`uninstall DDL ${appId}`, async () => {
    const db = await makeDb(opts);
    try {
      await sql`REVOKE ALL ON ${sql.raw(CLOUD_TABLES.records)} FROM ${sql.raw(pgRole)}`.execute(db);
      await sql`REVOKE ALL ON ${sql.raw(RECORD_WATERMARKS_TABLE)} FROM ${sql.raw(pgRole)}`.execute(
        db,
      );

      const categoryGrants = categoriesFromGrants(flattenFileAccess(fileAccess), fileAccessAll);
      for (const cg of categoryGrants) {
        const metaTable = pgMetadataTableName(cg.category);
        await sql`REVOKE ALL ON ${sql.raw(metaTable)} FROM ${sql.raw(pgRole)}`.execute(db);
      }

      // Schema-level USAGE on `common_data` is granted on install. The install
      // grants it again, so revoking it here costs a reinstall nothing.
      await sql`REVOKE USAGE ON SCHEMA ${sql.raw(COMMON_DATA_SCHEMA)} FROM ${sql.raw(pgRole)}`.execute(
        db,
      );

      await db.deleteFrom(CLOUD_TABLES.accessGrants).where("app_id", "=", appId).execute();
      // Declarations only. The app's rows in common_data.record_labels are common
      // data and outlive the uninstall, so reinstalling re-exposes them and a
      // reader doesn't lose annotations because the producer was temporarily
      // removed. That leaves live label rows on an undeclared key, which is the
      // intended steady state: reads still return them, new writes are
      // rejected, and retraction stays legal (it is scoped by a primary key
      // containing app_id, so refusing it would strand rows the app can no
      // longer clean up). Permanently purging a removed app's claims is an
      // explicit admin action, not a side effect of uninstall.
      await db.deleteFrom(CLOUD_TABLES.appLabelKeys).where("app_id", "=", appId).execute();

      // The record goes in before the namespace row comes out. A replay after
      // a drop between the two finds no namespace row and the record already
      // written, so no ordering of failures loses the table list.
      const namespace = await db
        .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
        .select(["tables_json", "files_enabled"])
        .where("app_id", "=", appId)
        .executeTakeFirst();
      if (namespace) {
        await db
          .insertInto(CLOUD_TABLES.retainedAppData)
          .values({
            app_id: appId,
            name: appName,
            tables_json: namespace.tables_json,
            files_enabled: namespace.files_enabled,
          })
          .onConflict((oc) =>
            oc.column("app_id").doUpdateSet((eb) => ({
              name: eb.ref("excluded.name"),
              tables_json: eb.ref("excluded.tables_json"),
              files_enabled: eb.ref("excluded.files_enabled"),
              retained_at: sql`now()`,
            })),
          )
          .execute();
      }
      await db.deleteFrom(CLOUD_TABLES.appSyncableNamespaces).where("app_id", "=", appId).execute();

      // Unlike labels, an app's public shares do not outlive it. A public link
      // reads through the creating app's role and grants, so with the app gone
      // nothing could serve the link, and a reinstall must not bring back a
      // link the person may have forgotten.
      await db.deleteFrom("public_sharing.public_shares").where("app_id", "=", appId).execute();
      await db.deleteFrom("public_sharing.app_capabilities").where("app_id", "=", appId).execute();
      // An app's delegations end with it, as its public shares do. A
      // reinstall must not bring back an outside client's access. The rows'
      // stored Cognito refresh tokens stay valid at Cognito until they expire,
      // but no data branch accepts a connectors-client token, so they reach
      // nothing.
      await db.deleteFrom("delegation.grants").where("app_id", "=", appId).execute();
      await db.deleteFrom("delegation.refresh_tokens").where("app_id", "=", appId).execute();
      await db.deleteFrom("delegation.authorizations").where("app_id", "=", appId).execute();
      // Its users' job enrollments end too. A reinstall must not run a job
      // nobody turned on for that install.
      await db.deleteFrom("delegation.jobs").where("app_id", "=", appId).execute();
      // Its browser keys end too. A reinstall must not let a browser copy
      // from the old install sync again without a new registration.
      await db.deleteFrom("platform.browser_keys").where("app_id", "=", appId).execute();

      await revokeMapping(db, opts, appId);
    } finally {
      await db.destroy().catch(() => {});
    }
  });
}

/**
 * Delete the data a cloud uninstall kept: drop the `app_<appId>` schema and
 * every row in it, then the PG role, then the kept-data record. Only
 * `cli:delete-app-data` calls it, and only for an app that is not installed.
 *
 * The record goes last, so a failure part-way leaves it and a rerun finishes.
 * Dropping the schema also drops the app's node watermarks, which live in it.
 */
export async function runAppDataDeleteDdl(opts: DsqlDdlOptions, appId: string): Promise<void> {
  const pgRole = appIdToPgRole(opts.stackPrefix, appId);
  const schemaName = `app_${appId.replace(/-/g, "_")}`;
  await retryOnTransientDbError(`delete app data ${appId}`, async () => {
    const db = await makeDb(opts);
    try {
      await sql`DROP SCHEMA IF EXISTS ${sql.raw(schemaName)} CASCADE`.execute(db);
      // DROP ROLE fails while any AWS IAM GRANT still references the role.
      await revokeMapping(db, opts, appId);
      // DSQL doesn't support DO blocks — same pattern as install: probe then act.
      const existingRole = await sql<{ exists: boolean }>`
        SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${pgRole}) AS exists
      `.execute(db);
      if (existingRole.rows[0]?.exists) {
        await sql.raw(`DROP ROLE "${pgRole}"`).execute(db);
      }
      await db.deleteFrom(CLOUD_TABLES.retainedAppData).where("app_id", "=", appId).execute();
    } finally {
      await db.destroy().catch(() => {});
    }
  });
}

/** A cloud uninstall's kept data, as `platform.retained_app_data` records it. */
export interface RetainedAppDataDsql {
  appId: string;
  name: string;
  tables: AppSyncableTableInfo[];
  filesEnabled: boolean;
  retainedAt: string;
}

/** What deleting one app's kept cloud data would destroy, by counts. */
export interface AppDataCountsDsql {
  retained: RetainedAppDataDsql;
  /** Declared tables, rows not soft-deleted, every user together. */
  tables: Array<{ name: string; rowCount: number }>;
  totalRows: number;
  /** From the reserved file-records table. Null when the app keeps no files. */
  files: { count: number; totalBytes: number } | null;
}

/**
 * Read one app's kept cloud data and count it. Null when the cloud keeps no
 * data for the app. A table the record names but the schema lacks counts as
 * zero, so a half-finished earlier deletion still previews.
 */
export async function countRetainedAppDataDsql(
  opts: DsqlDdlOptions,
  appId: string,
): Promise<AppDataCountsDsql | null> {
  const schemaName = `app_${appId.replace(/-/g, "_")}`;
  return retryOnTransientDbError(`count app data ${appId}`, async () => {
    const db = await makeDb(opts);
    try {
      const row = await db
        .selectFrom(CLOUD_TABLES.retainedAppData)
        .select(["app_id", "name", "tables_json", "files_enabled", "retained_at"])
        .where("app_id", "=", appId)
        .executeTakeFirst();
      if (!row) return null;
      const retained: RetainedAppDataDsql = {
        appId,
        name: String(row.name),
        tables: parseAppSyncableTables(appId, String(row.tables_json)),
        filesEnabled: row.files_enabled === true,
        retainedAt: String(row.retained_at),
      };
      const present = new Set(
        (
          await db
            .selectFrom("information_schema.tables")
            .select("table_name")
            .where("table_schema", "=", schemaName)
            .execute()
        ).map((t) => t.table_name),
      );
      const tables: Array<{ name: string; rowCount: number }> = [];
      let files: { count: number; totalBytes: number } | null = retained.filesEnabled
        ? { count: 0, totalBytes: 0 }
        : null;
      for (const t of retained.tables) {
        if (!present.has(t.name)) {
          if (t.name !== FILE_RECORDS_TABLE) tables.push({ name: t.name, rowCount: 0 });
          continue;
        }
        if (t.name === FILE_RECORDS_TABLE) {
          const f = await db
            .selectFrom(`${schemaName}.${FILE_RECORDS_TABLE}`)
            .select([
              (eb) => eb.fn.countAll<string>().as("n"),
              sql<string>`coalesce(sum(size_bytes), 0)`.as("bytes"),
            ])
            .where("deleted_at", "is", null)
            .executeTakeFirst();
          files = { count: Number(f?.n ?? 0), totalBytes: Number(f?.bytes ?? 0) };
          continue;
        }
        const c = await db
          .selectFrom(`${schemaName}.${t.name}`)
          .select((eb) => eb.fn.countAll<string>().as("n"))
          .where("deleted_at", "is", null)
          .executeTakeFirst();
        tables.push({ name: t.name, rowCount: Number(c?.n ?? 0) });
      }
      return {
        retained,
        tables,
        totalRows: tables.reduce((sum, t) => sum + t.rowCount, 0),
        files,
      };
    } finally {
      await db.destroy().catch(() => {});
    }
  });
}

/**
 * Revoke the app role's DSQL IAM mapping when one exists. Probe first, because
 * AWS IAM REVOKE errors on an absent mapping and a replay must be a no-op.
 */
async function revokeMapping(
  db: Kysely<DdlDb>,
  opts: DsqlDdlOptions,
  appId: string,
): Promise<void> {
  const pgRole = appIdToPgRole(opts.stackPrefix, appId);
  const appRoleArn = `arn:aws:iam::${opts.accountId}:role/${opts.stackPrefix}-app-${appId}-role`;
  const existingMapping = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM sys.iam_pg_role_mappings
      WHERE pg_role_name = ${pgRole} AND arn = ${appRoleArn}
    ) AS exists
  `.execute(db);
  if (existingMapping.rows[0]?.exists) {
    await sql.raw(`AWS IAM REVOKE "${pgRole}" FROM '${appRoleArn}'`).execute(db);
  }
}

function appIdToPgRole(stackPrefix: string, appId: string): string {
  return `${stackPrefix}_app_${appId}`.toLowerCase().replace(/-/g, "_");
}
