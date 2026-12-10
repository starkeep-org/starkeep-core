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
 *
 * A run that crashed between the attach and the detach leaves the policy on
 * the role until the next install on this cluster, whose attach overwrites it
 * by name and whose detach removes it, or until `teardown-bootstrap.sh`.
 */
import { attachTempInstallDdlPolicy, detachTempInstallDdlPolicy } from "./iam";
import { initializeSharedSchema } from "./dsql-schema-init";
import type { CloudMigrateOptions, CloudMigrateResult } from "./dsql-migrations";
import { MigrationError } from "@starkeep/storage-adapter";
import { isAccessDeniedError, retryOnAccessDenied } from "./retry-on-access-denied";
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
  const roleArn = installDdlRoleArnFor(input.accountId, stackPrefix);
  const started = Date.now();
  let result: CloudMigrateResult;
  let attached = false;
  try {
    // Inside the try: an attach that threw may still have reached IAM.
    await attachTempInstallDdlPolicy(stackPrefix, EARLY_MIGRATION_DDL_POLICY_SUFFIX, managerCreds);
    attached = true;
    // DSQL learns of the attached policy within seconds to minutes. Each
    // attempt assumes a new session, because a session that met a denial
    // right after a grant can go on meeting stale ones (STA-297). Every
    // migration step can run again safely.
    result = await retryOnAccessDenied(
      `dsql:DbConnectAdmin ${input.hostname} (install-ddl)`,
      async () => {
        const credentials = await roleChain([input.managerRoleArn, roleArn], {
          assumeAttempts: 1,
        });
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
  } catch (err) {
    await detachAfterFailure(input);
    throw attached ? lastingRefusal(err, input, started) : err;
  }
  // A detach that fails here stops the install: the role keeps admin access
  // to the cloud database until someone removes the policy.
  await detachTempInstallDdlPolicy(stackPrefix, EARLY_MIGRATION_DDL_POLICY_SUFFIX, managerCreds);
  return result;
}

/**
 * The detach after a failure. The failure stays the error the operator sees,
 * so a failed detach becomes a warning that names the policy left behind, and
 * a policy the attach never created is no failure at all.
 */
async function detachAfterFailure(input: EarlyCloudMigrationInput): Promise<void> {
  try {
    await detachTempInstallDdlPolicy(
      input.stackPrefix,
      EARLY_MIGRATION_DDL_POLICY_SUFFIX,
      input.managerCreds,
    );
  } catch (err) {
    if ((err as { name?: string })?.name === "NoSuchEntityException") return;
    console.warn(
      `Could not detach temp-install-ddl-${EARLY_MIGRATION_DDL_POLICY_SUFFIX} on ` +
        `${input.stackPrefix}-install-ddl-role: ${err instanceof Error ? err.message : String(err)}. ` +
        "The next install of the cloud data server removes it.",
    );
  }
}

/**
 * A refusal that outlasted the propagation wait, named for what it is. DSQL's
 * own text, "unable to accept connection, access denied", reads as an expired
 * sign-in to the CLI (STA-346), and here it cannot be one: every attempt
 * assumed a new session from the admin's sign-in.
 */
function lastingRefusal(err: unknown, input: EarlyCloudMigrationInput, started: number): unknown {
  if (err instanceof MigrationError || !isAccessDeniedError(err)) return err;
  const seconds = Math.round((Date.now() - started) / 1000);
  const role = `${input.stackPrefix}-install-ddl-role`;
  const refusal =
    (err as { name?: string })?.name === "AccessDenied"
      ? `AWS refused Manager's assume of ${role} for ${seconds}s, so the cloud database at ${input.hostname} was not upgraded.`
      : `The cloud database at ${input.hostname} refused the admin connection as ${role} for ${seconds}s.`;
  return new Error(`${refusal} The install changed nothing.`, { cause: err });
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
