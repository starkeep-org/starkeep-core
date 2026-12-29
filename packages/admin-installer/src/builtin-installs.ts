/**
 * Built-in app install/update entry points.
 *
 * Currently scoped to cloud-data-server. The flow mirrors the per-app installer
 * (Manager → temp-policy → Pulumi up → schema init → detach), but with two
 * structural differences:
 *
 *   1. Idempotency uses existence checks (does the role exist? is the temp
 *      policy attached?) rather than the platform.app_install_steps cloud
 *      ledger — because that table is created by the very schema init this
 *      install runs. Pulumi's own state handles compute-step idempotency.
 *
 *   2. The Pulumi program is hardcoded (buildCloudDataServerProgram) rather
 *      than generated from the manifest. cloud-data-server provisions
 *      foundational resources (DSQL cluster, files bucket, API Gateway with
 *      Cognito JWT authorizer) that the per-app program shape can't express.
 */

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { S3Client, DeleteBucketCommand } from "@aws-sdk/client-s3";
import { CloudWatchLogsClient, DeleteLogGroupCommand } from "@aws-sdk/client-cloudwatch-logs";
import {
  CostAndUsageReportServiceClient,
  DeleteReportDefinitionCommand,
} from "@aws-sdk/client-cost-and-usage-report-service";
import { LambdaClient, DeleteFunctionCommand } from "@aws-sdk/client-lambda";
import { renewing, roleChain, type AwsCredentials } from "./session";
import {
  appRoleExists,
  attachTempInstallCloudDataServerPolicy,
  customDomainPolicyFits,
  createAppRole,
  deleteAppRoleWithPolicies,
  detachTempInstallCloudDataServerPolicy,
} from "./iam";
import type { OwnAddressRow } from "./registry";
import { pulumiUpInline, pulumiDestroyInline, type StateResource } from "./compute-stack";
import { initializeCloudSchema } from "./dsql-schema-init";
import { isClusterGone, migrateExistingCloudDatabase } from "./early-cloud-migration";
import type { CloudMigrateOptions } from "./dsql-migrations";
import { buildCloudDataServerProgram } from "./builtin-programs/cloud-data-server-program";
import {
  deleteSigningParameters,
  putCloudFrontSigningParameter,
  putDelegationSigningParameter,
  putDeploymentSettingsParameter,
} from "./app-creds";
import { configureAppSignInClients, findOrCreateAppSignInClients } from "./app-sign-in-clients";
import {
  assertNoForeignRecords,
  findForeignRecords,
  CERTIFICATE_RELEASE_WAIT_MS,
  deleteUnusedCertificates,
  domainPointsAt,
  ensureExternalCertificate,
  findHostedZone,
  listDeploymentCertificates,
  planCustomDomain,
  signingHosts,
  validateCustomDomain,
  type CustomDomainStatus,
  type KeptCertificate,
} from "./custom-domain";
import { billingBucketHasObjects, resolveCostReport } from "./cost-report";
import {
  checkDeploymentSettings,
  serializeDeploymentSettings,
} from "@starkeep/protocol-primitives";
import { logAppRoleSnapshot, logCallerIdentity } from "./iam-diagnostics";
import { USER_DATA_OWNER_APP_ID, assertCloudInstallableAppId } from "./iam";
import { installApp, uninstallApp, type InstallerConfig } from "./orchestrator";
import { drivePackageDir, loadDriveManifest } from "./drive-manifest";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Path to the cloud-data-server built-in package directory. */
function cloudDataServerPackageDir(): string {
  // src/ → ../builtin-apps/cloud-data-server/
  return resolve(__dirname, "..", "builtin-apps", "cloud-data-server");
}

/**
 * Base64 SHA-256 of the cloud-data-server deployment bundle currently on disk.
 * This is exactly what the install passes to Pulumi as the Lambda's
 * `sourceCodeHash`, and what AWS reports back as the function's `CodeSha256`.
 * Exposed so callers (e.g. the Tier-3 e2e) can assert the *live* broker is
 * running the bundle this checkout builds, rather than a stale prior deploy.
 */
export function cloudDataServerBundleSha256Base64(
  distZipPath: string = join(cloudDataServerPackageDir(), "dist.zip"),
): string {
  return createHash("sha256").update(readFileSync(distZipPath)).digest("base64");
}

interface CloudDataServerManifest {
  id: "cloud-data-server";
  name: string;
  version: string;
  tier: string;
  infraRequirements: {
    brokerPower: boolean;
    fileAccess: unknown[];
  };
}

function loadCloudDataServerManifest(): CloudDataServerManifest {
  const path = join(cloudDataServerPackageDir(), "manifest.json");
  return JSON.parse(readFileSync(path, "utf8")) as CloudDataServerManifest;
}

