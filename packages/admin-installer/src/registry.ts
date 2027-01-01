/**
 * Cloud install registry — durable per-step ledger and app registry in DSQL.
 *
 * Mirrors the local installer's platform_app_install_steps / platform_app_registry
 * (see ./local/registry.ts) in `platform.app_install_steps` and
 * `platform.app_registry` on the DSQL cluster. The orchestrator uses this to
 * skip already-completed steps on retry and to record which apps are installed
 * so admin-web can answer "which cloud apps are installed?" without probing
 * AWS resources.
 *
 * Auth model: registry writes use a DbConnect (non-admin) token authenticated
 * as the `${stackPrefix}_installer` PG role, mapped from the admin-app IAM
 * role (the federated entry point — same identity the human admin used to
 * start the install). The mapping is set up at schema-init time by
 * dsql-schema-init.ts. The orchestrator passes admin-app credentials through
 * to createDsqlRegistry; no manager role-chain is involved here.
 */

import {
  APP_DATA_SCHEMA,
  CLOUD_TABLES,
  cloudAppTable,
  cloudAppTableName,
  pgColumnType,
  sharedTableStoredAs,
} from "@starkeep/protocol-primitives";
import type { StoredTable } from "@starkeep/admin-manifest/table-changes";
import type pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";

// Row types are validated by the live DSQL schema at runtime; the dynamic
// record shape keeps the query builder usable across the common_data.* tables.
type RegistryDb = Record<string, Record<string, unknown>>;
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import type { AppManifest } from "@starkeep/admin-manifest";
import type { SourceCommit } from "./deployed-source";
import type { AddressChoice } from "./own-address-sync";
import {
  APP_TABLES_SQL,
  TABLE_COUNT_SQL,
  cloudAppTablesFrom,
  numberedFields,
  type CloudTableState,
} from "./cloud-app-tables";
import { createDsqlPool } from "./dsql-pool";
import { storedTables } from "./stored-tables";
import { kyselyRunner } from "./dsql-migrations/runner";
import {
  CloudDatabaseBehindError,
  readCloudLedger,
  requireAppDataMoved,
} from "./dsql-migrations/state";
import { installerPgUser } from "./dsql-schema-init";
import { isRetryableDsqlConflict, isTransientConnectionError } from "./retry-on-access-denied";

export type Operation = "install" | "uninstall";
export type StepStatus = "pending" | "done" | "failed";

export interface RegistryOptions {
  hostname: string;
  region: string;
  stackPrefix: string;
  credentials: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
}

/**
 * What an operator installs of an app in the cloud. Every install creates the
 * app's data side (role, schema, grants, namespace), which the desktop's sync
 * uses too; a surface adds its own parts on top.
 *
 * - `web`: the cloud web app, the exec role, the bundle and the compute stack.
 * - `mobile`: the mobile app, its Android identity and its sign-in callback.
 */
export type AppSurface = "web" | "mobile";

export interface InstalledApp {
  appId: string;
  version: string;
  name: string | null;
  installedAt: string;
  updatedAt: string;
  /** Whether the cloud web app is installed. */
  webApp: boolean;
  /** Whether the mobile app is installed; the broker admits its keys only then. */
  mobileApp: boolean;
  /** The cloud operator's address choice, or null for the deployment's default. */
  addressChoice: AddressChoice | null;
  /** The own address the web app answers on, or null on the shared address. */
  ownAddress: string | null;
  /**
   * Set when the web app is only a public site, with no pages under
   * `/apps/<appId>/`; such an app answers on the shared address (SITES-039).
   */
  siteOnly?: true;
}

/** An app's address as the registry records it (`own-address-sync.ts`). */
export interface RecordedAddress {
  choice: AddressChoice | null;
  ownAddress: string | null;
  /** Set when the web app is only a public site (SITES-039). */
  siteOnly?: true;
  /** Set when the web app is installed, so it answers on an address already. */
  webApp?: true;
}

/**
 * One installed web app as the edge's address map needs it
 * (`edge-address-map.ts`): its address, and the time of its last move in
 * seconds since the epoch, or null for none.
 */
