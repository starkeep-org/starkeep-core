/**
 * Uninstall the cloud data server and all of its AWS resources: Drive first,
 * while DSQL and the files bucket still exist, then `pulumi destroy` on the
 * cloud data server's stack and its role.
 *
 * It destroys the deployment's data, so the input must say `confirm: true`.
 */
import { listKeptBackups } from "../backups";
import { KEPT_ON_UNINSTALL_LINE, keptAfterRemovalLine } from "../backups-text";
import { backupAwsFor } from "./ensure-backups";
import { deriveInstallerArns } from "../app-cli-config";
import { uninstallCloudDataServer, uninstallDrive } from "../builtin-installs";
import { customDomainInstallInput } from "../custom-domain";
import type { InstallerAwsCredentials } from "../aws-env";
import { billingBucketExists } from "../cost-report";
import type { Operation } from "./context";
import {
  deploymentBanner,
  deploymentInstallerConfig,
  loadInstallerConfig,
  regionOf,
  resolveAccountId,
  writeInstallerConfig,
} from "./config";
import { settleConnectAddress } from "./connect-address";
import { OperationError } from "./errors";
import { readBootstrapCapabilities } from "../bootstrap-capabilities";
import { roleChain } from "../session";

export interface UninstallCloudDataServerInput {
  /** The person agreed to destroy the DSQL cluster, the files bucket and the rest. */
  confirm?: boolean;
}

/**
 * What the uninstall destroys. The billing bucket exists only while the cost
 * report is on, or after turning the report off kept it (STA-148), so the
 * warning names it only where the account holds one, and names "any" billing
 * bucket when the check could not tell. The database's backups outlive the
 * uninstall (STA-309, CLOUD-SETUP-243), and the warning says so.
 */
export function destroyWarning(billingBucket: boolean | "unknown"): string {
  const bucket =
    billingBucket === "unknown" ? "any billing bucket, " : billingBucket ? "billing bucket, " : "";
  return (
    `This will permanently destroy the DSQL cluster, files bucket, ${bucket}Lambda, ` +
    `API Gateway, and the app IAM role. ${KEPT_ON_UNINSTALL_LINE}`
  );
}

/**
 * The warning the uninstall command shows before it asks, from whether the
 * deployment's billing bucket exists. The admin's role reads it with
 * `s3:ListBucket` on `<prefix>-billing-*`.
 */
export async function uninstallWarning(options: {
  starkeepDir: string;
  creds: InstallerAwsCredentials | null;
}): Promise<string> {
  const config = loadInstallerConfig(options.starkeepDir);
  if (!options.creds || !config.accountId) return destroyWarning("unknown");
  try {
    const exists = await billingBucketExists(options.creds, {
      stackPrefix: config.stackPrefix,
      region: regionOf(config),
      accountId: config.accountId,
    });
    return destroyWarning(exists);
  } catch {
    return destroyWarning("unknown");
  }
}

export const uninstallCloudDataServerOp: Operation<
  UninstallCloudDataServerInput,
  { uninstalled: true; driveUninstalled: boolean }