export interface CloudDataServerInstallConfig {
  /**
   * The cluster an earlier install created, from `config.json`'s
   * `auroraEndpoint`. When set, the cloud database's migrations run before
   * any change to the cloud data server, so a refusal changes nothing and
   * the new code meets the new layout (STA-295).
   */
  existingAuroraHostname?: string;
  /**
   * Called once the existing cluster's migrations ran, or found nothing to
   * run, before the deploy changes anything else, so the caller's
   * announcement of the redeploy follows the database's line.
   */
  onDatabaseChecked?: () => void;
  /** How this install runs the cloud database's migrations. */
  migrate?: CloudMigrateOptions;
  /**
   * Reads the installed web apps' addresses and last moves from the cloud
   * database, once its migrations ran and before Pulumi runs, for the
   * edge's address map (STA-409). Called only for an existing cluster; a
   * failure stops the install before the deploy changes anything. Undefined
   * leaves the map empty.
   */
  readOwnAddresses?: () => Promise<OwnAddressRow[] | undefined>;
  stackPrefix: string;
  region: string;
  accountId: string;
  permissionsBoundaryArn: string;
  foundationalPermissionsBoundaryArn: string;
  userDataOwnerPermissionsBoundaryArn: string;
  managerRoleArn: string;
  /** Puts new admin credentials into this process, for an install that outlasts the first. */
  renewAdmin?: () => Promise<unknown>;
  pulumiStateBucket: string;
  /** Cognito user-pool resources from the bootstrap CFN stack. */
  userPoolId: string;
  /** The bootstrap's admin client, which admin-web and the CLI sign in with. */
  adminUserPoolClientId: string;
  /** The bootstrap's device client, which desktops sign in with. */
  deviceUserPoolClientId: string;
  /** Host name of the managed login page, the bootstrap's CognitoDomain output. */
  cognitoDomain: string;
  /** The operator's name for the deployment, under the star on the sign-in page. */
  deploymentName: string;
  /**
   * When true, provision disposable infrastructure and skip the production
   * data-protection hardening (files-bucket versioning/SSE/public-access-block
   * and DSQL deletion protection). Set by the cloud e2e harness; defaults to
   * false so real user installs are hardened. See CloudDataServerProgramContext.
   */
  ephemeral?: boolean;
  /**
   * Another build of the cloud data server to deploy in place of the
   * checkout's `dist.zip`, for a disposable test cloud alone. Refused without
   * `ephemeral`, and on a stack whose database has deletion protection. Only a
   * caller that runs the install in its own process sets it, through the
   * operation's overrides: no operation input, command-line flag, environment
   * variable or admin-web action reaches it. The test tools deploy the build
   * of a test cloud prepared for emulators this way
   * (`e2e-aws/src/emulator-cloud/install.ts`).
   */
  bundlePath?: string;
  /**
   * Whether the bootstrap's boundary admits push sync's IoT grants (STA-353).
   * The program builds the notice authorizer, its function and the
   * publisher's environment only when true.
   */
  push?: boolean;
  /**
   * The deployment's settings this machine held while it had no cloud
   * (`deploymentSettings` in `~/.starkeep/config.json`). The install seeds the
   * SSM parameter from them, only when no parameter exists yet, so a later
   * install never overwrites what the operator chose since.
   */
  deploymentSettings?: unknown;
  /**
   * The host the distribution should answer on besides its cloudfront.net
   * name, such as `photos.example.com`, or undefined for none.
   */
  customDomain?: string;
  /**
   * The custom domain the previous install attached or requested, when it
   * differs from `customDomain`. The install-time grants cover its records, so
   * a removal or a change can delete them, and its certificate.
   */
  previousCustomDomain?: string;
  /**
   * A domain an earlier install started on and never finished. Its grants stay
   * in place, so this run, or `pulumi destroy`, can delete what the failed
   * attempt created.
   */
  attemptedCustomDomain?: string;
  /**
   * More domains whose unused certificates the install deletes. The sign-in
   * page's address held them while the earlier installs ran.
   */
  earlierDomains?: readonly string[];
  /**
   * The certificate the distribution held after the last install: the attached
   * domain's, or one kept with no alias. A run that attaches no domain keeps
   * it; a run that attaches one swaps it out and deletes it.
   */
  heldCertificate?: KeptCertificate;
  /**
   * An external domain the last install found pointing at this distribution.
   * It stays canonical without a new DNS check: a lookup that fails on the
   * operator's machine, behind a VPN or a filtering resolver, must not move
   * every link back to the cloudfront.net name. An operator who points the
   * domain elsewhere removes it in admin-web.
   */
  activeExternalDomain?: string;
  /**
   * A Route53 domain the last install left active. An update keeps it live
   * when `*.<domain>` holds a record the stack did not create, and leaves
   * apps on the shared address (CLOUD-SETUP-177); a new setup refuses such a
   * record instead (CLOUD-SETUP-096).
   */
  activeRoute53Domain?: string;
  /**
   * The distribution's cloudfront.net name from the last install. An external
   * domain becomes canonical only once public DNS sends it there, and the
   * check runs before `pulumi up` reports the name again.
   */
  cloudfrontDomain?: string;
  /**
   * The operator's request to turn the cost report on or off (STA-148).
   * Absent, the install keeps the switch as the stack's state holds it.
   */
  costReport?: "on" | "off";
  /**
   * The uninstall's removal of the consent pages' and the sign-in page's own
   * addresses (STA-300), which live outside Pulumi and need the cloud data
   * server's role. Returns what is still left, as a sentence, or null.
   */
  removeConnectAddress?: () => Promise<string | null>;
}

/**
 * The flag that opts a cloud-data-server install into *ephemeral* (disposable)
 * infrastructure — no files-bucket versioning/SSE/public-access-block, no DSQL
 * deletion protection, and forceDestroy on the bucket. Only the cloud e2e
 * harness passes it.
 */
export const EPHEMERAL_FLAG = "--ephemeral";

/**
 * Decide ephemerality from a CLI argv flag list — fail-safe by construction.
 *
 * This intentionally reads an explicit, non-inheritable CLI flag rather than an
 * environment variable: the real-user install path (admin-web) spawns the CLI
 * with `{ ...process.env }` inherited, so any env-based signal could leak in
 * from the surrounding process and silently mark a real account ephemeral.
 * argv cannot be injected that way — admin-web spawns a fixed argument list
 * with no `--ephemeral`, so a real install is structurally un-ephemeral unless
 * someone edits that argv. Anything other than the exact flag → false
 * (hardened).
 */
export function isEphemeralInstall(flags: readonly string[]): boolean {
  return flags.includes(EPHEMERAL_FLAG);
}

export interface CloudDataServerInstallOutputs {
  appRoleArn: string;
  auroraHostname: string;
  bucketName: string;
  apiGatewayUrl: string;
  /**
   * Browser-facing base URL — the custom domain once attached, the CloudFront
   * distribution domain otherwise.
   */
  publicBaseUrl: string;
  /** The distribution's own name, which keeps answering beside a custom domain. */
  cloudfrontDomain: string;
  /** Where the custom domain stands, or undefined when the install names none. */
  customDomain?: CustomDomainStatus;
  /** The certificate the distribution keeps with no alias, if any. */
  keptCertificate?: KeptCertificate;
  /** The domains whose certificate the sign-in page's address still held. */
  certificatesLeft?: string[];
  /** The platform distribution, whose two functions carry the edge's address map (STA-409). */
  distributionId: string;
  apiGatewayId: string;
  apiGatewayExecutionArn: string;
  authorizerId: string;
  /** The REQUEST authorizer that reads the session cookie. */
  sessionAuthorizerId: string;
  /** The REQUEST authorizer that admits only requests that came through CloudFront. */
  originAuthorizerId: string;
  /** The REQUEST authorizer that verifies a delegation token. */
  delegatedAuthorizerId: string;
  functionArn: string;
  region: string;
  /** The client cloud app sessions sign in with, on the managed login page. */
  cloudAppsUserPoolClientId: string;
  /** The client mobile apps sign in with, in the system browser. */
  mobileAppsUserPoolClientId: string;
}

