/**
 * The cloud's app registry, `platform.app_registry`, as admin-web's cloud
 * column and the CLI's `list` and `update` read it.
 *
 * The connection runs as `<stackPrefix>_installer`, the Postgres role the
 * admin role maps to (`dsql-schema-init.ts` in admin-installer), with the
 * signed-in admin's credentials. This module talks to the cluster directly
 * rather than through admin-installer's registry, because that one pulls in
 * Pulumi, which admin-web's dev server cannot hold.
 */
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { sourceFingerprint } from "@starkeep/admin-installer/app-discovery";
import {
  platformEnvValues,
  withoutFilledPlatformEnv,
  type PlatformEnvSource,
} from "@starkeep/admin-installer/platform-env";
import { CloudDatabaseBehindError } from "@starkeep/admin-installer/dsql-migrations/state";
import pg from "pg";
import { appFolders, sameManifest } from "./apps";

import { compiler } from "./installer-db";

export {
  compiler,
  installerPgUser,
  installerPool,
  type InstallerPoolOptions,
} from "./installer-db";

/** One registry row as the database returns it. */
export interface RegistryDbRow {
  app_id: string;
  version: string;
  name: string | null;
  installed_at: Date;
  updated_at: Date;
  web_app: boolean | null;
  mobile_app: boolean | null;
  manifest: string | null;
  web_source_hash: string | null;
  /** Absent on a cluster whose schema predates the source columns. */
  source_commit?: string | null;
  source_dirty?: boolean | null;
  /** Absent on a cluster whose schema predates the address columns (STA-95). */
  address_choice?: string | null;
  own_address?: string | null;
}

