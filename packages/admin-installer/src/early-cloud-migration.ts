/**
 * The cloud database's migrations on a cluster an earlier install created,
 * before the cloud data server's install changes anything (STA-295, plan D8).
 *
 * They connect as the DSQL `admin` through the install-ddl role, the one
 * identity meant to connect as admin (`docs/data-roles-and-permissions.md`,
 * "Install-DDL role"). Manager attaches `temp-install-ddl-cloud-data-server`
 * for the migrations only and detaches it in every outcome. The cloud data
 * server's own role cannot connect as admin here: between installs it holds
 * `dsql:DbConnect` alone, and its temporary install policy, which grants
 * `dsql:DbConnectAdmin`, arrives only after this step.
 */
import { attachTempInstallDdlPolicy, detachTempInstallDdlPolicy } from "./iam";
import { initializeSharedSchema } from "./dsql-schema-init";
import type { CloudMigrateOptions, CloudMigrateResult } from "./dsql-migrations";
import { MigrationError } from "@starkeep/storage-adapter";
import { retryOnAccessDenied } from "./retry-on-access-denied";
import { roleChain, type AwsCredentials } from "./session";

/** The temporary policy's name ends in this, on `<prefix>-install-ddl-role`. */
export const EARLY_MIGRATION_DDL_POLICY_SUFFIX = "cloud-data-server";

export interface EarlyCloudMigrationInput {
  hostname: string;
  region: string;
  stackPrefix: string;
  accountId: string;
  managerRoleArn: string;
  managerCreds: AwsCredentials;
  migrate?: CloudMigrateOptions;
}

export function installDdlRoleArnFor(accountId: string, stackPrefix: string): string {
  return `arn:aws:iam::${accountId}:role/${stackPrefix}-install-ddl-role`;
}

export async function migrateExistingCloudDatabase(
  input: EarlyCloudMigrationInput,
): Promise<CloudMigrateResult> {
  const { stackPrefix, managerCreds } = input;
  await attachTempInstallDdlPolicy(stackPrefix, EARLY_MIGRATION_DDL_POLICY_SUFFIX, managerCreds);
  try {
    // DSQL learns of the attached policy within seconds to minutes. Each
    // attempt assumes a new session, because a session that met a denial
    // right after a grant can go on meeting stale ones (STA-297). Every
    // migration step can run again safely.
    return await retryOnAccessDenied(
      `dsql:DbConnectAdmin ${input.hostname} (install-ddl)`,
      async () => {
        const credentials = await roleChain(
          [input.managerRoleArn, installDdlRoleArnFor(input.accountId, stackPrefix)],
          { assumeAttempts: 1 },
        );
        return initializeSharedSchema({
          hostname: input.hostname,
          region: input.region,
          stackPrefix,
          accountId: input.accountId,
          credentials: {
            accessKeyId: credentials.accessKeyId,
            secretAccessKey: credentials.secretAccessKey,
            sessionToken: credentials.sessionToken,
          },
          ...(input.migrate ? { migrate: input.migrate } : {}),
        });
      },
    );
  } finally {
    await detachTempInstallDdlPolicy(stackPrefix, EARLY_MIGRATION_DDL_POLICY_SUFFIX, managerCreds);
  }
}

/**
 * Whether the error says the cluster no longer exists: a name lookup of the
 * cluster's own hostname that found nothing. An uninstall deletes the cluster
 * but leaves its hostname in `config.json`. A lookup of another endpoint that
 * failed, such as IAM's during the attach, says nothing about the cluster.
 */
export function isClusterGone(err: unknown, hostname: string): boolean {
  // A migration that started found the cluster.
  if (err instanceof MigrationError) return false;
  const e = err as { code?: string; hostname?: string; errors?: unknown[]; cause?: unknown };
  if (e?.code === "ENOTFOUND" && e.hostname === hostname) return true;
  if (Array.isArray(e?.errors)) return e.errors.some((x) => isClusterGone(x, hostname));
  return e?.cause !== undefined && e.cause !== err && isClusterGone(e.cause, hostname);
}