/**
 * Returns a pre-cleanup callback for `pulumiUpInline` that deletes known
 * orphaned AWS resources (left by previously interrupted installs) before
 * the next `pulumi up` attempt. Only acts on resources whose URNs are
 * absent from the current Pulumi stack state — managed resources are never
 * touched.
 *
 * Deletion is best-effort; any error is swallowed so Pulumi can surface its
 * own diagnostics on the subsequent `up`.
 *
 * The billing bucket and report candidates run only while the cost report
 * switch is on, because they exist to clear the way for a create. With the
 * switch off they would delete a kept bucket's neighbour or call
 * `DeleteReportDefinition`, which a project account denies, on every update.
 */
export function makeCloudDataServerOrphanCleaner(
  config: CloudDataServerInstallConfig,
  appCreds: AwsCredentials,
  costReportOn: () => boolean,
): (inStateUrns: Set<string>) => Promise<void> {
  return async (inStateUrns) => {
    const stackName = `${config.stackPrefix}-cloud-data-server`;
    const projectName = `${config.stackPrefix}-builtins`;
    const credentials = {
      accessKeyId: appCreds.accessKeyId,
      secretAccessKey: appCreds.secretAccessKey,
      sessionToken: appCreds.sessionToken,
    };

    const s3 = new S3Client({ region: config.region, credentials });
    const logs = new CloudWatchLogsClient({ region: config.region, credentials });
    const lambda = new LambdaClient({ region: config.region, credentials });
    // CUR is a global service that only accepts requests to us-east-1.
    const cur = new CostAndUsageReportServiceClient({ region: "us-east-1", credentials });

    const billing = costReportOn();
    const candidates = [
      {
        urn: `urn:pulumi:${stackName}::${projectName}::aws:s3/bucketV2:BucketV2::${config.stackPrefix}-files`,
        label: `files bucket ${config.stackPrefix}-files-${config.accountId}-${config.region}`,
        cleanup: () =>
          s3.send(
            new DeleteBucketCommand({
              Bucket: `${config.stackPrefix}-files-${config.accountId}-${config.region}`,
            }),
          ),
      },
      {
        billing: true,
        urn: `urn:pulumi:${stackName}::${projectName}::aws:s3/bucketV2:BucketV2::${config.stackPrefix}-billing`,
        label: `billing bucket ${config.stackPrefix}-billing-${config.accountId}-${config.region}`,
        cleanup: () =>
          s3.send(
            new DeleteBucketCommand({
              Bucket: `${config.stackPrefix}-billing-${config.accountId}-${config.region}`,
            }),
          ),
      },
      {
        urn: `urn:pulumi:${stackName}::${projectName}::aws:cloudwatch/logGroup:LogGroup::api-log-group`,
        label: `log group /aws/lambda/${config.stackPrefix}-app-cloud-data-server-api`,
        cleanup: () =>
          logs.send(
            new DeleteLogGroupCommand({
              logGroupName: `/aws/lambda/${config.stackPrefix}-app-cloud-data-server-api`,
            }),
          ),
      },
      {
        urn: `urn:pulumi:${stackName}::${projectName}::aws:lambda/function:Function::api`,
        label: `lambda function ${config.stackPrefix}-app-cloud-data-server-api`,
        cleanup: () =>
          lambda.send(
            new DeleteFunctionCommand({
              FunctionName: `${config.stackPrefix}-app-cloud-data-server-api`,
            }),
          ),
      },
      {
        billing: true,
        urn: `urn:pulumi:${stackName}::${projectName}::aws:cur/reportDefinition:ReportDefinition::${config.stackPrefix}-billing`,
        label: `CUR report ${config.stackPrefix}-billing`,
        cleanup: () =>
          cur.send(
            new DeleteReportDefinitionCommand({
              ReportName: `${config.stackPrefix}-billing`,
            }),
          ),
      },
    ];

    for (const candidate of candidates) {
      const { urn, label, cleanup } = candidate;
      if (inStateUrns.has(urn)) continue;
      if ("billing" in candidate && !billing) continue;
      try {
        await cleanup();
        console.log(`[pre-flight] Cleared orphaned ${label}`);
      } catch (err) {
        const code = (err as { name?: string })?.name;
        if (code !== "NoSuchBucket" && code !== "ResourceNotFoundException") {
          console.log(`[pre-flight] ${label}: ${code ?? String(err)} — leaving for Pulumi`);
        }
      }
    }
  };
}

/**
 * The custom domains an install's grants must cover: the one it attaches, the
 * one the previous install attached, one an earlier install started on and
 * never finished, and the one whose certificate the distribution holds,
 * normalized and without repeats. An invalid name drops out.
 */
export function customDomainsInPlay(
  config: Pick<
    CloudDataServerInstallConfig,
    "customDomain" | "previousCustomDomain" | "attemptedCustomDomain" | "heldCertificate"
  >,
): string[] {
  const names = [
    config.customDomain,
    config.previousCustomDomain,
    config.attemptedCustomDomain,
    config.heldCertificate?.name,
  ].flatMap((d) => {
    if (!d) return [];
    try {
      return [validateCustomDomain(d)];
    } catch {
      return [];
    }
  });
  return [...new Set(names)];
}

/**
 * This deployment's distribution names: the one the stack's state holds, and
 * the one the last install recorded. State covers a first install that failed
 * after Pulumi wrote the alias record, before the config learned the name.
 */
export function ownDistributionDomains(
  resources: readonly StateResource[],
  lastKnown?: string,
): string[] {
  const fromState = resources
    .filter((r) => r.type === "aws:cloudfront/distribution:Distribution")
    .map((r) => r.outputs?.domainName)
    .filter((d): d is string => typeof d === "string");
  return [...new Set([...fromState, ...(lastKnown ? [lastKnown] : [])])];
}