function parseManifest(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * One registry row as a reader shows it.
 *
 * `manifest` is the manifest the last install deployed, which the installer
 * records in `registerApp`. A reader compares it with the folder's manifest to
 * decide whether a redeploy needs the person's approval again. A row written
 * before the column existed, or one whose text does not parse, carries null.
 */
export function registryApp(r: RegistryDbRow) {
  return {
    appId: r.app_id,
    version: r.version,
    name: r.name,
    installedAt: r.installed_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    webApp: r.web_app === true,
    mobileApp: r.mobile_app === true,
    manifest: parseManifest(r.manifest),
    /** The commit the last install built from, or null when it recorded none. */
    sourceCommit: r.source_commit ?? null,
    /** Whether that folder had uncommitted changes. */
    sourceDirty: r.source_dirty === true,
    /** The cloud operator's address choice, or null for the deployment's default. */
    addressChoice:
      r.address_choice === "own" || r.address_choice === "shared"
        ? (r.address_choice as "own" | "shared")
        : null,
    /** The own address the web app answers on, or null on the shared address. */
    ownAddress: r.own_address ?? null,
  };
}

/** An app's folder now: its valid manifest and its code's fingerprint. */
export interface FolderNow {
  manifest: Record<string, unknown>;
  /** The folder's `sourceFingerprint`; null when it cannot be computed. */
  source: string | null;
}

/**
 * Whether the cloud install runs something other than what the app's folder
 * holds now.
 *
 * - `behind`: the deployed manifest differs from the folder's, apart from the
 *   platform variables the install filled in (`platform-env.ts`). A row
 *   without a recorded manifest counts as behind, because a redeploy records
 *   one.
 * - `codeBehind`: the web app deployed code other than what the folder holds
 *   now, committed or not. A web app without a recorded fingerprint counts as
 *   behind, because a redeploy records one. False without a web app, whose
 *   code the cloud never runs.
 *
 * Each is null when no folder holds a valid manifest for the app, or, for the
 * code, when the folder has no fingerprint.
 */
export function behindFolder(
  r: Pick<RegistryDbRow, "manifest" | "web_app" | "web_source_hash">,
  folder: FolderNow | undefined,
  deployment: PlatformEnvSource,
): { behind: boolean | null; codeBehind: boolean | null } {
  if (!folder) return { behind: null, codeBehind: null };
  const deployed = parseManifest(r.manifest);
  // The install fills the handlers' platform variables before it records the
  // manifest, so those filled values are not a change.
  const behind =
    deployed === null ||
    !sameManifest(
      withoutFilledPlatformEnv(deployed, folder.manifest, platformEnvValues(deployment)),
      folder.manifest,
    );
  const codeBehind =
    r.web_app !== true
      ? false
      : folder.source === null
        ? null
        : r.web_source_hash !== folder.source;
  return { behind, codeBehind };
}

export type CloudApp = ReturnType<typeof registryApp> & {
  behind: boolean | null;
  codeBehind: boolean | null;
  /** The folder the comparison used, or null when none holds the app. */
  folder: string | null;
  /** Whether somebody views another person's library in the app (STA-461). */
  hasViews: boolean;
};

/**
 * Every app the cloud registry holds, compared with its folder here.
 * `deployment` is `config.json`, whose values a deploy would write now.
 */
export async function listCloudApps(
  pool: pg.Pool,
  deployment: PlatformEnvSource,
): Promise<CloudApp[]> {
  const query = compiler
    .selectFrom(CLOUD_TABLES.appRegistry)
    // Every column, so a cluster whose schema predates a column still lists.
    .selectAll()
    .orderBy("installed_at", "asc")
    .compile();
  const result = await pool
    .query<RegistryDbRow>(query.sql, [...query.parameters])
    .catch((err: unknown) => {
      // 42P01 = undefined_table: the database awaits this checkout's upgrade.
      if ((err as { code?: string }).code === "42P01") {
        throw new CloudDatabaseBehindError({ cause: err });
      }
      throw err;
    });
  const viewed = await appsWithViews(pool);
  const folders = await appFolders();
  return result.rows.map((r) => {
    const folder = folders.get(r.app_id);
    const now = folder && {
      manifest: folder.manifest,
      // Only a web app runs the folder's code in the cloud.
      source: r.web_app === true ? sourceFingerprint(folder.dir) : null,
    };
    return {
      ...registryApp(r),
      ...behindFolder(r, now, deployment),
      folder: folder?.dir ?? null,
      hasViews: viewed.has(r.app_id),
    };
  });
}

/** The apps in which somebody views another person's library. A waiting link is no view. */
async function appsWithViews(pool: pg.Pool): Promise<ReadonlySet<string>> {
  const query = compiler
    .selectFrom(CLOUD_TABLES.libraryViews)
    .select("app_id")
    .distinct()
    .where("viewer_user_id", "is not", null)
    .compile();
  try {
    const { rows } = await pool.query<{ app_id: string }>(query.sql, [...query.parameters]);
    return new Set(rows.map((r) => r.app_id));
  } catch (err) {
    // 42P01 = undefined_table: a cloud from before the views has none.
    if ((err as { code?: string }).code === "42P01") return new Set();
    throw err;
  }
}

/**
 * Whether the installer's step ledger shows an install or uninstall of `appId`
 * that never finished. Asked for an app with no registry row: only a completed
 * install writes the row, and an uninstall deletes it before its last steps
 * (STA-487).
 *
 * An app with no row keeps install steps only from an install that failed. Its
 * uninstall steps count only while one is not done, because the ledger can
 * still hold the finished steps of a completed uninstall.
 */
export async function hasUnfinishedCloudSteps(pool: pg.Pool, appId: string): Promise<boolean> {
  const query = compiler
    .selectFrom(CLOUD_TABLES.appInstallSteps)
    .select("step")
    .where("app_id", "=", appId)
    .where((eb) => eb.or([eb("operation", "=", "install"), eb("status", "<>", "done")]))
    .limit(1)
    .compile();
  const result = await pool.query(query.sql, [...query.parameters]);
  return result.rows.length > 0;
}
