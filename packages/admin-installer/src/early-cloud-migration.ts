/**
 * The cloud database's migrations on a cluster an earlier install created,
 * before the cloud data server's install changes anything (STA-295, plan D8),
 * and the admin connection they share with the cleanup of the old layout.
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
import { initializeCloudSchema } from "./dsql-schema-init";
import type { CloudMigrateOptions, CloudMigrateResult } from "./dsql-migrations";
import { MigrationError } from "@starkeep/storage-adapter";
import { isAccessDeniedError, retryOnAccessDenied } from "./retry-on-access-denied";
import { roleChain, type AwsCredentials } from "./session";

/** The temporary policy's name ends in this, on `<prefix>-install-ddl-role`. */
export const EARLY_MIGRATION_DDL_POLICY_SUFFIX = "cloud-data-server";

export interface CloudDatabaseAdminInput {
  hostname: string;
  region: string;
  stackPrefix: string;
  accountId: string;
  managerRoleArn: string;
  /** Manager's credentials, opened again before they expire (`renewing`). */
  manager: () => Promise<AwsCredentials>;
}

export interface EarlyCloudMigrationInput extends CloudDatabaseAdminInput {
  migrate?: CloudMigrateOptions;
}

export function installDdlRoleArnFor(accountId: string, stackPrefix: string): string {
  return `arn:aws:iam::${accountId}:role/${stackPrefix}-install-ddl-role`;
}

export async function migrateExistingCloudDatabase(
  input: EarlyCloudMigrationInput,
): Promise<CloudMigrateResult> {
  const { hostname, region, stackPrefix, accountId } = input;
  return asCloudDatabaseAdmin(
    input,
    (credentials) =>
      initializeCloudSchema({
        hostname,
        region,
        stackPrefix,
        accountId,
        credentials,
        ...(input.migrate ? { migrate: input.migrate } : {}),
      }),
    "The install changed nothing.",
  );
}

/**
 * Run `use` with credentials that connect to the cloud database as `admin`,
 * under the temporary policy described at the top of this file. `use` may run
 * again after a refused connection. `unchanged` ends the message of a refusal
 * that lasts.
 */
export async function asCloudDatabaseAdmin<T>(
  input: CloudDatabaseAdminInput,
  use: (credentials: Omit<AwsCredentials, "expiration">) => Promise<T>,
  unchanged: string,
): Promise<T> {
  const { stackPrefix } = input;
  const roleArn = installDdlRoleArnFor(input.accountId, stackPrefix);
  const started = Date.now();
  let result: T;
  let attached = false;
  try {
    // Inside the try: an attach that threw may still have reached IAM.
    await attachTempInstallDdlPolicy(
      stackPrefix,
      EARLY_MIGRATION_DDL_POLICY_SUFFIX,
      await input.manager(),
    );
    attached = true;
    // DSQL learns of the attached policy within seconds to minutes. Each
    // attempt assumes a new session, because a session that met a denial
    // right after a grant can go on meeting stale ones (STA-297). Every
    // migration step can run again safely.
    result = await retryOnAccessDenied(
      `dsql:DbConnectAdmin ${input.hostname} (install-ddl)`,
      async () => {
        const { accessKeyId, secretAccessKey, sessionToken } = await roleChain(
          [input.managerRoleArn, roleArn],
          { assumeAttempts: 1 },
        );
        return use({ accessKeyId, secretAccessKey, sessionToken });
      },
    );
  } catch (err) {
    await detachAfterFailure(input);
    throw attached ? lastingRefusal(err, input, started, unchanged) : err;
  }
  // A detach that fails here stops the install: the role keeps admin access
  // to the cloud database until someone removes the policy. The migrations may
  // outlast Manager's session, so the detach asks for a live one.
  await detachTempInstallDdlPolicy(
    stackPrefix,
    EARLY_MIGRATION_DDL_POLICY_SUFFIX,
    await input.manager(),
  );
  return result;
}

/**
 * The detach after a failure. The failure stays the error the operator sees,
 * so a failed detach becomes a warning that names the policy left behind, and
 * a policy the attach never created is no failure at all.
 */
async function detachAfterFailure(input: CloudDatabaseAdminInput): Promise<void> {
  try {
    await detachTempInstallDdlPolicy(
      input.stackPrefix,
      EARLY_MIGRATION_DDL_POLICY_SUFFIX,
      await input.manager(),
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
function lastingRefusal(
  err: unknown,
  input: CloudDatabaseAdminInput,
  started: number,
  unchanged: string,
): unknown {
  if (err instanceof MigrationError || !isAccessDeniedError(err)) return err;
  const seconds = Math.round((Date.now() - started) / 1000);
  const role = `${input.stackPrefix}-install-ddl-role`;
  const refusal =
    (err as { name?: string })?.name === "AccessDenied"
      ? `AWS refused Manager's assume of ${role} for ${seconds}s to reach the cloud database at ${input.hostname}.`
      : `The cloud database at ${input.hostname} refused the admin connection as ${role} for ${seconds}s.`;
  return new Error(`${refusal} ${unchanged}`, { cause: err });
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