/**
 * Refuse another build of the cloud data server on a stack whose state holds a
 * database with deletion protection, which an install without `ephemeral`
 * gives to every cloud. The caller's own checks may have read another stack,
 * or the stack at an earlier time; the state is the stack this deploy changes.
 */
function assertNoProtectedDatabase(resources: readonly StateResource[], stackPrefix: string): void {
  const databases = resources.filter((r) => r.type === "aws:dsql/cluster:Cluster");
  if (databases.every((r) => r.outputs?.deletionProtectionEnabled === false)) return;
  throw new Error(
    `${stackPrefix}'s database has deletion protection, so it may hold real data. ` +
      "Another build of the cloud data server deploys only to a disposable test cloud.",
  );
}

/**
 * Refuse an install whose custom-domain grants would push the role's inline
 * policies past IAM's quota. PutRolePolicy would refuse the temp policy anyway;
 * this names the cause before anything changes.
 */
function assertCustomDomainPolicyFits(
  config: Pick<CloudDataServerInstallConfig, "stackPrefix" | "region">,
  customDomains: readonly string[],
): void {
  if (customDomainPolicyFits(config.stackPrefix, config.region, customDomains)) return;
  throw new Error(
    `The custom domain${customDomains.length > 1 ? "s" : ""} ${customDomains.join(" and ")} ` +
      `(${customDomains.map((d) => d.length).join(" + ")} characters) would push the cloud data ` +
      "server role's inline policies past IAM's 10,240-character quota. Choose a shorter domain.",
  );
}

/**
 * Install (or update) the cloud-data-server built-in app.
 *
 * Idempotent — safe to re-run. Each AWS-side check is an existence check,
 * each compute step is Pulumi (which natively no-ops on unchanged state),
 * and the cloud schema DDL is fully idempotent (CREATE ... IF NOT EXISTS).
 *
 * On a fresh AWS account the steps are: mint role → attach temp policy →
 * pulumi up (creates DSQL/S3/Lambda/APIGw) → initialize the cloud schema
 * (creates common_data.records et al) → detach temp policy. On re-run: role
 * exists (skip), temp policy reattaches (idempotent PutRolePolicy), pulumi
 * up no-ops, schema init re-applies idempotent DDL, detach succeeds.
 */
