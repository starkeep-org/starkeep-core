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

import { randomUUID } from "node:crypto";
import { Kysely, PostgresDialect, sql } from "kysely";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import type { AppSharedTable, FileAccess, LabelKey, SyncableTable } from "@starkeep/admin-manifest";
import {
  APP_GRANTABLE_CATEGORIES,
  typeCategory,
  type Category,
  pgColumnType,
  hasMetadataTable,
  EVERYONE_SET_ID,
  OWNER_COLUMN,
  APP_DATA_SCHEMA,
  CLOUD_TABLES,
  FIELD_HLCS_COLUMN,
  COMMON_DATA_SCHEMA,
  cloudAppTable,
  cloudAppTableName,
  pgMetadataTableName,
  sharedTableStoredAs,
  FIRST_DATA_ID,
} from "@starkeep/protocol-primitives";
import {
  FILE_RECORDS_TABLE,
  FILE_RECORDS_COLUMNS,
  FILE_RECORDS_TABLE_INFO,
  SHARED_FILES_TABLE,
  BYTE_COVERAGE_TABLE,
  appSyncableTableInfo,
  laterFields,
  parseAppSyncableTables,
  sharedTableInfo,
  sharedTableToCreate,
} from "@starkeep/common-data-api";
import type { AppSyncableTableInfo } from "@starkeep/common-data-api";
import {
  APP_TABLES_SQL,
  appPgRole,
  appTableObjectName,
  cloudAppTablesFrom,
  createMissingIndexes,
  indexNews,
  ensureNumberIndex,
  quotedAppTable,
} from "./cloud-app-tables";
import { createDsqlPool, DSQL_CONNECT_TIMEOUT_MS } from "./dsql-pool";
import { FIELD_HLCS_MIGRATION_ID } from "./dsql-migrations/catalog";
import { columnsOf, kyselyRunner } from "./dsql-migrations/runner";
import { readCloudLedger, requireAppDataMoved } from "./dsql-migrations/state";
import {
  isAccessDeniedError,
  retryingSession,
  retryOnAccessDenied,
  retryOnDsqlConflict,
  retryOnTransientDbError,
} from "./retry-on-access-denied";
import type { AwsCredentials } from "./session";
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
  /** How long an install waits for the index of a field with numbers. Five minutes without it. */
  numberIndexWaitMs?: number;
}

function appRoleArn(opts: DsqlDdlOptions, appId: string): string {
  return `arn:aws:iam::${opts.accountId}:role/${opts.stackPrefix}-app-${appId}-role`;
}

// Row types are validated by the live DSQL schema at runtime; the dynamic
// record shape keeps the query builder usable across common_data.* and app_data.*.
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