export interface OwnAddressRow {
  appId: string;
  ownAddress: string | null;
  /** Set when the web app is only a public site (SITES-039). */
  siteOnly?: true;
  movedAt: number | null;
}

export interface Registry {
  recordStep(
    appId: string,
    operation: Operation,
    step: string,
    status: StepStatus,
    error?: string,
  ): Promise<void>;
  getCompletedSteps(appId: string, operation: Operation): Promise<Set<string>>;
  /**
   * Record the app as installed, with `surfaces` added to whatever it already
   * had. Installing the mobile app writes its Android identity in the same
   * transaction as `mobile_app`, so the two always agree: the broker reads the
   * identity, and admin-web and the CLI read the column.
   *
   * `webSourceHash` is the fingerprint of the code a web install deployed
   * (see `sourceFingerprint`). A web install records it, null when Admin
   * cannot tell; an install without the web app leaves the recorded
   * fingerprint alone.
   *
   * `source` is the commit of the repository the install built from
   * (`deployed-source.ts`). Every install records it, whatever its surfaces,
   * because the data side deploys the manifest's tables too.
   */
  registerApp(
    manifest: AppManifest,
    appId: string,
    surfaces: readonly AppSurface[],
    webSourceHash?: string | null,
    source?: SourceCommit | null,
    /** The page of the app's public links. Left out, the stored page stays. */
    publicLinkPage?: string,
  ): Promise<void>;
  /**
   * The commit the app's last install recorded, or null when the app has no
   * row or its last install recorded none.
   */
  deployedSource(appId: string): Promise<SourceCommit | null>;
  /**
   * Clear `surfaces` from the app's row and remove their registry parts: the
   * mobile app's Android identity. The row and the data side stay.
   */
  removeSurfaces(appId: string, surfaces: readonly AppSurface[]): Promise<void>;
  /**
   * Forget the app's step ledgers, or one operation's alone, so the next
   * install or uninstall runs every step. Removing the web app clears both: the
   * install ledger otherwise says its one-shot steps are done.
   */
  clearSteps(appId: string, operation?: "install" | "uninstall"): Promise<void>;
  deleteAppRegistryEntry(appId: string): Promise<void>;
  listInstalledApps(): Promise<InstalledApp[]>;
  /**
   * The app's recorded address, or null when the app has no row. A cluster
   * whose schema predates the address columns reads as the default choice on
   * the shared address.
   */
  recordedAddress(appId: string): Promise<RecordedAddress | null>;
  /** Store the cloud operator's address choice; null returns to the default. */
  recordAddressChoice(appId: string, choice: AddressChoice | null): Promise<void>;
  /**
   * Store the own address the app answers on now; null for the shared
   * address. With `movedAt`, a change of the address also records the move's
   * time, which opens the old address's drain window (APP-LIFE-293). A first
   * address is no move, so its caller passes none.
   */
  recordOwnAddress(appId: string, ownAddress: string | null, movedAt?: Date): Promise<void>;
  /**
   * Store the address the platform's sync decided, only while the row still
   * holds the choice and the address the sync read, and record the move's
   * time when the address changes. False when the row changed meanwhile, as
   * after a concurrent move, or is gone; the sync then decides again.
   */
  recordSyncedAddress(
    appId: string,
    read: { choice: AddressChoice | null; ownAddress: string | null },
    ownAddress: string | null,
    movedAt: Date,
  ): Promise<boolean>;
  /**
   * Keep a move's time that the edge still knows from before the registry
   * held it (STA-409), unless the row already holds a later one.
   */
  recordCarriedMove(appId: string, movedAt: Date): Promise<void>;
  /**
   * Every installed web app's address and last move, for the edge's address
   * map. A cluster whose schema predates the move column reads as no moves.
   */
  ownAddressRows(): Promise<OwnAddressRow[]>;
  /**
   * The manifest the app was last installed with, or null when the app has no
   * row or its row predates the stored manifest.
   */
  storedManifest(appId: string): Promise<AppManifest | null>;
  /**
   * Data that cloud uninstalls kept, one entry per app with no install.
   * An uninstall reads it first, so a cluster that predates the table refuses
   * the uninstall before anything changes.
   */
  listRetainedAppData(): Promise<RetainedAppDataEntry[]>;
  /** What an install checks before its first change (`appTablesRefusal`). */
  cloudTables(): Promise<CloudTableState>;
  /**
   * The tables that the cloud has of an app, also of kept data, which the app's
   * new version must be able to follow. Empty for an app that it never had.
   */
  storedTables(appId: string): Promise<StoredTable[]>;
  close(): Promise<void>;
}