> = async (ctx, input, emit) => {
  const config = loadInstallerConfig(ctx.starkeepDir);
  const region = regionOf(config);
  if (input.confirm !== true) {
    throw new OperationError(
      "NOT_CONFIRMED",
      `${destroyWarning("unknown")} Confirm the uninstall (confirm: true). Nothing changed.`,
    );
  }
  const credentials = await ctx.adminLane(region);
  const accountId = await resolveAccountId(ctx, config, region);
  const arns = deriveInstallerArns(config, accountId, region);
  emit({
    type: "progress",
    message: deploymentBanner("Starkeep cloud data server uninstall", {
      region,
      stackPrefix: config.stackPrefix,
      accountId,
    }),
  });

  // Drive's role, Postgres role and grants come down through the
  // foundational install roles, so Drive goes while DSQL still exists. A
  // config without the install's outputs has nothing to aim the uninstall at.
  let driveUninstalled = false;
  if (
    config.apiGatewayId &&
    config.authorizerId &&
    config.s3Bucket &&
    config.auroraEndpoint &&
    config.apiGatewayExecutionArn
  ) {
    try {
      await (ctx.overrides?.uninstallDrive ?? uninstallDrive)(
        deploymentInstallerConfig(
          {
            ...config,
            apiGatewayId: config.apiGatewayId,
            authorizerId: config.authorizerId,
            s3Bucket: config.s3Bucket,
            auroraEndpoint: config.auroraEndpoint,
          },
          accountId,
          region,
        ),
        credentials,
      );
      driveUninstalled = true;
    } catch (err) {
      emit({
        type: "progress",
        message:
          `Warning: the Starkeep Drive uninstall failed: ${err instanceof Error ? err.message : String(err)}\n` +
          "Going on with the cloud data server; the Drive role may need removing by hand.",
      });
    }
  } else {
    emit({
      type: "progress",
      message: "Skipping the Starkeep Drive uninstall: the config holds no install outputs.",
    });
  }

  await (ctx.overrides?.uninstallCloudDataServer ?? uninstallCloudDataServer)({
    stackPrefix: config.stackPrefix,
    region,
    accountId,
    permissionsBoundaryArn: arns.permissionsBoundaryArn,
    foundationalPermissionsBoundaryArn: arns.foundationalPermissionsBoundaryArn,
    userDataOwnerPermissionsBoundaryArn: arns.userDataOwnerPermissionsBoundaryArn,
    managerRoleArn: arns.managerRoleArn,
    pulumiStateBucket: arns.pulumiStateBucket,
    userPoolId: config.userPoolId,
    adminUserPoolClientId: config.userPoolClientId,
    deviceUserPoolClientId: config.deviceUserPoolClientId ?? "",
    cognitoDomain: config.cognitoDomain ?? "",
    deploymentName: config.deploymentName ?? "",
    ...customDomainInstallInput(config),
    removeConnectAddress: async () => {
      const outcome = await settleConnectAddress(ctx, {
        region,
        accountId,
        alsoEarlier: [
          config.customDomain,
          config.customDomainStatus?.name,
          config.customDomainAttempted,
        ],
        bootstrapCapabilities: async () =>
          ctx.overrides?.bootstrapCapabilities?.() ??
          readBootstrapCapabilities({
            stackPrefix: config.stackPrefix,
            region,
            awsCreds: await roleChain([arns.managerRoleArn], { region }),
          }),
        installedApps: async () => [],
        continues: "Run the uninstall again to finish.",
        signIn: { uninstall: true },
      });
      const left = [outcome.signIn, outcome].flatMap((part) =>
        part && part.state !== "off" && part.message ? [part.message] : [],
      );
      return left.length > 0 ? left.join(" ") : null;
    },
  });

  // The uninstall deleted the distribution, the domain's records and every
  // certificate, and the old distribution's name would mislead a reinstall's
  // DNS check. `pulumi destroy` also deleted an old own-address store that
  // the stack's state still listed (CLOUD-SETUP-381), and the distribution
  // that carried the address map.
  const cleared = { ...loadInstallerConfig(ctx.starkeepDir) };
  delete cleared.customDomain;
  delete cleared.customDomainStatus;
  delete cleared.customDomainAttempted;
  delete cleared.customDomainKept;
  delete cleared.connectAddress;
  delete cleared.cloudfrontDomain;
  delete cleared.ownAddressStoreArn;
  delete cleared.distributionId;
  delete cleared.carriedMoves;
  writeInstallerConfig(ctx.starkeepDir, cleared);

  // The backups outlive the database until each one expires (STA-309,
  // CLOUD-SETUP-243). A failed listing leaves the uninstall done.
  try {
    const kept = await listKeptBackups(await backupAwsFor(ctx, config, { inLane: true }), {
      kinds: false,
    });
    if (kept.length > 0) {
      const lastExpiry = kept
        .map((k) => k.expiresAt)
        .filter((d): d is Date => d !== null)
        .sort((a, b) => b.getTime() - a.getTime())[0];
      emit({ type: "progress", message: keptAfterRemovalLine(kept.length, lastExpiry ?? null) });
    }
  } catch (err) {
    emit({
      type: "progress",
      message: `Warning: could not list the database's backups: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  emit({ type: "progress", message: "Uninstall complete." });
  return { uninstalled: true, driveUninstalled };
};
