/**
 * What the operations of the move to the common data layout share: the
 * deployment, Manager's credentials for a run that may outlast one session,
 * and SQL on the cloud database as the installer or as its admin.
 */
import { deriveInstallerArns } from "../app-cli-config";
import { asCloudDatabaseAdmin } from "../early-cloud-migration";
import { readCommonDataKeysInUse, recordCleanUp } from "../dsql-schema-init";
import type { SqlRunner } from "../dsql-migrations/state";
import type { InstallerAwsCredentials } from "../aws-env";
import { openInstallerPool } from "../registry";
import { retryOnTransientDbError } from "../retry-on-access-denied";
import { renewing, roleChain, type AwsCredentials } from "../session";
import { sourceCommitOf } from "../deployed-source";
import {
  CLOUD_DATA_SERVER_FIELDS,
  loadInstallerConfig,
  regionOf,
  requireConfigFields,
  resolveAccountId,
  type InstallerFileConfig,
} from "./config";
import type { OperationContext } from "./context";
import { workspaceRoot } from "./steps";

export interface OpenCloud {
  config: InstallerFileConfig &
    Required<Pick<InstallerFileConfig, (typeof CLOUD_DATA_SERVER_FIELDS)[number]>>;
  region: string;
  accountId: string;
  managerRoleArn: string;
  admin: InstallerAwsCredentials;
  /** Manager's credentials, opened again before they expire. */
  manager: () => Promise<AwsCredentials>;
}

/** The deployment that `config.json` names, as the signed-in admin. */
export async function openCloud(ctx: OperationContext): Promise<OpenCloud> {
  const config = loadInstallerConfig(ctx.starkeepDir);
  requireConfigFields(
    ctx.starkeepDir,
    config,
    CLOUD_DATA_SERVER_FIELDS,
    "Run `starkeep setup --cloud` first.",
  );
  const region = regionOf(config);
  const admin = await ctx.adminLane(region);
  const accountId = await resolveAccountId(ctx, config, region);
  const { managerRoleArn } = deriveInstallerArns(config, accountId, region);
  let opened = false;
  const manager = renewing(async () => {
    // Only the first session starts from credentials that are new for sure.
    if (opened) await ctx.adminLane(region, { renew: true });
    opened = true;
    return roleChain([managerRoleArn], {
      region,
      sessionPrefix: "starkeep-old-layout",
      assumeAttempts: 1,
    });
  });
  return { config, region, accountId, managerRoleArn, admin, manager };
}

/** Run `body` as the installer, which reads the registry and the ledger. */
export async function withInstallerSql<T>(
  ctx: OperationContext,
  cloud: OpenCloud,
  body: (run: SqlRunner) => Promise<T>,
): Promise<T> {
  if (ctx.overrides?.installerSql) return body(ctx.overrides.installerSql);
  return retryOnTransientDbError("cloud database read", async () => {
    const pool = await openInstallerPool({
      hostname: cloud.config.auroraEndpoint,
      region: cloud.region,
      stackPrefix: cloud.config.stackPrefix,
      credentials: cloud.admin,
    });
    try {
      return await body((text, values) => pool.query(text, values));
    } finally {
      await pool.end().catch(() => {});
    }
  });
}

/** What only the database's admin may write, or read across members. */
export interface AdminSql {
  /** Record that nothing of the layout before `migrationId` remains. */
  recordCleanUp(migrationId: string): Promise<void>;
  /** Those of `keys` that any member's record names, live or in the Trash. */
  commonDataKeysInUse(keys: readonly string[]): Promise<string[]>;
}

export async function withAdminSql<T>(
  ctx: OperationContext,
  cloud: OpenCloud,
  body: (admin: AdminSql) => Promise<T>,
): Promise<T> {
  if (ctx.overrides?.adminSql) return body(ctx.overrides.adminSql);
  const { config, region, accountId, managerRoleArn, manager } = cloud;
  const database = {
    hostname: config.auroraEndpoint,
    region,
    stackPrefix: config.stackPrefix,
    accountId,
  };
  return asCloudDatabaseAdmin(
    { ...database, managerRoleArn, manager },
    (credentials) =>
      body({
        recordCleanUp: (migrationId) =>
          recordCleanUp(
            { ...database, credentials },
            { migrationId, build: sourceCommitOf(workspaceRoot()).commit ?? "unknown" },
          ),
        commonDataKeysInUse: (keys) => readCommonDataKeysInUse({ ...database, credentials }, keys),
      }),
    "The cleanup is not finished. Run it again.",
  );
}