export { CloudDatabaseBehindError };

/** One app's data that a cloud uninstall kept. */
export interface RetainedAppDataEntry {
  appId: string;
  name: string;
  retainedAt: string;
}

function addressChoiceOf(value: string | null | undefined): AddressChoice | null {
  return value === "own" || value === "shared" ? value : null;
}

/**
 * `{ siteOnly: true }` for a row whose web app is only a public site, read
 * from the stored manifest. A row that predates the stored manifest reads as
 * an app with pages, as admin-web's card does.
 */
function siteOnlyOf(row: {
  web_app?: boolean | null;
  manifest?: string | AppManifest | null;
}): { siteOnly: true } | Record<string, never> {
  if (row.web_app !== true || !row.manifest) return {};
  const manifest =
    typeof row.manifest === "string" ? (JSON.parse(row.manifest) as AppManifest) : row.manifest;
  return manifest.infraRequirements?.compute?.enabled === false ? { siteOnly: true } : {};
}

/**
 * The move column's new value: `movedAt` when the row's address changes to
 * `ownAddress`, else the time it holds.
 */
function movedAtIfChanged(ownAddress: string | null, movedAt: Date) {
  return sql`CASE WHEN own_address IS DISTINCT FROM ${ownAddress} THEN ${movedAt}::timestamptz ELSE own_address_moved_at END`;
}