export async function installCloudDataServer(
  config: CloudDataServerInstallConfig,
): Promise<CloudDataServerInstallOutputs> {
  const manifest = loadCloudDataServerManifest();
  const appId = "cloud-data-server";
  const appRoleArn = `arn:aws:iam::${config.accountId}:role/${config.stackPrefix}-app-${appId}-role`;

  assertCloudInstallableAppId(appId);
  if (config.bundlePath !== undefined && config.ephemeral !== true) {
    throw new Error(
      "Another build of the cloud data server deploys only to a disposable test cloud (ephemeral).",
    );
  }

  // Checked before anything changes, so a mistyped domain costs nothing.
  const customDomainName = config.customDomain
    ? validateCustomDomain(config.customDomain)
    : undefined;
  const customDomains = customDomainsInPlay(config);
  assertCustomDomainPolicyFits(config, customDomains);
  const certificateDomains = [...new Set([...customDomains, ...(config.earlierDomains ?? [])])];

  // The migrations and `pulumi up` can outlast Manager's one-hour session, so
  // each use asks for a live one.
  let opened = false;
  const manager = renewing(async () => {
    if (opened) await config.renewAdmin?.();
    opened = true;
    return roleChain([config.managerRoleArn]);
  });

  // The cloud database's migrations, on a cluster an earlier install
  // created: before the sign-in clients, the role and `pulumi up`, so a
  // refused or failed migration leaves the cloud data server as it was, and
  // the code `pulumi up` deploys finds the layout it reads. A new cluster
  // runs them after `pulumi up`, in step 5.
  let migratedEarly = false;
  let leftForAfterDeploy = false;
  if (config.existingAuroraHostname) {
    console.log("Upgrading the cloud database before the deploy…");
    try {
      // As the install-ddl role, under a temporary policy held for the
      // migrations only: the cloud data server's role cannot connect as
      // admin until step 2 (STA-295).
      const early = await migrateExistingCloudDatabase({
        hostname: config.existingAuroraHostname,
        region: config.region,
        stackPrefix: config.stackPrefix,
        accountId: config.accountId,
        managerRoleArn: config.managerRoleArn,
        manager,
        ...(config.migrate ? { migrate: config.migrate } : {}),
      });
      migratedEarly = true;
      leftForAfterDeploy = early.deferred.length > 0;
    } catch (err) {
      // An uninstall deletes the cluster but leaves its hostname in
      // `config.json`. A name that no longer resolves means no cluster, and
      // the migrations run against the new one after `pulumi up`.
      if (!isClusterGone(err, config.existingAuroraHostname)) throw err;
      console.log(
        `The cloud database at ${config.existingAuroraHostname} no longer exists; the deploy creates one.`,
      );
    }
  }
  config.onDatabaseChecked?.();
  // The registry is the address map's only source, so the deploy waits for it.
  const ownAddressRows = migratedEarly ? await config.readOwnAddresses?.() : undefined;

  // Step 0: Find or create the sign-in clients, as admin-app. The broker's
  // environment and the gateway's authorizers name them, so their ids must
  // exist before Pulumi runs; their callbacks follow in step 4.4, once the
  // CloudFront domain exists.
  console.log("Finding or creating the cloud-apps, mobile-apps and connectors sign-in clients…");
  const signInClients = await findOrCreateAppSignInClients({
    stackPrefix: config.stackPrefix,
    region: config.region,
    userPoolId: config.userPoolId,
  });

  // Step 1: Create the cloud-data-server role, or bring an existing one up to
  // date. createAppRole refreshes the trust policy of a role that exists and
  // rewrites both inline policies, so a reinstall carries the broker's new
  // grants, as an app's reinstall does.
  console.log(`Creating or updating ${config.stackPrefix}-app-${appId}-role…`);
  await createAppRole({
    stackPrefix: config.stackPrefix,
    appId,
    accountId: config.accountId,
    permissionsBoundaryArn: config.permissionsBoundaryArn,
    foundationalPermissionsBoundaryArn: config.foundationalPermissionsBoundaryArn,
    userDataOwnerPermissionsBoundaryArn: config.userDataOwnerPermissionsBoundaryArn,
    fileAccess: [],
    fileAccessAll: false,
    brokerPower: manifest.infraRequirements.brokerPower,
    managerCreds: await manager(),
  });

  // Step 2: Attach the wider temp-install-cloud-data-server policy.
  // Returns true when PutRolePolicy was actually called (policy is new or changed).
  // Skips the IAM call — and the propagation delay — when the policy is already
  // identical to what's live (common on retries after a failed run).
  console.log("Attaching temp-install-cloud-data-server policy…");
  const policyUpdated = await attachTempInstallCloudDataServerPolicy(
    config.stackPrefix,
    config.accountId,
    config.region,
    await manager(),
    customDomains,
    { sweepCertificates: certificateDomains.length > 0 },
  );

  if (policyUpdated) {
    // Give Lambda, CUR, and other services time to pick up the new policy.
    // S3 propagation is handled separately by probePulumiStateBucket (which
    // can take much longer and probes explicitly). 60 s covers Lambda/CUR
    // in the vast majority of cases.
    const LAMBDA_CUR_PROPAGATION_WAIT_MS = 60_000;
    console.log(
      `Policy changed — waiting ${LAMBDA_CUR_PROPAGATION_WAIT_MS / 1000}s for ` +
        "IAM propagation to Lambda and CUR before running Pulumi.",
    );
    await new Promise((r) => setTimeout(r, LAMBDA_CUR_PROPAGATION_WAIT_MS));
  }

  try {
    // Step 2.5: Diagnostic snapshot — log the role's boundary + attached
    // policies. Pure instrumentation; failures are swallowed.
    const roleName = `${config.stackPrefix}-app-${appId}-role`;
    try {
      await logAppRoleSnapshot(roleName, await manager());
    } catch (err) {
      console.warn(`[diag] snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Step 3: Role-chain to the app session so subsequent calls use the
    // freshly-broadened permissions.
    const appCreds: AwsCredentials = await roleChain([config.managerRoleArn, appRoleArn]);
    await logCallerIdentity("app session", appCreds);

    // Step 3.5: Pick the custom domain's DNS mode. A zone in this account
    // lets the Pulumi program own the certificate and every record. Otherwise
    // the certificate is requested here, outside the stack, and attached by
    // the first run after ACM issues it. An attached external domain becomes
    // canonical only once public DNS sends it to the distribution.
    // One certificate listing serves the whole run, scoped to the domains in
    // play: ACM's tag lookup costs one call per certificate it reads.
    const certificates =
      certificateDomains.length > 0
        ? await listDeploymentCertificates({
            stackPrefix: config.stackPrefix,
            domains: certificateDomains,
            creds: appCreds,
          })
        : [];
    let externalCertificate: Awaited<ReturnType<typeof ensureExternalCertificate>> | undefined;
    let zone: Awaited<ReturnType<typeof findHostedZone>> = null;
    let pointsAtDistribution = false;
    let wildcardRecord: string | undefined;
    if (customDomainName) {
      zone = await findHostedZone(customDomainName, appCreds);
      if (zone) {
        console.log(`Custom domain ${customDomainName}: Route53 zone ${zone.name} (${zone.id}).`);
        if (config.activeRoute53Domain === customDomainName) {
          const foreign = await findForeignRecords({
            name: `*.${customDomainName}`,
            hostedZoneId: zone.id,
            ownedAliasTargets: config.cloudfrontDomain ? [config.cloudfrontDomain] : [],
            creds: appCreds,
          });
          if (foreign.length > 0) {
            wildcardRecord = foreign.join(" and ");
            console.warn(
              `Route53 already has ${wildcardRecord}, which the cloud did not create. ` +
                `Leaving it in place; apps stay on the shared address. To give them their ` +
                "own addresses, remove it, then run `starkeep cloud domain apply` or press " +
                "Update cloud in admin-web's Custom Domain section.",
            );
          }
        }
      } else {
        externalCertificate = await ensureExternalCertificate({
          stackPrefix: config.stackPrefix,
          domain: customDomainName,
          certificates,
          creds: appCreds,
        });
        console.log(
          `Custom domain ${customDomainName}: DNS outside this account; certificate ` +
            `${externalCertificate.certificateArn} ${externalCertificate.issued ? "issued" : "awaits validation"}.`,
        );
        if (externalCertificate.issued && config.activeExternalDomain === customDomainName) {
          pointsAtDistribution = true;
        } else if (externalCertificate.issued && config.cloudfrontDomain) {
          pointsAtDistribution = await domainPointsAt(customDomainName, config.cloudfrontDomain);
          if (!pointsAtDistribution) {
            console.log(
              `Custom domain ${customDomainName} does not point at ${config.cloudfrontDomain} yet; ` +
                "attaching it, and keeping the cloudfront.net name canonical.",
            );
          }
        }
      }
    }
    // A route53-mode status written before the zone was recorded names no
    // zone; the kept certificate's validation record needs it.
    let held = config.heldCertificate;
    if (held?.mode === "route53" && !held.hostedZoneId) {
      held = { ...held, hostedZoneId: (await findHostedZone(held.name, appCreds))?.id };
    }
    const plan = planCustomDomain({
      name: customDomainName,
      zone,
      certificate: externalCertificate,
      pointsAtDistribution,
      held,
      wildcardRecord,
    });
    if (plan.kept) {
      console.log(
        `Keeping the certificate for ${plan.kept.name} on the distribution with no alias, ` +
          "until another domain replaces it or the cloud is uninstalled.",
      );
    }

    // Step 4: Pulumi up — creates DSQL, files bucket, Lambda, API Gateway.
    console.log("Running pulumi up for cloud-data-server…");
    const distZipPath = config.bundlePath ?? join(cloudDataServerPackageDir(), "dist.zip");
    // sourceCodeHash forces Pulumi to detect a Lambda code change on redeploy
    // even if the on-disk path is unchanged. Mirrors the per-app installer
    // (pulumi-program.ts) — without it, a fresh dist.zip may not be picked up.
    const bundleHash = cloudDataServerBundleSha256Base64(distZipPath);
    // The cost report switch, resolved in the preflight hook below from the
    // operator's request or the stack's state. The program reads these when
    // `up` runs it, after the hook.
    const programContext: Parameters<typeof buildCloudDataServerProgram>[0] = {
      stackPrefix: config.stackPrefix,
      region: config.region,
      accountId: config.accountId,
      appRoleArn,
      distZipPath,
      bundleHash,
      userPoolId: config.userPoolId,
      cloudAppsUserPoolClientId: signInClients.cloudAppsClientId,
      mobileAppsUserPoolClientId: signInClients.mobileAppsClientId,
      connectorsUserPoolClientId: signInClients.connectorsClientId,
      deviceUserPoolClientId: config.deviceUserPoolClientId,
      cognitoDomain: config.cognitoDomain,
      ephemeral: config.ephemeral ?? false,
      push: config.push ?? false,
      customDomain: plan.program,
      costReport: false,
      keepBillingBucket: false,
      ...(ownAddressRows ? { ownAddressRows } : {}),
    };
    const program = buildCloudDataServerProgram(programContext);

    const route53Domain = plan.program?.mode === "route53" ? plan.program : undefined;
    const outputs = await pulumiUpInline({
      stackName: `${config.stackPrefix}-cloud-data-server`,
      projectName: `${config.stackPrefix}-builtins`,
      program,
      pulumiStateBucket: config.pulumiStateBucket,
      region: config.region,
      stackPrefix: config.stackPrefix,
      awsCreds: appCreds,
      // First, keep another build off a protected database. Then resolve the
      // cost report switch from the operator's request or the state. Last, in
      // Route53 mode, refuse before Pulumi requests the certificate when the
      // domain already holds a record the stack did not write. The stack's own
      // distribution, from state or from the last install, owns any alias to it.
      preflight: async (resources) => {
        if (config.bundlePath !== undefined) {
          assertNoProtectedDatabase(resources, config.stackPrefix);
        }
        const switchState = await resolveCostReport({
          requested: config.costReport,
          resources,
          stackPrefix: config.stackPrefix,
          bucketHasObjects: () => billingBucketHasObjects(appCreds, config),
        });
        programContext.costReport = switchState.costReport;
        programContext.keepBillingBucket = switchState.keepBillingBucket;
        console.log(
          `Cost report: ${switchState.costReport ? "on" : "off"}` +
            (switchState.keepBillingBucket ? ", keeping the billing bucket and its files." : "."),
        );
        if (!route53Domain) return;
        // The domain and its wildcard name, which apps' own addresses
        // use, unless a record someone else made there keeps it out.
        const names = [route53Domain.name];
        if (route53Domain.wildcard !== false) names.push(`*.${route53Domain.name}`);
        for (const name of names) {
          await assertNoForeignRecords({
            name,
            hostedZoneId: route53Domain.hostedZoneId,
            ownedAliasTargets: ownDistributionDomains(resources, config.cloudfrontDomain),
            creds: appCreds,
          });
        }
      },
      preCleanupOrphans: makeCloudDataServerOrphanCleaner(
        config,
        appCreds,
        () => programContext.costReport,
      ),
    });

    const auroraHostname = String(outputs.auroraHostname);
    const bucketName = String(outputs.bucketName);
    const apiGatewayId = String(outputs.apiGatewayId);
    const apiGatewayExecutionArn = String(outputs.apiGatewayExecutionArn);
    const apiGatewayUrl = String(outputs.apiGatewayUrl);
    const publicBaseUrl = String(outputs.publicBaseUrl);
    const cloudfrontDomain = String(outputs.cloudfrontDomain);
    const authorizerId = String(outputs.authorizerId);
    const sessionAuthorizerId = String(outputs.sessionAuthorizerId);
    const originAuthorizerId = String(outputs.originAuthorizerId);
    const delegatedAuthorizerId = String(outputs.delegatedAuthorizerId);
    const functionArn = String(outputs.functionArn);
    const distributionId = String(outputs.distributionId);
    const region = String(outputs.region);

    // Step 4.4: Give the sign-in clients their full settings now that the
    // CloudFront domain is known: the cloud-apps client's callback and logout
    // address on the shared origin, the connectors client's on the gateway's
    // own hostname, and each client's branding style. As
    // admin-app, the only role with Cognito client grants.
    const signingDomain = String(outputs.cloudfrontSigningDomain);
    const hosts = signingHosts(
      signingDomain,
      cloudfrontDomain,
      plan.program?.detached ? undefined : plan.program?.name,
    );
    console.log("Configuring the sign-in clients' callbacks and branding…");
    await configureAppSignInClients({
      stackPrefix: config.stackPrefix,
      region: config.region,
      userPoolId: config.userPoolId,
      publicBaseUrls: hosts.map((h) => `https://${h}`),
      gatewayBaseUrl: apiGatewayUrl,
      clients: signInClients,
      platformClientIds: [config.adminUserPoolClientId, config.deviceUserPoolClientId],
      deploymentName: config.deploymentName,
    });

    // Step 4.5: Persist the CloudFront URL-signing config (Part B) as a
    // SecureString under Manager creds. The CDS Pulumi stack generates the key
    // pair and exports the signing material (the CDS role is read-only on SSM,
    // so it cannot write app-creds itself); Manager already holds
    // PutParameter + KMS-encrypt on `app-creds/*`, so this mirrors how per-app
    // HMAC secrets are minted with no IAM change. Idempotent — a redeploy
    // re-puts the (possibly rotated) material.
    console.log("Persisting CloudFront signing config to SSM…");
    await putCloudFrontSigningParameter({
      stackPrefix: config.stackPrefix,
      keyPairId: String(outputs.cloudfrontKeyPairId),
      domain: signingDomain,
      hosts,
      privateKey: String(outputs.cloudfrontSigningPrivateKey),
      region: config.region,
      awsCreds: await manager(),
    });
    console.log("CloudFront signing config persisted.");

    // Step 4.5b: Persist the delegation signing key the same way. The broker
    // signs outside clients' tokens with it and seals each delegation's
    // stored Cognito refresh token under a key derived from it.
    console.log("Persisting the delegation signing key to SSM…");
    await putDelegationSigningParameter({
      stackPrefix: config.stackPrefix,
      privateKeyPem: String(outputs.delegationSigningPrivateKey),
      region: config.region,
      awsCreds: await manager(),
    });

    // Step 4.6: Seed the deployment's settings from this machine's local
    // values, once. A document that does not check out is not seeded; the
    // deployment then runs on the defaults until the operator saves a value.
    if (config.deploymentSettings !== undefined) {
      const checked = checkDeploymentSettings(config.deploymentSettings);
      if (!checked.ok) {
        console.warn(`Not seeding the deployment's settings: ${checked.problems.join("; ")}`);
      } else {
        const seeded = await putDeploymentSettingsParameter({
          stackPrefix: config.stackPrefix,
          document: serializeDeploymentSettings(checked.settings),
          region: config.region,
          awsCreds: await manager(),
          onlyIfAbsent: true,
        });
        console.log(
          seeded
            ? "Seeded the deployment's settings from this machine's values."
            : "The deployment's settings already exist; leaving them as they are.",
        );
      }
    }

    // Step 5: Run the cloud database's migrations against the now-existing
    // DSQL cluster, and rebind the installer's mapping. After step 0's early
    // run this finds the database current and says nothing, unless a migration
    // waited for the deploy.
    console.log("Initializing the cloud schema…");
    await initializeCloudSchema({
      ...(config.migrate
        ? {
            migrate:
              migratedEarly && !leftForAfterDeploy
                ? { ...config.migrate, onEvent: undefined }
                : config.migrate,
          }
        : {}),
      hostname: auroraHostname,
      region: config.region,
      stackPrefix: config.stackPrefix,
      accountId: config.accountId,
      credentials: {
        accessKeyId: appCreds.accessKeyId,
        secretAccessKey: appCreds.secretAccessKey,
        sessionToken: appCreds.sessionToken,
      },
    });
    console.log("Cloud schema initialized.");

    // Step 5.5: Delete the certificates this run left unused: after the
    // operator changed the domain or moved its zone, or a pending external
    // certificate after a removal. The swap released each one at once. Last,
    // so a failure here stops a run that has done everything else, and a
    // rerun only repeats the delete.
    let certificatesLeft: string[] = [];
    if (certificateDomains.length > 0) {
      certificatesLeft = await deleteUnusedCertificates({
        keepArns: [
          externalCertificate?.certificateArn,
          // The certificate without the wildcard name, still attached while
          // its replacement validates.
          externalCertificate?.fallbackArn,
          outputs.customDomainCertificateArn as string | undefined,
          plan.kept?.certificateArn,
        ],
        certificates,
        creds: appCreds,
        ownDistributionId: String(outputs.distributionId),
      });
    }

    // Step 6: Detach on success only. On failure we deliberately leave the
    // policy attached: PutRolePolicy resets per-service authz cache
    // propagation (S3 in particular can take several minutes), so detaching
    // on every failed run forces the next run to re-warm from zero. Leaving
    // it attached lets the warm-up complete in the background, so a retry
    // hits an already-propagated cache. The success path below detaches,
    // and a subsequent successful run will detach if a prior failure left
    // it behind (PutRolePolicy in step 2 is idempotent — same name updates
    // in place — and the detach here unconditionally removes by name).
    console.log("Detaching temp-install-cloud-data-server policy…");
    try {
      await detachTempInstallCloudDataServerPolicy(config.stackPrefix, await manager());
    } catch (err) {
      console.warn(
        `Could not detach temp-install-cloud-data-server policy: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    return {
      appRoleArn,
      auroraHostname,
      bucketName,
      apiGatewayUrl,
      publicBaseUrl,
      cloudfrontDomain,
      customDomain: plan.status ? { ...plan.status, aliasTarget: cloudfrontDomain } : undefined,
      keptCertificate: plan.kept,
      certificatesLeft,
      distributionId,
      apiGatewayId,
      apiGatewayExecutionArn,
      authorizerId,
      sessionAuthorizerId,
      originAuthorizerId,
      delegatedAuthorizerId,
      functionArn,
      region,
      cloudAppsUserPoolClientId: signInClients.cloudAppsClientId,
      mobileAppsUserPoolClientId: signInClients.mobileAppsClientId,
    };
  } catch (err) {
    console.warn(
      "Install failed; leaving temp-install-cloud-data-server policy attached " +
        "so the next run can reuse warmed IAM/S3 propagation state. " +
        "Re-run the installer to retry, or detach manually if abandoning the install.",
    );
    throw withBootstrapHint(err);
  }
}

/**
 * The error, with what to do about it when the foundational permissions
 * boundary refused a call. The boundary lives in the bootstrap stack, which a
 * cloud data server install never changes, so a refusal there means the
 * bootstrap predates what this install deploys, such as the job dispatcher's
 * EventBridge rule. Any other error comes back unchanged.
 */
export function withBootstrapHint(err: unknown): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (!/no permissions boundary allows/i.test(message)) return err;
  const hinted = new Error(
    "This deployment's bootstrap predates this cloud data server: its permissions boundary " +
      "refused a call the install needs. Run `starkeep update --platform --bootstrap` with the " +
      "AWS account owner's credentials to update the stack, then deploy again.\n\n" +
      message,
  );
  if (err instanceof Error) hinted.stack = `${hinted.message}\n${err.stack ?? ""}`;
  return hinted;
}

/**
 * Tear down the cloud-data-server built-in app completely.
 *
 * Steps:
 *   1. Verify the app role exists — if not, there is nothing to do.
 *   1.5. Remove the consent pages' and the sign-in page's own addresses, which
 *        only this role can.
 *   2. Attach the temp-install-cloud-data-server policy (it covers all
 *      delete-side actions: dsql:DeleteCluster, s3:DeleteBucket, etc.).
 *   3. Role-chain to the app session.
 *   4. Run `pulumi destroy` to remove all Pulumi-managed resources (DSQL
 *      cluster, files bucket, Lambda, API Gateway, CUR report).
 *   4.5. Try the addresses again if step 1.5 left something, such as a certificate
 *        that AWS had not released. What still stays stops the run here.
 *   4.6. Delete the certificates of the custom domains.
 *   5. Delete the two signing SecureStrings the install wrote outside Pulumi.
 *   6. Delete all inline policies on the app role, then delete the role.
 *
 * Idempotent — safe to re-run if a previous attempt was interrupted.
 */
export async function uninstallCloudDataServer(
  config: CloudDataServerInstallConfig,
): Promise<void> {
  const appId = "cloud-data-server";
  const appRoleArn = `arn:aws:iam::${config.accountId}:role/${config.stackPrefix}-app-${appId}-role`;
  const customDomains = customDomainsInPlay(config);
  assertCustomDomainPolicyFits(config, customDomains);

  const managerCreds = await roleChain([config.managerRoleArn]);

  if (!(await appRoleExists(config.stackPrefix, appId, managerCreds))) {
    console.log(`${config.stackPrefix}-app-${appId}-role not found; nothing to uninstall.`);
    return;
  }

  let connectAddressLeft = (await config.removeConnectAddress?.()) ?? null;

  console.log("Attaching temp-install-cloud-data-server policy…");
  // A route53-mode domain's certificate and records are stack resources, and
  // `pulumi destroy` needs their grants. The certificate sweep below needs the
  // certificate grants whatever domain is in play.
  const policyUpdated = await attachTempInstallCloudDataServerPolicy(
    config.stackPrefix,
    config.accountId,
    config.region,
    managerCreds,
    customDomains,
    { sweepCertificates: true },
  );

  if (policyUpdated) {
    const PROPAGATION_WAIT_MS = 60_000;
    console.log(
      `Policy changed — waiting ${PROPAGATION_WAIT_MS / 1000}s for IAM propagation before running Pulumi.`,
    );
    await new Promise((r) => setTimeout(r, PROPAGATION_WAIT_MS));
  }

  const appCreds: AwsCredentials = await roleChain([config.managerRoleArn, appRoleArn]);

  console.log("Running pulumi destroy for cloud-data-server…");
  await pulumiDestroyInline({
    stackName: `${config.stackPrefix}-cloud-data-server`,
    projectName: `${config.stackPrefix}-builtins`,
    pulumiStateBucket: config.pulumiStateBucket,
    region: config.region,
    stackPrefix: config.stackPrefix,
    awsCreds: appCreds,
  });

  if (connectAddressLeft !== null) {
    // Before the certificates, because an address that is left holds its own.
    connectAddressLeft = (await config.removeConnectAddress?.()) ?? null;
    // Without the role, only the teardown script could remove the rest.
    if (connectAddressLeft !== null) {
      throw new Error(
        `${connectAddressLeft} If this message returns, delete the rest with ` +
          `\`scripts/teardown-cloud-data-server.sh --prefix ${config.stackPrefix} ` +
          `--region ${config.region}\`.`,
      );
    }
  }

  // The program retains its certificate on delete, and an external-mode
  // certificate was never in the stack. Pulumi has deleted the distribution,
  // which releases every certificate it held. AWS releases one that the sign-in
  // page's address held some minutes late. Every certificate tagged with
  // the prefix goes, whatever domain it names.
  await deleteUnusedCertificates({
    release: { waitMs: CERTIFICATE_RELEASE_WAIT_MS },
    keepArns: [],
    certificates: await listDeploymentCertificates({
      stackPrefix: config.stackPrefix,
      creds: appCreds,
    }),
    creds: appCreds,
  });

  // The install writes both signing keys under Manager creds, outside Pulumi
  // state, so `pulumi destroy` leaves them. The teardown script deletes the
  // same two.
  console.log("Deleting the CloudFront and delegation signing keys from SSM…");
  await deleteSigningParameters({
    stackPrefix: config.stackPrefix,
    region: config.region,
    awsCreds: managerCreds,
  });

  console.log("Deleting app role…");
  await deleteAppRoleWithPolicies(config.stackPrefix, appId, managerCreds);

  console.log("cloud-data-server uninstalled.");
}

