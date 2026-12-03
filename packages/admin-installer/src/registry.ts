/**
 * Cloud install registry — durable per-step ledger and app registry in DSQL.
 *
 * Mirrors the local installer's shared_app_install_steps / shared_app_registry
 * (see ./local/registry.ts) in `shared.app_install_steps` and
 * `shared.app_registry` on the DSQL cluster. The orchestrator uses this to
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

import { Kysely, PostgresDialect, sql } from "kysely";

// Row types are validated by the live DSQL schema at runtime; the dynamic
// record shape keeps the query builder usable across the shared.* tables.
type RegistryDb = Record<string, Record<string, unknown>>;
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import type { AppManifest } from "@starkeep/admin-manifest";
import type { SourceCommit } from "./deployed-source";
import type { AddressChoice } from "./own-address-sync";
import { createDsqlPool } from "./dsql-pool";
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
  /** The host of the app's own CloudFront distribution, serving or kept, or null. */
  ownDistribution: string | null;
}

/** An app's address as the registry records it (`own-address-sync.ts`). */
export interface RecordedAddress {
  choice: AddressChoice | null;
  ownAddress: string | null;
  /** Set when the web app is only a public site (SITES-039). */
  siteOnly?: true;
  /** The host of the app's own CloudFront distribution, serving or kept, or null. */
  ownDistribution: string | null;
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
  /** Store the own address the app answers on now; null for the shared address. */
  recordOwnAddress(appId: string, ownAddress: string | null): Promise<void>;
  /**
   * Record the host of the app's own CloudFront distribution, or null once
   * its address stack is gone (STA-95 PR 6).
   */
  recordOwnDistribution(appId: string, host: string | null): Promise<void>;
  /**
   * The manifest the app was last installed with, or null when the app has no
   * row or its row predates the stored manifest.
   */
  storedManifest(appId: string): Promise<AppManifest | null>;
  /**
   * Data that cloud uninstalls kept, one entry per app with no install.
   * Throws {@link RetainedDataTableMissingError} on a cluster whose shared
   * schema predates the table, so an uninstall can refuse before it changes
   * anything.
   */
  listRetainedAppData(): Promise<RetainedAppDataEntry[]>;
  close(): Promise<void>;
}

/**
 * The cluster's registry has no `source_commit` column, because the cloud
 * data server was last deployed from older code. Redeploying it adds the
 * column.
 */
export class SourceColumnsMissingError extends Error {
  constructor() {
    super(
      "This cloud's app registry has no source_commit column, because the cloud data server " +
        "runs older code than this checkout. Redeploy the cloud data server first " +
        "(`starkeep update --platform --cloud`, or Redeploy in admin-web's cloud setup), then install again.",
    );
    this.name = "SourceColumnsMissingError";
  }
}

/** One app's data that a cloud uninstall kept. */
export interface RetainedAppDataEntry {
  appId: string;
  name: string;
  retainedAt: string;
}

/**
 * The cluster has no `shared.retained_app_data`, because its shared schema
 * predates it. Redeploying the cloud data server creates it.
 */