/** A stored time in whole seconds since the epoch, or null. */
function secondsOf(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = (value instanceof Date ? value : new Date(value)).getTime();
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/** A one-connection pool on the cloud database as the installer. The caller ends it. */
export async function openInstallerPool(opts: RegistryOptions): Promise<pg.Pool> {
  const signer = new DsqlSigner({
    hostname: opts.hostname,
    region: opts.region,
    credentials: opts.credentials,
  });
  const token = await signer.getDbConnectAuthToken();
  return createDsqlPool(
    {
      host: opts.hostname,
      port: 5432,
      database: "postgres",
      user: installerPgUser(opts.stackPrefix),
      password: token,
      ssl: { rejectUnauthorized: true },
      max: 1,
    },
    { label: opts.hostname },
  );
}

export function createDsqlRegistry(opts: RegistryOptions): Registry {
  let dbPromise: Promise<Kysely<RegistryDb>> | null = null;

  // DSQL DbConnect tokens are valid for 15 minutes. An install run can easily
  // exceed that (Pulumi up alone is multi-minute, and resume-on-failure may
  // span longer). We open the connection lazily on first use, and on a
  // SQLSTATE 28P01 (auth failed — typically expired token), tear down and
  // reopen. Since the orchestrator writes infrequently per step, the simpler
  // path is to make every call self-healing.
  async function open(): Promise<Kysely<RegistryDb>> {
    return new Kysely({
      dialect: new PostgresDialect({ pool: await openInstallerPool(opts) }),
    });
  }

  async function db(): Promise<Kysely<RegistryDb>> {
    if (!dbPromise) dbPromise = open();
    return dbPromise;
  }

  async function withRetry<T>(fn: (db: Kysely<RegistryDb>) => Promise<T>): Promise<T> {
    const maxAttempts = 6;
    let delay = 500;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await fn(await db());
      } catch (err) {
        // 28P01 = invalid_password / 28000 = invalid auth (typical when the DSQL
        // DbConnect token has expired mid-run) — reopen with a fresh token. A
        // dropped socket (transient) also needs a reopen. DSQL OCC conflicts
        // (OC*, "updated by another transaction") are catalog-contention on the
        // *healthy* connection — e.g. a step's CREATE INDEX ASYNC still settling
        // when the next ledger write lands — so retry on the same connection.
        // All registry ops are reads or idempotent upserts, so replay is safe.
        const code = (err as { code?: string } | null)?.code;
        // 42P01 = undefined_table.
        if (code === "42P01") throw new CloudDatabaseBehindError({ cause: err });
        const authExpired = code === "28P01" || code === "28000";
        const socketDropped = isTransientConnectionError(err);
        const occConflict = isRetryableDsqlConflict(err);
        if (attempt >= maxAttempts || !(authExpired || socketDropped || occConflict)) {
          throw err;
        }
        if (authExpired || socketDropped) {
          const stale = dbPromise;
          dbPromise = null;
          if (stale) await stale.then((k) => k.destroy()).catch(() => {});
        }
        if (socketDropped || occConflict) {
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 5_000);
        }
      }
    }
    throw new Error("unreachable: registry withRetry");
  }

  return {
    async recordStep(appId, operation, step, status, error) {
      await withRetry(async (k) => {
        await k
          .insertInto(CLOUD_TABLES.appInstallSteps)
          .values({
            app_id: appId,
            operation,
            step,
            status,
            error: error ?? null,
            updated_at: sql`now()`,
          })
          .onConflict((oc) =>
            oc.columns(["app_id", "operation", "step"]).doUpdateSet((eb) => ({
              status: eb.ref("excluded.status"),
              error: eb.ref("excluded.error"),
              updated_at: sql`now()`,
            })),
          )
          .execute();
      });
    },

    async getCompletedSteps(appId, operation) {
      return await withRetry(async (k) => {
        const rows = await k
          .selectFrom(CLOUD_TABLES.appInstallSteps)
          .select("step")
          .where("app_id", "=", appId)
          .where("operation", "=", operation)
          .where("status", "=", "done")
          .execute();
        return new Set(rows.map((r) => r.step as string));
      });
    },

    async registerApp(
      manifest,
      appId,
      surfaces,
      webSourceHash = null,
      source = null,
      publicLinkPage,
    ) {
      const web = surfaces.includes("web");
      const { compute, publicSite } = manifest.infraRequirements;
      const offersWeb = compute.enabled || publicSite !== undefined;
      const android = manifest.mobile?.android;
      const mobile = surfaces.includes("mobile");
      if (mobile && !android) throw new Error(`${appId}'s manifest declares no mobile build`);
      await withRetry(async (k) => {
        await k.transaction().execute(async (trx) => {
          await trx
            .insertInto(CLOUD_TABLES.appRegistry)
            .values({
              app_id: appId,
              version: manifest.version,
              name: manifest.name ?? null,
              web_app: web,
              mobile_app: mobile,
              manifest: JSON.stringify(manifest),
              web_source_hash: web ? webSourceHash : null,
              source_commit: source?.commit ?? null,
              source_dirty: source ? source.dirty : null,
            })
            .onConflict((oc) =>
              oc.column("app_id").doUpdateSet((eb) => ({
                version: eb.ref("excluded.version"),
                name: eb.ref("excluded.name"),
                manifest: eb.ref("excluded.manifest"),
                source_commit: eb.ref("excluded.source_commit"),
                source_dirty: eb.ref("excluded.source_dirty"),
                updated_at: sql`now()`,
                // Installing a surface never removes another one. Only a
                // web install deploys the folder's code. A manifest that no
                // longer offers a web app leaves none installed.
                ...(web
                  ? { web_app: true, web_source_hash: eb.ref("excluded.web_source_hash") }
                  : offersWeb
                    ? {}
                    : { web_app: false, web_source_hash: null }),
                // A manifest that no longer ships a mobile build leaves no
                // mobile app installed.
                ...(mobile ? { mobile_app: true } : android ? {} : { mobile_app: false }),
              })),
            )
            .execute();
          if (publicLinkPage !== undefined) {
            await trx
              .insertInto(CLOUD_TABLES.publicLinkPages)
              .values({ app_id: appId, page: publicLinkPage })
              .onConflict((oc) => oc.column("app_id").doUpdateSet({ page: publicLinkPage }))
              .execute();
          }
          // The app's Android build, which a mobile key attests against. A
          // reinstall whose manifest drops the build drops the row, so no key
          // can register for a build the app no longer ships.
          if (mobile && android) {
            await trx
              .insertInto(CLOUD_TABLES.appMobileIdentities)
              .values({
                app_id: appId,
                android_package: android.package,
                android_cert_digests: JSON.stringify(android.signingCertSha256),
                callback_scheme: android.callbackScheme,
              })
              .onConflict((oc) =>
                oc.column("app_id").doUpdateSet((eb) => ({
                  android_package: eb.ref("excluded.android_package"),
                  android_cert_digests: eb.ref("excluded.android_cert_digests"),
                  callback_scheme: eb.ref("excluded.callback_scheme"),
                })),
              )
              .execute();
          } else if (!android) {
            await trx
              .deleteFrom(CLOUD_TABLES.appMobileIdentities)
              .where("app_id", "=", appId)
              .execute();
          }
        });
      });
    },

    async removeSurfaces(appId, surfaces) {
      const web = surfaces.includes("web");
      const mobile = surfaces.includes("mobile");
      await withRetry(async (k) => {
        await k.transaction().execute(async (trx) => {
          await trx
            .updateTable(CLOUD_TABLES.appRegistry)
            .set({
              ...(web ? { web_app: false } : {}),
              ...(mobile ? { mobile_app: false } : {}),
              updated_at: sql`now()`,
            })
            .where("app_id", "=", appId)
            .execute();
          if (mobile) {
            await trx
              .deleteFrom(CLOUD_TABLES.appMobileIdentities)
              .where("app_id", "=", appId)
              .execute();
          }
        });
      });
    },

    async clearSteps(appId, operation) {
      await withRetry(async (k) => {
        let steps = k.deleteFrom(CLOUD_TABLES.appInstallSteps).where("app_id", "=", appId);
        if (operation) steps = steps.where("operation", "=", operation);
        await steps.execute();
      });
    },

    async listInstalledApps() {
      return await withRetry(async (k) => {
        // Every column, so a cluster whose schema predates a column still lists.
        const rows = (await k
          .selectFrom(CLOUD_TABLES.appRegistry)
          .selectAll()
          .orderBy("installed_at", "asc")
          .execute()) as unknown as Array<{
          app_id: string;
          version: string;
          name: string | null;
          installed_at: Date | string;
          updated_at: Date | string;
          web_app: boolean | null;
          mobile_app: boolean | null;
          address_choice?: string | null;
          own_address?: string | null;
          manifest?: string | null;
        }>;
        return rows.map((r) => ({
          appId: r.app_id,
          version: r.version,
          name: r.name,
          installedAt:
            r.installed_at instanceof Date ? r.installed_at.toISOString() : r.installed_at,
          updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at,
          webApp: r.web_app === true,
          mobileApp: r.mobile_app === true,
          addressChoice: addressChoiceOf(r.address_choice),
          ownAddress: r.own_address ?? null,
          ...siteOnlyOf(r),
        }));
      });
    },

    async recordedAddress(appId) {
      return await withRetry(async (k) => {
        const row = (await k
          .selectFrom(CLOUD_TABLES.appRegistry)
          .selectAll()
          .where("app_id", "=", appId)
          .executeTakeFirst()) as
          | {
              address_choice?: string | null;
              own_address?: string | null;
              web_app?: boolean | null;
              manifest?: string | null;
            }
          | undefined;
        if (!row) return null;
        return {
          choice: addressChoiceOf(row.address_choice),
          ownAddress: row.own_address ?? null,
          ...siteOnlyOf(row),
          ...(row.web_app === true ? { webApp: true as const } : {}),
        };
      });
    },

    async recordAddressChoice(appId, choice) {
      await withRetry(async (k) => {
        await k
          .updateTable(CLOUD_TABLES.appRegistry)
          .set({ address_choice: choice, updated_at: sql`now()` })
          .where("app_id", "=", appId)
          .execute();
      });
    },

    async recordOwnAddress(appId, ownAddress, movedAt) {
      await withRetry(async (k) => {
        await k
          .updateTable(CLOUD_TABLES.appRegistry)
          .set({
            own_address: ownAddress,
            updated_at: sql`now()`,
            ...(movedAt ? { own_address_moved_at: movedAtIfChanged(ownAddress, movedAt) } : {}),
          })
          .where("app_id", "=", appId)
          .execute();
      });
    },

    async recordSyncedAddress(appId, read, ownAddress, movedAt) {
      return await withRetry(async (k) => {
        const result = await k
          .updateTable(CLOUD_TABLES.appRegistry)
          .set({
            own_address: ownAddress,
            updated_at: sql`now()`,
            own_address_moved_at: movedAtIfChanged(ownAddress, movedAt),
          })
          .where("app_id", "=", appId)
          .where(sql<boolean>`address_choice IS NOT DISTINCT FROM ${read.choice}`)
          .where(sql<boolean>`own_address IS NOT DISTINCT FROM ${read.ownAddress}`)
          .executeTakeFirst();
        return Number(result.numUpdatedRows) > 0;
      });
    },

    async recordCarriedMove(appId, movedAt) {
      await withRetry(async (k) => {
        await k
          .updateTable(CLOUD_TABLES.appRegistry)
          .set({ own_address_moved_at: movedAt })
          .where("app_id", "=", appId)
          .where((eb) =>
            eb.or([
              eb("own_address_moved_at", "is", null),
              eb("own_address_moved_at", "<", movedAt),
            ]),
          )
          .execute();
      });
    },

    async ownAddressRows() {
      return await withRetry(async (k) => {
        // Every column, so a cluster whose schema predates the move column
        // still lists.
        const rows = (await k
          .selectFrom(CLOUD_TABLES.appRegistry)
          .selectAll()
          .where("web_app", "=", true)
          .orderBy("app_id", "asc")
          .execute()) as unknown as Array<{
          app_id: string;
          own_address?: string | null;
          own_address_moved_at?: Date | string | null;
          web_app?: boolean | null;
          manifest?: string | null;
        }>;
        return rows.map((r) => ({
          appId: r.app_id,
          ownAddress: r.own_address ?? null,
          ...siteOnlyOf(r),
          movedAt: secondsOf(r.own_address_moved_at),
        }));
      });
    },

    async deployedSource(appId) {
      return await withRetry(async (k) => {
        // Every column, so a cluster whose schema predates the source columns
        // reads as "no record" rather than failing.
        const row = (await k
          .selectFrom(CLOUD_TABLES.appRegistry)
          .selectAll()
          .where("app_id", "=", appId)
          .executeTakeFirst()) as
          | { source_commit?: string | null; source_dirty?: boolean | null }
          | undefined;
        if (!row?.source_commit) return null;
        return { commit: row.source_commit, dirty: row.source_dirty === true, branch: null };
      });
    },

    async storedManifest(appId) {
      return await withRetry(async (k) => {
        const row = (await k
          .selectFrom(CLOUD_TABLES.appRegistry)
          .select("manifest")
          .where("app_id", "=", appId)
          .executeTakeFirst()) as { manifest: string | null } | undefined;
        return row?.manifest ? (JSON.parse(row.manifest) as AppManifest) : null;
      });
    },

    async listRetainedAppData() {
      return await withRetry(async (k) => {
        const rows = await k
          .selectFrom(CLOUD_TABLES.retainedAppData)
          .select(["app_id", "name", "retained_at"])
          .orderBy("retained_at", "asc")
          .execute();
        return rows.map((r) => ({
          appId: String(r.app_id),
          name: String(r.name),
          retainedAt: String(r.retained_at),
        }));
      });
    },

    async cloudTables() {
      return await withRetry(async (k) => {
        await requireAppDataMoved(kyselyRunner(k as never));
        const count = await sql.raw<{ n: number }>(TABLE_COUNT_SQL).execute(k);
        const tables = await sql.raw<Record<string, unknown>>(APP_TABLES_SQL).execute(k);
        const ids = await k
          .selectFrom(CLOUD_TABLES.appRegistry)
          .select("app_id")
          .union(k.selectFrom(CLOUD_TABLES.retainedAppData).select("app_id"))
          .execute();
        const ledger = (await readCloudLedger(kyselyRunner(k as never))) ?? [];
        return {
          upgrades: ledger.filter((row) => row.finishedAt !== null).map((row) => row.id),
          tableCount: Number(count.rows[0]!.n),
          appTables: cloudAppTablesFrom(tables.rows),
          appIds: ids.map((r) => String(r.app_id)),
        };
      });
    },

    async storedTables(appId) {
      return await withRetry(async (k) => {
        // Every column, because an older cloud lacks those for shared tables.
        const rowOf = (table: string) =>
          k.selectFrom(table).selectAll().where("app_id", "=", appId).executeTakeFirst();
        const row =
          (await rowOf(CLOUD_TABLES.appSyncableNamespaces)) ??
          (await rowOf(CLOUD_TABLES.retainedAppData));
        if (!row) return [];
        const columns = await k
          .selectFrom("information_schema.columns")
          .select(["table_name", "column_name", "data_type"])
          .where("table_schema", "=", APP_DATA_SCHEMA)
          .where("table_name", "like", `${cloudAppTableName(appId, "")}%`)
          .execute();
        const stored = storedTables(
          [row["tables_json"], row["shared_tables_json"], row["group_tables_json"]],
          ({ name, changeBy, in: belongsTo }) => {
            const stored = changeBy === undefined ? name : sharedTableStoredAs(name, belongsTo);
            return new Map(
              columns
                .filter((c) => c["table_name"] === cloudAppTableName(appId, stored))
                .map((c) => [String(c["column_name"]), String(c["data_type"])]),
            );
          },
          // information_schema writes the type out in full.
          (type) => (type === "timestamp" ? "timestamp without time zone" : pgColumnType(type)),
        );
        const numbered = await numberedFields(k, appId);
        const described: StoredTable[] = [];
        for (const table of stored) described.push(await withNumbers(k, appId, table, numbered));
        return described;
      });
    },

    async deleteAppRegistryEntry(appId) {
      await withRetry(async (k) => {
        await k.deleteFrom(CLOUD_TABLES.appRegistry).where("app_id", "=", appId).execute();
        await k.deleteFrom(CLOUD_TABLES.appMobileIdentities).where("app_id", "=", appId).execute();
        await k.deleteFrom(CLOUD_TABLES.appInstallSteps).where("app_id", "=", appId).execute();
      });
    },

    async close() {
      if (!dbPromise) return;
      const k = await dbPromise.catch(() => null);
      dbPromise = null;
      if (k) await k.destroy().catch(() => {});
    },
  };
}

/**
 * A shared table with what an update asks about its numbers: the fields with the
 * index, and the whole numbers that the app no longer declares and no entry has.
 */
async function withNumbers(
  db: Kysely<RegistryDb>,
  appId: string,
  table: StoredTable,
  numbered: ReadonlyMap<string, string[]>,
): Promise<StoredTable> {
  if (!table.shared) return table;
  const stored = sharedTableStoredAs(table.name, table.groups ? "groups" : undefined);
  const kept: NonNullable<StoredTable["kept"]>[number][] = [];
  for (const field of table.kept ?? []) {
    const isInteger = field.types.includes("integer");
    const used =
      !isInteger ||
      (await db
        .selectFrom(cloudAppTable(appId, stored))
        .select(field.name)
        .where(field.name, "is not", null)
        .limit(1)
        .executeTakeFirst()) !== undefined;
    kept.push(used ? field : { ...field, empty: true });
  }
  return { ...table, kept, numbered: numbered.get(cloudAppTableName(appId, stored)) ?? [] };
}