/**
 * Install (or update) the Starkeep Drive built-in app — the User-Data-Owner.
 *
 * Thin wrapper over `installApp` (not the heavyweight `installCloudDataServer`):
 * the orchestrator's existing stages
 * mint `...-app-starkeep-drive-role` with the user-data-owner boundary (routed
 * by the magic-string check in `createAppRole`), run the per-app DDL (PG role +
 * wildcard-expanded common-data type `access_grants`), skip compute
 * (`compute.enabled: false`), and register the app. No Lambda, no API Gateway.
 *
 * Must be called after `installCloudDataServer` has provisioned the foundational
 * infra (DSQL, files bucket, install-ddl / install-infra roles) — `config`
 * carries those outputs.
 */
export async function installDrive(
  config: InstallerConfig,
  registryCredentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
): Promise<void> {
  const manifest = loadDriveManifest();
  console.log(`\nInstalling ${USER_DATA_OWNER_APP_ID}…`);
  await installApp({
    appId: USER_DATA_OWNER_APP_ID,
    manifest,
    version: manifest.version,
    config,
    registryCredentials,
    allowReservedAppId: true,
    sourceDir: drivePackageDir(),
  });
  console.log(`${USER_DATA_OWNER_APP_ID} installed.`);
}

/**
 * Tear down the Starkeep Drive built-in app. Mirrors `installDrive`; invoked
 * from `uninstallCloudDataServer` (before the foundational tear-down, so the
 * DSQL cluster still exists). Drive has no compute, so `uninstallApp` runs only
 * the identity + data teardown steps.
 */
export async function uninstallDrive(
  config: InstallerConfig,
  registryCredentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
): Promise<void> {
  const manifest = loadDriveManifest();
  console.log(`\nUninstalling ${USER_DATA_OWNER_APP_ID}…`);
  await uninstallApp({
    appId: USER_DATA_OWNER_APP_ID,
    manifest,
    config,
    registryCredentials,
  });
  console.log(`${USER_DATA_OWNER_APP_ID} uninstalled.`);
}