export class RetainedDataTableMissingError extends Error {
  constructor() {
    super(
      "This cloud's database has no shared.retained_app_data table, so an uninstall could not " +
        "record the data it keeps. Redeploy the cloud data server (cli:install-cloud-data-server), " +
        "which creates the table, then run the uninstall again.",
    );
    this.name = "RetainedDataTableMissingError";
  }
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

export function createDsqlRegistry(opts: RegistryOptions): Registry {
  const pgUser = installerPgUser(opts.stackPrefix);
  let dbPromise: Promise<Kysely<RegistryDb>> | null = null;

  // DSQL DbConnect tokens are valid for 15 minutes. An install run can easily
  // exceed that (Pulumi up alone is multi-minute, and resume-on-failure may
  // span longer). We open the connection lazily on first use, and on a
  // SQLSTATE 28P01 (auth failed — typically expired token), tear down and
  // reopen. Since the orchestrator writes infrequently per step, the simpler
  // path is to make every call self-healing.
  async function open(): Promise<Kysely<RegistryDb>> {
    const signer = new DsqlSigner({
      hostname: opts.hostname,
      region: opts.region,
      credentials: opts.credentials,
    });
    const token = await signer.getDbConnectAuthToken();
    const pool = createDsqlPool(
      {
        host: opts.hostname,
        port: 5432,
        database: "postgres",
        user: pgUser,
        password: token,
        ssl: { rejectUnauthorized: true },
        max: 1,
      },
      { label: opts.hostname },
    );
    return new Kysely({ dialect: new PostgresDialect({ pool }) });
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
          .insertInto("shared.app_install_steps")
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
          .selectFrom("shared.app_install_steps")
          .select("step")
          .where("app_id", "=", appId)
          .where("operation", "=", operation)
          .where("status", "=", "done")
          .execute();
        return new Set(rows.map((r) => r.step as string));
      });
    },

    async registerApp(manifest, appId, surfaces, webSourceHash = null, source = null) {
      const web = surfaces.includes("web");
      const { compute, publicSite } = manifest.infraRequirements;
      const offersWeb = compute.enabled || publicSite !== undefined;
      const android = manifest.mobile?.android;
      const mobile = surfaces.includes("mobile");
      if (mobile && !android) throw new Error(`${appId}'s manifest declares no mobile build`);
      try {
        await withRetry(async (k) => {
          await k.transaction().execute(async (trx) => {
            await trx
              .insertInto("shared.app_registry")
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
            // The app's Android build, which a mobile key attests against. A
            // reinstall whose manifest drops the build drops the row, so no key
            // can register for a build the app no longer ships.
            if (mobile && android) {
              await trx
                .insertInto("shared.app_mobile_identities")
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
                .deleteFrom("shared.app_mobile_identities")
                .where("app_id", "=", appId)
                .execute();
            }
          });
        });
      } catch (err) {
        // A cluster whose shared schema predates the source columns. The
        // cloud data server install adds them.
        if ((err as { code?: string }).code === "42703" && /source_/.test(String(err))) {
          throw new SourceColumnsMissingError();
        }
        throw err;
      }
    },

    async removeSurfaces(appId, surfaces) {
      const web = surfaces.includes("web");
      const mobile = surfaces.includes("mobile");
      await withRetry(async (k) => {
        await k.transaction().execute(async (trx) => {
          await trx
            .updateTable("shared.app_registry")
            .set({
              ...(web ? { web_app: false } : {}),
              ...(mobile ? { mobile_app: false } : {}),
              updated_at: sql`now()`,
            })
            .where("app_id", "=", appId)
            .execute();
          if (mobile) {
            await trx
              .deleteFrom("shared.app_mobile_identities")
              .where("app_id", "=", appId)
              .execute();
          }
        });
      });
    },

    async clearSteps(appId, operation) {
      await withRetry(async (k) => {
        let steps = k.deleteFrom("shared.app_install_steps").where("app_id", "=", appId);
        if (operation) steps = steps.where("operation", "=", operation);
        await steps.execute();
      });
    },

    async listInstalledApps() {
      return await withRetry(async (k) => {
        // Every column, so a cluster whose schema predates a column still lists.
        const rows = (await k
          .selectFrom("shared.app_registry")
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
          own_distribution?: string | null;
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
          ownDistribution: r.own_distribution ?? null,
        }));
      });
    },

    async recordedAddress(appId) {
      return await withRetry(async (k) => {
        const row = (await k
          .selectFrom("shared.app_registry")
          .selectAll()
          .where("app_id", "=", appId)
          .executeTakeFirst()) as
          | {
              address_choice?: string | null;
              own_address?: string | null;
              web_app?: boolean | null;
              manifest?: string | null;
              own_distribution?: string | null;
            }
          | undefined;
        if (!row) return null;
        return {
          choice: addressChoiceOf(row.address_choice),
          ownAddress: row.own_address ?? null,
          ...siteOnlyOf(row),
          ownDistribution: row.own_distribution ?? null,
        };
      });
    },

    async recordAddressChoice(appId, choice) {
      await withRetry(async (k) => {
        await k
          .updateTable("shared.app_registry")
          .set({ address_choice: choice, updated_at: sql`now()` })
          .where("app_id", "=", appId)
          .execute();
      });
    },

    async recordOwnAddress(appId, ownAddress) {
      await withRetry(async (k) => {
        await k
          .updateTable("shared.app_registry")
          .set({ own_address: ownAddress, updated_at: sql`now()` })
          .where("app_id", "=", appId)
          .execute();
      });
    },

    async recordOwnDistribution(appId, host) {
      await withRetry(async (k) => {
        await k
          .updateTable("shared.app_registry")
          .set({ own_distribution: host, updated_at: sql`now()` })
          .where("app_id", "=", appId)
          .execute();
      });
    },

    async deployedSource(appId) {
      return await withRetry(async (k) => {
        // Every column, so a cluster whose schema predates the source columns
        // reads as "no record" rather than failing.
        const row = (await k
          .selectFrom("shared.app_registry")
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
          .selectFrom("shared.app_registry")
          .select("manifest")
          .where("app_id", "=", appId)
          .executeTakeFirst()) as { manifest: string | null } | undefined;
        return row?.manifest ? (JSON.parse(row.manifest) as AppManifest) : null;
      });
    },

    async listRetainedAppData() {
      try {
        return await withRetry(async (k) => {
          const rows = await k
            .selectFrom("shared.retained_app_data")
            .select(["app_id", "name", "retained_at"])
            .orderBy("retained_at", "asc")
            .execute();
          return rows.map((r) => ({
            appId: String(r.app_id),
            name: String(r.name),
            retainedAt: String(r.retained_at),
          }));
        });
      } catch (err) {
        // 42P01 = undefined_table.
        if ((err as { code?: string } | null)?.code === "42P01") {
          throw new RetainedDataTableMissingError();
        }
        throw err;
      }
    },

    async deleteAppRegistryEntry(appId) {
      await withRetry(async (k) => {
        await k.deleteFrom("shared.app_registry").where("app_id", "=", appId).execute();
        await k.deleteFrom("shared.app_mobile_identities").where("app_id", "=", appId).execute();
        await k.deleteFrom("shared.app_install_steps").where("app_id", "=", appId).execute();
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