/** Whether the cluster holds `name`, spelled `<schema>.<table>`: an older one can lack it. */
async function platformTableExists(db: Kysely<DdlDb>, name: string): Promise<boolean> {
  const [schema, table] = name.split(".");
  const row = await db
    .selectFrom("information_schema.tables")
    .select("table_name")
    .where("table_schema", "=", schema!)
    .where("table_name", "=", table!)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Which of {@link SHARED_REGISTRY_COLUMNS} the registries hold. The installer
 * refuses shared tables, and tables with groups, on a cloud without their columns.
 */
async function sharedRegistryColumns(db: Kysely<DdlDb>): Promise<string[]> {
  const columns = await columnsOf(kyselyRunner(db as never), CLOUD_TABLES.appSyncableNamespaces);
  return SHARED_REGISTRY_COLUMNS.filter((column) => columns.includes(column));
}

async function hasNamespace(db: Kysely<DdlDb>, appId: string): Promise<boolean> {
  const row = await db
    .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
    .select("app_id")
    .where("app_id", "=", appId)
    .executeTakeFirst();
  return row !== undefined;
}

async function isRegistered(db: Kysely<DdlDb>, appId: string): Promise<boolean> {
  const row = await db
    .selectFrom(CLOUD_TABLES.appRegistry)
    .select("app_id")
    .where("app_id", "=", appId)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Whether the database maps the app's IAM role to its PG role.
 *
 * The answer does not show that the app can sign in. Deleting the app's IAM
 * role leaves the row behind (teardown-cloud-apps.sh does this), and a role
 * created again under the same name keeps the ARN but has a new principal id,
 * which DSQL refuses with 28000. The catalog exposes no principal id, so only
 * a sign-in shows whom the mapping holds ({@link ensureAppSignIn}).
 */
async function mappingExists(
  db: Kysely<DdlDb>,
  opts: DsqlDdlOptions,
  appId: string,
): Promise<boolean> {
  const { rows } = await sql<{ exists: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM sys.iam_pg_role_mappings
      WHERE pg_role_name = ${appPgRole(opts.stackPrefix, appId)}
        AND arn = ${appRoleArn(opts, appId)}
    ) AS exists
  `.execute(db);
  return rows[0]?.exists === true;
}

/**
 * Map the app's IAM role to its PG role. CREATE ROLE LOGIN is not sufficient on
 * its own: DSQL has its own authorization layer that decides which IAM ARN may
 * log in as which PG role, separate from PG-level membership. Without this
 * grant the app's runtime sts:DbConnect attempts fail with an opaque FATAL
 * 28000 ("unable to accept connection, access denied", no hint).
 *
 * AWS IAM GRANT is not idempotent in DSQL: a present mapping needs
 * {@link revokeMapping} first. DSQL rejects the pair inside one transaction
 * (0A000), so in the gap between them a live session sees one retryable
 * 40001/OC001 and new connections see FATAL 28000.
 */
async function grantMapping(db: Kysely<DdlDb>, opts: DsqlDdlOptions, appId: string): Promise<void> {
  const pgRole = appPgRole(opts.stackPrefix, appId);
  await sql.raw(`AWS IAM GRANT "${pgRole}" TO '${appRoleArn(opts, appId)}'`).execute(db);
}

/**
 * How long parts of DSQL can go on with the old mapping after a new binding.
 * Until then, sign-ins succeed and fail in turn, so none of them proves anything.
 */
const BINDING_SETTLES_MS = 65_000;

/** Sign-ins in a row, each on its own connection, that count as proof. */
const SIGN_INS_IN_A_ROW = 10;

/**
 * Wait until the app's IAM role signs in to the database as the app's PG role,
 * and bind it again when the mapping turns out to hold another role (STA-337).
 *
 * After an uninstall and a reinstall, AWS can answer for the deleted role for
 * some seconds. A mapping can then hold the deleted role, and DSQL goes on
 * refusing the new one with 28000, although the mapping's row looks right.
 * The refusal does not end by itself. Only a new binding ends it, within
 * {@link BINDING_SETTLES_MS}.
 *
 * A session of the deleted role proves nothing, and its sign-in can tie the
 * mapping to the deleted role, so the check signs in only with a session that
 * carries `roleId`, the id of the role as it exists now.
 *
 * Runs under the same install-DDL session as {@link runAppInstallDdl}. `open`
 * should assume each hop once: the retry here bounds the wait.
 */
export async function ensureAppSignIn(
  opts: DsqlDdlOptions,
  appId: string,
  role: { roleId: string; open: () => Promise<AwsCredentials> },
): Promise<void> {
  try {
    await retryingSession(role.open)(
      `dsql:DbConnect ${appId}`,
      async (session) => {
        if (session.roleId !== role.roleId) {
          throw new Error(`Access denied: AWS still answers for the deleted role of ${appId}`);
        }
        const signIn = async () => {
          for (let n = 0; n < SIGN_INS_IN_A_ROW; n++) {
            await retryOnDsqlConflict(`sign-in of ${appId}`, () =>
              signInOnce(opts, appId, session),
            );
          }
        };
        try {
          await signIn();
        } catch (err) {
          if ((err as { code?: string }).code !== "28000") throw err;
          await retryOnTransientDbError(`bind the role of ${appId} again`, async () => {
            const db = await makeDb(opts);
            try {
              await revokeMapping(db, opts, appId);
              await grantMapping(db, opts, appId);
            } finally {
              await db.destroy().catch(() => {});
            }
          });
          console.log(
            `The cloud database refused the sign-in of ${appId}. Connected the two again; waiting a minute.`,
          );
          await new Promise((r) => setTimeout(r, BINDING_SETTLES_MS));
          await signIn();
        }
      },
      { maxAttempts: 30, maxDelayMs: 10_000, maxElapsedMs: 240_000 },
    );
  } catch (err) {
    // Without a refusal, the error can come from AWS or the network instead.
    const [outcome, source] = isAccessDeniedError(err)
      ? ["still refuses", "The database's error"]
      : ["did not finish", "The error"];
    throw new Error(
      `The cloud database ${outcome} the sign-in of ${appId}, so ${appId} cannot reach its data. ` +
        `Run the install again. ${source}: ${(err as Error).message}`,
      { cause: err },
    );
  }
}

/** One connection to the database as the app, on `credentials` of the app's IAM role. */
async function signInOnce(
  opts: DsqlDdlOptions,
  appId: string,
  credentials: AwsCredentials,
): Promise<void> {
  const signer = new DsqlSigner({ hostname: opts.hostname, region: opts.region, credentials });
  const pool = createDsqlPool(
    {
      host: opts.hostname,
      port: 5432,
      database: "postgres",
      user: appPgRole(opts.stackPrefix, appId),
      password: await signer.getDbConnectAuthToken(),
      ssl: { rejectUnauthorized: true },
      max: 1,
    },
    { label: opts.hostname },
  );
  try {
    // As in makeDb: pg reads `query_timeout` here, though its types omit it.
    const probe = { text: "SELECT 1", query_timeout: DSQL_CONNECT_TIMEOUT_MS };
    await pool.query(probe);
  } finally {
    await pool.end().catch(() => {});
  }
}

/**
 * Per-app install DDL. Run under the app's STS-assumed session.
 * Creates the app's PG role, its tables in `app_data`, and its grants.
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
  sharedTables: AppSharedTable[] = [],
  sharedFiles: boolean = false,
  groupFiles: boolean = false,
): Promise<void> {
  const pgRole = appPgRole(opts.stackPrefix, appId);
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
      if (!(await pgRoleExists(db, pgRole))) {
        await sql.raw(`CREATE ROLE "${pgRole}" LOGIN`).execute(db);
      }

      // An update runs this while members use the app, and right after a new
      // binding the database can refuse a new sign-in for a moment, so a
      // mapping that exists stays. When it holds a deleted role,
      // `ensureAppSignIn` finds out and binds again.
      if (!(await mappingExists(db, opts, appId))) await grantMapping(db, opts, appId);

      // `app_data` holds every app's tables, and USAGE shows their names. The
      // role reaches only the tables granted to it below, one by one.
      await sql.raw(`GRANT USAGE ON SCHEMA ${APP_DATA_SCHEMA} TO ${pgRole}`).execute(db);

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
      // (below); the metadata tables and the IAM ceiling are category-granular.
      // `other` has no metadata table.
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

      // The app's syncable tables, and the reserved table for its files when
      // it syncs files. Each gets reserved `updated_at` (HLC-serialized),
      // `node_id` (denormalized from updated_at by the applier) and
      // `deleted_at` columns for inline-HLC change tracking, plus an index on
      // `updated_at` for efficient pull scans and one on (node_id,
      // updated_at) for the responder's per-node coverage watermark. Shared
      // tables have one index for the news in place of these two (`indexNews`).
      //
      // Every table also leads with the owner column, `user_id`, first in its
      // primary key and in every index: each user's rows are a library of
      // their own, and an app may use fixed row ids, so two users' rows with
      // one id are two rows. The broker's user-scoped compiler fills and
      // filters the column; see storage-aurora-dsql's `owner-scope.ts`. In a
      // table that all users keep together, the column holds the ID of the set.
      const syncedTables = [
        ...appSyncableTables.map((table) => ({
          ...table,
          entry: { registry: "tables_json" as const, name: table.name },
          numberedBy: undefined,
          linkFields: [] as string[],
        })),
        ...sharedTables.map((table) => ({
          ...sharedTableToCreate(table),
          entry: { registry: registryOf(table), name: table.name },
          linkFields: (table.belongsTo ?? []).map((link) => link.field),
        })),
        ...(appSyncableFilesEnabled
          ? [
              {
                name: FILE_RECORDS_TABLE,
                columns: FILE_RECORDS_COLUMNS,
                indexes: [],
                entry: null,
                numberedBy: undefined,
                linkFields: [] as string[],
              },
            ]
          : []),
      ];
      /** The later fields of each table, by its name in `app_data`. */
      const later = new Map<string, string[]>();
      const withLaterFields = (info: AppSyncableTableInfo, stored: string) => {
        const added = later.get(stored) ?? [];
        return added.length > 0 ? { ...info, added } : info;
      };
      const grantOwnTable = (table: string) =>
        sql
          .raw(
            `GRANT SELECT, INSERT, UPDATE, DELETE ON ${quotedAppTable(appId, table)} TO ${pgRole}`,
          )
          .execute(db);
      const primaryKeyName = (table: string) =>
        appTableObjectName(cloudAppTableName(appId, table), "pk");
      // The column for the HLC of each field waits for its upgrade, which runs
      // once the cloud's new code is live. Older code would send the column to
      // every device, and an older device refuses a row that names it. The
      // upgrade gives the column to the apps that it finds installed.
      const run = kyselyRunner(db as never);
      const recordsFieldHlcs =
        (await readCloudLedger(run))?.some((row) => row.id === FIELD_HLCS_MIGRATION_ID) ?? false;
      for (const table of syncedTables) {
        let tb = db.schema
          .createTable(cloudAppTable(appId, table.name))
          .ifNotExists()
          .addColumn(OWNER_COLUMN, "text", (col) => col.notNull());
        for (const c of table.columns) {
          tb = tb.addColumn(c.name, sql.raw(pgColumnType(c.type)), (col) =>
            c.notNull || c.primaryKey ? col.notNull() : col,
          );
        }
        tb = tb
          .addColumn("updated_at", "text", (col) => col.notNull())
          .addColumn("node_id", "text", (col) => col.notNull())
          .addColumn("deleted_at", "text");
        const pks = table.columns.filter((c) => c.primaryKey).map((c) => c.name);
        if (pks.length > 0) {
          tb = tb.addPrimaryKeyConstraint(primaryKeyName(table.name), [
            OWNER_COLUMN,
            ...pks,
          ] as never[]);
        }
        await tb.execute();
        if (table.entry) {
          // One statement for each column, with its name and type alone: DSQL
          // adds no column with NOT NULL, a default or a check.
          const addColumn = (name: string, type: string) =>
            sql
              .raw(
                `ALTER TABLE ${quotedAppTable(appId, table.name)} ADD COLUMN IF NOT EXISTS "${name}" ${type}`,
              )
              .execute(db);
          const stored = await columnsOf(run, cloudAppTable(appId, table.name));
          if (recordsFieldHlcs && !stored.includes(FIELD_HLCS_COLUMN)) {
            await addColumn(FIELD_HLCS_COLUMN, "text");
          }
          const missing = table.columns.filter((c) => !stored.includes(c.name));
          const added = laterFields([...stored, ...missing.map((c) => c.name)]);
          if (missing.length > 0) await registerLaterFields(db, appId, table.entry, added);
          for (const c of missing) await addColumn(c.name, pgColumnType(c.type));
          later.set(table.name, added);
        }
        // Before the registry names the field, so no entry gets a number too early.
        if (table.numberedBy !== undefined) {
          await ensureNumberIndex(
            db,
            cloudAppTableName(appId, table.name),
            table.numberedBy,
            opts.numberIndexWaitMs,
          );
        }
        // The app-declared indexes come last. The query grammar makes an
        // expensive question cheap to ask; these are what make it cheap to
        // answer, and without a matching one a new filter or a grouped count
        // is a full scan.
        const stored = cloudAppTableName(appId, table.name);
        // `null` is the app's own file records, which belong to one person each.
        const shared = (table.entry?.registry ?? "tables_json") !== "tables_json";
        const declared = table.indexes.map((index) => [OWNER_COLUMN, ...index.columns]);
        if (shared) await indexNews(db, stored, pks, declared);
        await createMissingIndexes(db, stored, [
          ...(shared
            ? []
            : [
                [OWNER_COLUMN, "updated_at"],
                [OWNER_COLUMN, "node_id", "updated_at"],
              ]),
          ...declared,
          // A deletion looks up what belongs to the entry.
          ...table.linkFields
            .filter(
              (field) => ![pks, ...table.indexes.map((i) => i.columns)].some(([c]) => c === field),
            )
            .map((field) => [OWNER_COLUMN, field]),
        ]);
        await grantOwnTable(table.name);
      }

      // Framework-owned table for the cloud's own bytes watermark on this
      // app's sync channel: per author, how far every file the cloud wants is
      // in S3. The sync responder reports it so a phone knows which uploads it
      // still owes, and stores it so each exchange checks only newer files.
      //
      // One per app, which only the app's own role may write. The Drive channel
      // is installed as an app and carries the common-data files, and a
      // files-enabled app's channel carries its private ones. A table of its
      // own is what stops one app's role from moving another channel's value. Never registered as a syncable table: it is
      // one node's statement about its own storage, not data that travels.
      // Per user, like every other table here: each library's files are
      // covered apart.
      await db.schema
        .createTable(cloudAppTable(appId, BYTE_COVERAGE_TABLE))
        .ifNotExists()
        .addColumn(OWNER_COLUMN, "text", (col) => col.notNull())
        .addColumn("node_id", "text", (col) => col.notNull())
        .addColumn("hlc", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint(primaryKeyName(BYTE_COVERAGE_TABLE), [
          OWNER_COLUMN,
          "node_id",
        ] as never[])
        .execute();
      // DELETE too: a save drops the rows of authors that the cloud no longer
      // holds rows from (`createDsqlByteCoverageStore`).
      await grantOwnTable(BYTE_COVERAGE_TABLE);
      // Drive's watermark alone is readable by every app's role. The cloud
      // data server reads it on an app's request to tell whether a common-data
      // file has reached S3 before it signs a URL for it. It holds one HLC per
      // device per user and no record content; writes stay with Drive's role,
      // because a forged watermark would make phones skip uploads.
      if (appId === USER_DATA_OWNER_APP_ID) {
        await sql
          .raw(`GRANT SELECT ON ${quotedAppTable(appId, BYTE_COVERAGE_TABLE)} TO PUBLIC`)
          .execute(db);
        // The cloud data server asks with Drive's role which apps an account
        // may use, and no other app's role reads the choices. A new cloud makes
        // these tables before this role exists. A cloud that awaits upgrade
        // 0005_account_apps lacks the tables, and the upgrade then grants them.
        for (const name of [CLOUD_TABLES.accounts, CLOUD_TABLES.appEntitlements]) {
          if (await platformTableExists(db, name)) {
            await sql.raw(`GRANT SELECT ON ${name} TO ${pgRole}`).execute(db);
          }
        }
        // The same for the lists of groups, which upgrade 0013_app_groups makes. A
        // deleted group keeps its row, so this role cannot delete one.
        for (const [name, rights] of [
          [CLOUD_TABLES.appGroups, "SELECT, INSERT, UPDATE"],
          [CLOUD_TABLES.appGroupMembers, "SELECT, INSERT, UPDATE, DELETE"],
        ] as const) {
          if (await platformTableExists(db, name)) {
            await sql.raw(`GRANT ${rights} ON ${name} TO ${pgRole}`).execute(db);
          }
        }
        // The same for the views of a library, which the cloud data server also
        // makes and ends. Upgrade 0007_library_views makes the table.
        if (await platformTableExists(db, CLOUD_TABLES.libraryViews)) {
          await sql
            .raw(
              `GRANT SELECT, INSERT, UPDATE, DELETE ON ${CLOUD_TABLES.libraryViews} TO ${pgRole}`,
            )
            .execute(db);
        }
      }

      // Framework-owned table for the cloud's node watermarks on this app's
      // channel: per user, synced table and author, the highest updated_at
      // that has landed. The broker raises an entry in every write's
      // transaction and reads coverage from here instead of grouping every
      // row. One per app, which only the app's own role may write, so deleting
      // the app's tables takes the entries with the rows. Never registered as
      // a syncable table: it is one node's statement about its own rows.
      await createNodeWatermarkTable(
        db,
        cloudAppTable(appId, NODE_WATERMARKS_TABLE),
        "table_name",
        primaryKeyName(NODE_WATERMARKS_TABLE),
      );
      await grantOwnTable(NODE_WATERMARKS_TABLE);
      for (const { name } of syncedTables) {
        await backfillNodeWatermarks(
          db,
          cloudAppTable(appId, NODE_WATERMARKS_TABLE),
          cloudAppTable(appId, name),
          { tableName: name },
        );
      }

      // Framework-owned table for the files that all users of the app, or the
      // people of a group, keep together. The owner column holds the ID of the
      // set or the group. The cloud data server alone reads and writes it, and both
      // times come from the database's clock. The registry's list of tables
      // leaves it out, so it stays unreachable as a table of entries. A version
      // that declares no files leaves the table, and a later one finds it.
      if (sharedFiles || groupFiles) {
        await db.schema
          .createTable(cloudAppTable(appId, SHARED_FILES_TABLE))
          .ifNotExists()
          .addColumn(OWNER_COLUMN, "text", (col) => col.notNull())
          .addColumn("id", "text", (col) => col.notNull())
          .addColumn("mime_type", "text", (col) => col.notNull())
          .addColumn("size_bytes", "bigint", (col) => col.notNull())
          .addColumn("content_hash", "text", (col) => col.notNull())
          .addColumn("created_by", "text", (col) => col.notNull())
          .addColumn("created_at", "timestamptz", (col) => col.notNull())
          // Null until the app confirms the file, and again once it removes it.
          .addColumn("kept_at", "timestamptz")
          // Set once the app removes the file. The row stays for a while, so a
          // repeated removal succeeds, and bytes that arrive late go, too.
          .addColumn("removed_at", "timestamptz")
          .addPrimaryKeyConstraint(primaryKeyName(SHARED_FILES_TABLE), [
            OWNER_COLUMN,
            "id",
          ] as never[])
          .execute();
        await grantOwnTable(SHARED_FILES_TABLE);
      }

      // Upsert namespace registry row so the pull path knows which tables exist.
      // An update that declares no table any more empties the row. An app that
      // never declared one has none.
      const declaresTables =
        appSyncableTables.length > 0 || appSyncableFilesEnabled || sharedTables.length > 0;
      if (declaresTables || (await hasNamespace(db, appId))) {
        // Column types travel with the registry row because the query parser
        // validates a filter value against its column before either engine
        // sees it, and the parser has nowhere else to read them from — it runs
        // in the data servers, which never see a manifest.
        const tablesInfo: AppSyncableTableInfo[] = appSyncableTables.map((t) => ({
          ...withLaterFields(appSyncableTableInfo(t.name, t.columns), t.name),
          ...(recordsFieldHlcs ? { fieldHlcs: true as const } : {}),
        }));
        if (appSyncableFilesEnabled) {
          tablesInfo.push(FILE_RECORDS_TABLE_INFO);
        }
        const sharedIn = async (registry: SharedTableList) => {
          const tables = sharedTables.filter((table) => registryOf(table) === registry);
          if (tables.length === 0) return null;
          const dataId = await dataIdsOf(db, appId, registry);
          return JSON.stringify(
            tables.map((table) => ({
              ...withLaterFields(sharedTableInfo(table), sharedTableStoredAs(table.name, table.in)),
              data: dataId(table.name),
            })),
          );
        };
        const everyShared: Record<string, unknown> = {
          shared_tables_json: await sharedIn("shared_tables_json"),
          shared_files_enabled: sharedFiles,
          group_tables_json: await sharedIn("group_tables_json"),
          group_files_enabled: groupFiles,
        };
        const shared = Object.fromEntries(
          (await sharedRegistryColumns(db)).map((column) => [column, everyShared[column]]),
        );
        const entry = {
          tables_json: JSON.stringify(tablesInfo),
          files_enabled: appSyncableFilesEnabled,
          ...shared,
        };
        await db
          .insertInto(CLOUD_TABLES.appSyncableNamespaces)
          .values({ app_id: appId, ...entry })
          .onConflict((oc) =>
            oc
              .column("app_id")
              .doUpdateSet((eb) =>
                Object.fromEntries(Object.keys(entry).map((c) => [c, eb.ref(`excluded.${c}`)])),
              ),
          )
          .execute();
      }

      // Data an earlier uninstall kept is this install's data now: the
      // statements above adopted its tables with IF NOT EXISTS, and
      // the namespace row names them. A kept table the new manifest no longer
      // declares stays in `app_data` unlisted, as a table an upgrade drops does.
      //
      // A cluster that predates the table holds no kept data,
      // so the install has no record to delete there. Probing keeps installs
      // working until the cloud data server is redeployed; only the uninstall
      // needs the table, and it refuses without it.
      if (await platformTableExists(db, CLOUD_TABLES.retainedAppData)) {
        await db.deleteFrom(CLOUD_TABLES.retainedAppData).where("app_id", "=", appId).execute();
      }

      // An app that the registry does not hold is a first install or a
      // reinstall, where only a new link may open a library. The uninstall ends
      // the views, but a build from before them, after a step back, leaves them.
      if (
        (await platformTableExists(db, CLOUD_TABLES.libraryViews)) &&
        !(await isRegistered(db, appId))
      ) {
        await db.deleteFrom(CLOUD_TABLES.libraryViews).where("app_id", "=", appId).execute();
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
 * label-key declarations, public shares, delegations and views of a library, and
 * revokes the DSQL IAM mapping. It keeps the app's tables in `app_data`, every row in them and
 * the PG role, whose grants on the tables say whose they are.
 * It records the kept data in `platform.retained_app_data` before it deletes the
 * namespace row, so the table list outlives the manifest.
 *
 * The mapping goes because the uninstall deletes the app's IAM role. A mapping
 * naming a deleted role names an ARN that anyone holding iam:CreateRole can
 * claim, and `<prefix>-app-<appId>-role` is predictable, so whoever created it
 * would inherit this PG role and its tables. A reinstall maps the new role.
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
  const pgRole = appPgRole(opts.stackPrefix, appId);
  // Idempotent throughout (REVOKE, DELETE, upsert, probe-then-act), so a
  // transient DSQL drop mid-DDL, such as a raw `read ETIMEDOUT`, replays
  // cleanly on a fresh connection.
  await retryOnTransientDbError(`uninstall DDL ${appId}`, async () => {
    const db = await makeDb(opts);
    try {
      // A failed first install may have stopped before it made the role, and a
      // REVOKE from a role that does not exist fails.
      if (await pgRoleExists(db, pgRole)) {
        await sql`REVOKE ALL ON ${sql.raw(CLOUD_TABLES.records)} FROM ${sql.raw(pgRole)}`.execute(
          db,
        );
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
      }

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
      const kept = ["tables_json", "files_enabled", ...(await sharedRegistryColumns(db))];
      const namespace = await db
        .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
        .select(kept)
        .where("app_id", "=", appId)
        .executeTakeFirst();
      if (namespace) {
        await db
          .insertInto(CLOUD_TABLES.retainedAppData)
          .values({
            app_id: appId,
            name: appName,
            ...Object.fromEntries(kept.map((c) => [c, namespace[c]])),
          })
          .onConflict((oc) =>
            oc.column("app_id").doUpdateSet((eb) => ({
              ...Object.fromEntries(["name", ...kept].map((c) => [c, eb.ref(`excluded.${c}`)])),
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
      // The capability goes first, so no new link arrives between the batches.
      await db.deleteFrom("public_sharing.app_capabilities").where("app_id", "=", appId).execute();
      await deletePublicShares(db, appId);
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
      // Its views of one member's library by another end too, with the links that
      // wait. After a reinstall, only a new link may open a library again. A
      // cloud that awaits its upgrade has no such table.
      if (await platformTableExists(db, CLOUD_TABLES.libraryViews)) {
        await db.deleteFrom(CLOUD_TABLES.libraryViews).where("app_id", "=", appId).execute();
      }

      await revokeMapping(db, opts, appId);
    } finally {
      await db.destroy().catch(() => {});
    }
  });
}

/**
 * How many links one transaction deletes. Each takes its preview picture of up
 * to 600 KB along, and Aurora DSQL changes 10 MiB at most in one transaction.
 */
const SHARES_PER_DELETE = 10;

/** Delete every public link of an app, with the pictures that hang on them. */
async function deletePublicShares(db: Kysely<DdlDb>, appId: string): Promise<void> {
  for (;;) {
    const batch = await db
      .selectFrom("public_sharing.public_shares")
      .select("id")
      .where("app_id", "=", appId)
      .limit(SHARES_PER_DELETE)
      .execute();
    if (batch.length === 0) return;
    await db
      .deleteFrom("public_sharing.public_shares")
      .where(
        "id",
        "in",
        batch.map((share) => share.id),
      )
      .execute();
  }
}

/**
 * Delete the data a cloud uninstall kept: drop every table of the app, then the
 * lists of its groups, the PG role, the accounts' choices of the app, and the
 * kept-data record. Only `cli:delete-app-data` calls it, and only for an app that
 * is not installed.
 *
 * The record goes last, so a failure part-way leaves it and a rerun finishes. It
 * gets new IDs for the data first. A reinstall after such a failure takes them
 * over, so that a device can tell a copy of the deleted entries from new ones.
 * The tables are those that the app's role may write, so a table that a later
 * manifest no longer declared goes too, and so do the app's watermarks.
 */
export async function runAppDataDeleteDdl(opts: DsqlDdlOptions, appId: string): Promise<void> {
  const pgRole = appPgRole(opts.stackPrefix, appId);
  await retryOnTransientDbError(`delete app data ${appId}`, async () => {
    const db = await makeDb(opts);
    try {
      await renewDataIds(db, appId);
      for (const { name, writers } of await readAppTables(db)) {
        if (!writers.includes(pgRole)) continue;
        await sql.raw(`DROP TABLE IF EXISTS ${APP_DATA_SCHEMA}."${name}"`).execute(db);
      }
      // The lists of the groups go after the last entry. A group without its record
      // would open its entries to anybody who creates a group with its ID. A cloud
      // that awaits upgrade 0013_app_groups has no lists. The upgrade makes the table
      // of the people last.
      if (await platformTableExists(db, CLOUD_TABLES.appGroupMembers)) {
        await deleteGroups(db, appId);
      }
      // DROP ROLE fails while any AWS IAM GRANT still references the role.
      await revokeMapping(db, opts, appId);
      // DSQL doesn't support DO blocks — same pattern as install: probe then act.
      if (await pgRoleExists(db, pgRole)) {
        // DROP ROLE also fails while the role holds a grant.
        await sql.raw(`REVOKE ALL ON SCHEMA ${APP_DATA_SCHEMA} FROM "${pgRole}"`).execute(db);
        await sql.raw(`DROP ROLE "${pgRole}"`).execute(db);
      }
      // The accounts limited to chosen apps lose this one, so the app never comes
      // back to them by itself. An account whose list named this app alone
      // keeps its row and may use no app. A cloud that awaits upgrade
      // 0005_account_apps has no such table.
      if (await platformTableExists(db, CLOUD_TABLES.appEntitlements)) {
        await db.deleteFrom(CLOUD_TABLES.appEntitlements).where("app_id", "=", appId).execute();
      }
      await db.deleteFrom(CLOUD_TABLES.retainedAppData).where("app_id", "=", appId).execute();
    } finally {
      await db.destroy().catch(() => {});
    }
  });
}

/** How many rows one statement deletes. Aurora DSQL changes 3,000 rows at most in one transaction. */
const LIST_ROWS_PER_DELETE = 1000;

/** Delete every group of an app with its people. The entries go with their tables. */
async function deleteGroups(db: Kysely<DdlDb>, appId: string): Promise<void> {
  for (;;) {
    const people = await db
      .selectFrom(CLOUD_TABLES.appGroupMembers)
      .select(["group_id", "user_id"])
      .where("app_id", "=", appId)
      .limit(LIST_ROWS_PER_DELETE)
      .execute();
    if (people.length === 0) break;
    await db
      .deleteFrom(CLOUD_TABLES.appGroupMembers)
      .where("app_id", "=", appId)
      .where((eb) =>
        eb(
          eb.refTuple("group_id", "user_id"),
          "in",
          people.map((one) => eb.tuple(one["group_id"], one["user_id"])),
        ),
      )
      .execute();
  }
  for (;;) {
    const groups = await db
      .selectFrom(CLOUD_TABLES.appGroups)
      .select("id")
      .where("app_id", "=", appId)
      .limit(LIST_ROWS_PER_DELETE)
      .execute();
    if (groups.length === 0) return;
    await db
      .deleteFrom(CLOUD_TABLES.appGroups)
      .where("app_id", "=", appId)
      .where(
        "id",
        "in",
        groups.map((group) => group["id"]),
      )
      .execute();
  }
}

/**
 * Say in the app's registry entry which fields a table gains, before it gains
 * them. An exchange that runs meanwhile read an entry without the field. It
 * reads the entry again once it meets the new column, and must then find the
 * field there: an empty column that the entry does not name reads as a field
 * that somebody emptied.
 *
 * Only this mark comes first. The new field itself joins the entry with every
 * other change at the end, because no query may name a column that is not there.
 * An app without an entry has no exchange.
 */
async function registerLaterFields(
  db: Kysely<DdlDb>,
  appId: string,
  { registry, name }: { registry: "tables_json" | ReturnType<typeof registryOf>; name: string },
  added: readonly string[],
): Promise<void> {
  for (;;) {
    const row = await db
      .selectFrom(CLOUD_TABLES.appSyncableNamespaces)
      .select(registry)
      .where("app_id", "=", appId)
      .executeTakeFirst();
    const before = row?.[registry];
    if (typeof before !== "string") return;
    const after = JSON.stringify(
      (JSON.parse(before) as AppSyncableTableInfo[]).map((t) =>
        t.name === name ? { ...t, added } : t,
      ),
    );
    if (after === before) return;
    // An upgrade of the database may change the same entry.
    const { numUpdatedRows } = await db
      .updateTable(CLOUD_TABLES.appSyncableNamespaces)
      .set({ [registry]: after })
      .where("app_id", "=", appId)
      .where(registry, "=", before)
      .executeTakeFirst();
    if (numUpdatedRows > 0n) return;
  }
}

/**
 * What a registry row holds about shared data. Upgrade 0010_app_shared_data adds
 * the first two columns, 0013_app_groups the third, and 0014_app_group_files the last.
 */
const SHARED_REGISTRY_COLUMNS = [
  "shared_tables_json",
  "shared_files_enabled",
  "group_tables_json",
  "group_files_enabled",
];

/** The columns of a registry row that list shared tables, each table with the ID of its data. */
const SHARED_TABLE_LISTS = ["shared_tables_json", "group_tables_json"] as const;
type SharedTableList = (typeof SHARED_TABLE_LISTS)[number];

/**
 * The registry column that names a shared table. Tables with groups have one of
 * their own, so code that serves the entries of all users never learns of them.
 */
function registryOf(table: Pick<AppSharedTable, "in">): SharedTableList {
  return table.in === "groups" ? "group_tables_json" : "shared_tables_json";
}

/**
 * The ID of the data in each shared table of an app: from the registry entry, else
 * from the record of kept data, else a new one. A table of theirs without an ID
 * is from before the IDs.
 */
async function dataIdsOf(
  db: Kysely<DdlDb>,
  appId: string,
  list: SharedTableList,
): Promise<(table: string) => string> {
  const known = new Map<string, string>();
  for (const registry of [CLOUD_TABLES.retainedAppData, CLOUD_TABLES.appSyncableNamespaces]) {
    if (!(await platformTableExists(db, registry))) continue;
    for (const { name, data } of (await sharedTablesIn(db, registry, appId, list)) ?? []) {
      known.set(name, data ?? FIRST_DATA_ID);
    }
  }
  return (table) => known.get(table) ?? randomUUID();
}

/** Give the kept data of an app new IDs, before its tables go. */
async function renewDataIds(db: Kysely<DdlDb>, appId: string): Promise<void> {
  const held = await sharedRegistryColumns(db);
  for (const list of SHARED_TABLE_LISTS) {
    if (!held.includes(list)) continue;
    const tables = await sharedTablesIn(db, CLOUD_TABLES.retainedAppData, appId, list);
    if (tables === null) continue;
    await db
      .updateTable(CLOUD_TABLES.retainedAppData)
      .set({ [list]: JSON.stringify(tables.map((table) => ({ ...table, data: randomUUID() }))) })
      .where("app_id", "=", appId)
      .execute();
  }
}

async function sharedTablesIn(
  db: Kysely<DdlDb>,
  registry: string,
  appId: string,
  list: SharedTableList,
): Promise<AppSyncableTableInfo[] | null> {
  const row = await db
    .selectFrom(registry)
    .select(list)
    .where("app_id", "=", appId)
    .executeTakeFirst();
  const json = row?.[list];
  return typeof json === "string" ? (JSON.parse(json) as AppSyncableTableInfo[]) : null;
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
  /**
   * Rows not soft-deleted, every user together: the tables of the record, and
   * every other table that the deletion drops.
   */
  tables: Array<{ name: string; rowCount: number; shared?: true; groups?: true }>;
  totalRows: number;
  /** From the reserved file-records table. Null when the app keeps no files. */
  files: { count: number; totalBytes: number } | null;
  /**
   * The files that all users of the app keep together, without uploads that the
   * app never confirmed. Null when no version of the app kept such files, and when
   * only groups have files.
   */
  sharedFiles: { count: number; totalBytes: number } | null;
  /** The same for the files in all groups together. Null when no group has a file. */
  groupFiles: { count: number; totalBytes: number } | null;
}

/**
 * Read one app's kept cloud data and count it. Null when the cloud keeps no
 * data for the app. A table that the record names and the cloud lacks counts as
 * zero, so a half-finished earlier deletion still previews.
 */
export async function countRetainedAppDataDsql(
  opts: DsqlDdlOptions,
  appId: string,
): Promise<AppDataCountsDsql | null> {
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
      const appTables = await readAppTables(db);
      const present = new Set(appTables.map((t) => t.name));
      const tables: AppDataCountsDsql["tables"] = [];
      const rowsOf = async (stored: string): Promise<number> => {
        if (!present.has(cloudAppTableName(appId, stored))) return 0;
        const c = await db
          .selectFrom(cloudAppTable(appId, stored))
          .select((eb) => eb.fn.countAll<string>().as("n"))
          .where("deleted_at", "is", null)
          .executeTakeFirst();
        return Number(c?.n ?? 0);
      };
      for (const t of retained.tables) {
        if (t.name === FILE_RECORDS_TABLE) continue;
        tables.push({ name: t.name, rowCount: await rowsOf(t.name) });
      }
      // The record holds the last manifest's personal tables. The deletion also
      // drops the shared ones and each table that only an earlier version
      // declared, and takes every file of the app, so all of these count, too.
      const pgRole = appPgRole(opts.stackPrefix, appId);
      const ofApp = cloudAppTableName(appId, "").length;
      const setPrefix = sharedTableStoredAs("");
      const groupPrefix = sharedTableStoredAs("", "groups");
      const declared = new Set(retained.tables.map((t) => t.name));
      for (const { name, writers } of appTables) {
        const stored = name.slice(ofApp);
        if (!writers.includes(pgRole) || declared.has(stored)) continue;
        if (stored.startsWith(setPrefix)) {
          const shared = stored.slice(setPrefix.length);
          tables.push({ name: shared, rowCount: await rowsOf(stored), shared: true });
        } else if (stored.startsWith(groupPrefix)) {
          const grouped = stored.slice(groupPrefix.length);
          tables.push({ name: grouped, rowCount: await rowsOf(stored), groups: true });
        } else if (!stored.startsWith("_starkeep_")) {
          tables.push({ name: stored, rowCount: await rowsOf(stored) });
        }
      }
      let files = retained.filesEnabled ? { count: 0, totalBytes: 0 } : null;
      if (present.has(cloudAppTableName(appId, FILE_RECORDS_TABLE))) {
        const f = await db
          .selectFrom(cloudAppTable(appId, FILE_RECORDS_TABLE))
          .select([
            (eb) => eb.fn.countAll<string>().as("n"),
            sql<string>`coalesce(sum(size_bytes), 0)`.as("bytes"),
          ])
          .where("deleted_at", "is", null)
          .executeTakeFirst();
        const count = Number(f?.n ?? 0);
        if (files || count > 0) files = { count, totalBytes: Number(f?.bytes ?? 0) };
      }
      let sharedFiles: AppDataCountsDsql["sharedFiles"] = null;
      let groupFiles: AppDataCountsDsql["groupFiles"] = null;
      if (present.has(cloudAppTableName(appId, SHARED_FILES_TABLE))) {
        // One table holds both kinds. The owner of a row is the set of all users, or
        // a group.
        const ofGroup = sql<boolean>`${sql.ref(OWNER_COLUMN)} <> ${sql.lit(EVERYONE_SET_ID)}`;
        const kinds = await db
          .selectFrom(cloudAppTable(appId, SHARED_FILES_TABLE))
          .select([
            ofGroup.as("of_group"),
            (eb) => eb.fn.countAll<string>().as("n"),
            sql<string>`sum(size_bytes)`.as("bytes"),
          ])
          .where("kept_at", "is not", null)
          .groupBy(ofGroup)
          .execute();
        for (const { of_group, n, bytes } of kinds) {
          const files = { count: Number(n), totalBytes: Number(bytes) };
          if (of_group === true) groupFiles = files;
          else sharedFiles = files;
        }
        if (groupFiles === null) sharedFiles ??= { count: 0, totalBytes: 0 };
      }
      return {
        retained,
        tables,
        totalRows: tables.reduce((sum, t) => sum + t.rowCount, 0),
        files,
        sharedFiles,
        groupFiles,
      };
    } finally {
      await db.destroy().catch(() => {});
    }
  });
}

/** Every app's tables. Throws while some of them may sit elsewhere. */
async function readAppTables(db: Kysely<DdlDb>) {
  await requireAppDataMoved(kyselyRunner(db as never));
  const { rows } = await sql.raw<Record<string, unknown>>(APP_TABLES_SQL).execute(db);
  return cloudAppTablesFrom(rows);
}

async function pgRoleExists(db: Kysely<DdlDb>, pgRole: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${pgRole}) AS exists
  `.execute(db);
  return found.rows[0]?.exists === true;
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
  if (!(await mappingExists(db, opts, appId))) return;
  const pgRole = appPgRole(opts.stackPrefix, appId);
  await sql.raw(`AWS IAM REVOKE "${pgRole}" FROM '${appRoleArn(opts, appId)}'`).execute(db);
}
