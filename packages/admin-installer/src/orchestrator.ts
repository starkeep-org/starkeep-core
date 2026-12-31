/**
 * Install/uninstall state machine for Starkeep apps.
 *
 * Each step is idempotent: completed steps (status='done' in app_install_steps)
 * are skipped on retry. Steps are recorded before execution (pending) and after
 * (done or failed). An install forgets the steps of an earlier uninstall, so
 * the next uninstall removes what the install made.
 *
 * This runs in a local pnpm CLI subprocess that admin-web spawns from its
 * install routes (see apps/admin-web/src/routes/apps-install.ts). The
 * caller passes credentials it obtained by signing the operator in to Cognito
 * and assuming the admin-app role in the operator's AWS account; the manager
 * role is assumed from there as the first hop of the role chain.
 *
 * Built-in apps (cloud-data-server, starkeep-drive) follow a parallel install
 * path in ./builtin-installs.ts. They use hardcoded Pulumi programs instead of
 * the manifest-driven flow here because they provision foundational resources
 * (DSQL cluster, shared bucket, API Gateway) that the per-app shape can't
 * express, and they bootstrap the shared step ledger rather than reading it.
 */

import { createHash } from "node:crypto";
import {
  handlerUsesAppAssetsBucket,
  type AppManifest,
  type AppSharedTable,
} from "@starkeep/admin-manifest";
import { keepsFilesFor, type SharedFileKeeper } from "@starkeep/protocol-primitives";
import { roleChain, type AwsCredentials } from "./session";
import { sourceFingerprint } from "./app-discovery";
import { sourceCommitOf } from "./deployed-source";
import {
  appRoleId,
  createAppRole,
  createAppExecRole,
  appExecRoleName,
  attachTempInstallInfraPolicy,
  detachTempInstallInfraPolicy,
  attachTempUninstallInfraPolicy,
  detachTempUninstallInfraPolicy,
  attachTempInstallDdlPolicy,
  detachTempInstallDdlPolicy,
  deleteAppRoleWithPolicies,
  deleteAppExecRoleWithPolicies,
  assertCloudInstallableAppId,
  assertNotReservedAppId,
  RESERVED_APP_IDS,
} from "./iam";
import {
  appCredsParameterName,
  deleteAppCredsParameter,
  deleteAppVault,
  ensureAppCredsParameter,
} from "./app-creds";
import { tableChangeProblems } from "@starkeep/admin-manifest/table-changes";
import { appTablesRefusal, tablesOfApp } from "./cloud-app-tables";
import { PUBLIC_LINK_PAGE_MIGRATION_ID } from "./dsql-migrations/catalog";
import {
  ensureAppSignIn,
  runAppInstallDdl,
  runAppUninstallDdl,
  type DsqlDdlOptions,
} from "./dsql-ddl";
import { putAppKeepFile, uploadAppBundle, deleteAppArtifactsObjects } from "./s3";
import {
  appAssetsBucketName,
  collectStaticAssets,
  deleteBuildFiles,
  deletePublicSiteFiles,
  deleteStaticAssets,
  uploadStaticAssets,
} from "./static-assets";
import {
  installComputeStack,
  uninstallComputeStack,
  type ComputeContext,
  type InstallReceipt,
} from "./compute-stack";
import { readPublicLinkPage } from "./public-link-page";
import { createDsqlRegistry, type AppSurface, type Registry } from "./registry";
import type { AddressChoice } from "./own-address-sync";
import {
  installInfraCloudFront,
  publishAddressMap,
  waitUntilEdgeServes,
  type CloudFrontSender,
  type EdgeWait,
} from "./edge-address-publish";
import { setMobileAppCallback } from "./app-sign-in-clients";

/**
 * The mobile build's callback on the mobile-apps client, for an app that ships
 * one, or null when nothing needs doing. Throws for a mobile build on a
 * deployment with no mobile-apps client, which a reinstall of the cloud data
 * server creates.
 */
function mobileCallbackTarget(
  manifest: AppManifest,
  config: InstallerConfig,
): {
  scheme: string;
  pool: { region: string; userPoolId: string; mobileAppsClientId: string };
} | null {
  const scheme = manifest.mobile?.android?.callbackScheme;
  if (!scheme) return null;
  if (!config.mobileSignIn) {
    throw new Error(
      `${manifest.id} ships a mobile build, but this deployment has no mobile-apps client. ` +
        "Reinstall the cloud data server first.",
    );
  }
  return { scheme, pool: { region: config.region, ...config.mobileSignIn } };
}

export interface InstallerConfig {
  stackPrefix: string;
  region: string;
  accountId: string;
  dsqlHostname: string;
  filesBucket: string;
  artifactsBucket: string;
  pulumiStateBucket: string;
  apiGatewayId: string;
  /**
   * API Gateway execution ARN, used as the source-arn on
   * aws.lambda.Permission so apigateway.amazonaws.com can invoke per-app
   * Lambdas. Format: arn:aws:execute-api:<region>:<account>:<apiId>
   */
  apiGatewayExecutionArn: string;
  authorizerId: string;
  /** See ComputeContext.sessionAuthorizerId — absent on a pre-authorizer stack. */
  sessionAuthorizerId?: string;
  /** See ComputeContext.originAuthorizerId — absent on a stack that predates it. */
  originAuthorizerId?: string;
  /** See ComputeContext.delegatedAuthorizerId — absent on a stack that predates it. */
  delegatedAuthorizerId?: string;
  /**
   * Base URL of the shared HTTP API Gateway (the cloud-data-server's stage
   * URL). Injected into per-app Lambdas as STARKEEP_CLOUD_DATA_BASE so that
   * @starkeep/app-client's cloud mode can route signed calls back through
   * `/apps/<appId>/...` on the same gateway.
   */
  apiGatewayUrl: string;
  permissionsBoundaryArn: string;
  foundationalPermissionsBoundaryArn: string;
  userDataOwnerPermissionsBoundaryArn: string;
  managerRoleArn: string;
  installDdlRoleArn: string;
  installInfraRoleArn: string;
  /**
   * The user pool and its mobile-apps client, for an app that ships a mobile
   * build: install registers the build's callback on the client, and
   * uninstall removes it. Absent for a deployment whose cloud data server
   * install predates the client.
   */
  mobileSignIn?: { userPoolId: string; mobileAppsClientId: string };
  /**
   * The platform distribution, whose two functions carry the edge's address
   * map (STA-409). Absent for a cloud data server install that predates the
   * map, which then writes no app's address to the edge.
   */
  distributionId?: string;
  /** The distribution's cloudfront.net name, where the installer asks the nearest edge. */
  cloudfrontDomain?: string;
}

/** The edge's name for the wait after an address write, or an error naming the remedy. */
function edgeNameOf(config: InstallerConfig): string {
  if (!config.cloudfrontDomain) {
    throw new Error(
      "The installer config names no cloudfrontDomain. Update the platform first: starkeep update --all.",
    );
  }
  return config.cloudfrontDomain;
}

export interface InstallInput {
  appId: string;
  manifest: AppManifest;
  zipBuffer?: Buffer;
  version: string;
  config: InstallerConfig;
  /**
   * Admin-app credentials used by the registry to authenticate to DSQL as
   * `${stackPrefix}_installer` (see registry.ts). These are the same ambient
   * creds the orchestrator inherits via roleChain — the federated session the
   * human admin established when they invoked the install. Doesn't carry
   * `expiration` because DSQL signing only needs the static fields; the
   * orchestrator's role-chained creds carry it but this surface is broader.
   */
  registryCredentials: RegistryCredentials;
  /**
   * Set by built-in install wrappers (currently Starkeep Drive) to claim a
   * reserved app id. Third-party installs leave it unset and are rejected on
   * reserved ids.
   */
  allowReservedAppId?: boolean;
  /**
   * The surfaces to install on top of the data side. Omitted, every surface
   * the manifest offers ({@link manifestSurfaces}); empty, the data side
   * alone. A surface the manifest does not offer is refused.
   */
  surfaces?: readonly AppSurface[];
  /**
   * The app folder a web install deploys from. The install records the
   * folder's `sourceFingerprint` (see app-discovery), so Admin can tell when
   * the folder's code moves past the deployed copy.
   */
  webSourceDir?: string;
  /**
   * The folder the install builds from, whatever its surfaces. The install
   * records its repository's commit (`deployed-source.ts`), which the deploy
   * guard and `starkeep cloud status` read. Omitted, the install records no
   * commit.
   */
  sourceDir?: string;
  /**
   * The web app's address (STA-95, `own-address-sync.ts`): the cloud
   * operator's choice, null for the default, and the own address the app
   * answers on, such as `dice.cloud.example.com`, null for the shared
   * address. The install records both, then publishes the edge's address
   * map and waits for the distribution. The caller checks that the
   * deployment can serve the own address and that the map has room.
   * `answeredBefore` says the web app already answered on an address before
   * this install, so a change of address counts as a move (APP-LIFE-293).
   * Omitted, as for an install without the web app, the address stays as
   * recorded.
   */
  address?: {
    choice: AddressChoice | null;
    ownAddress: string | null;
    answeredBefore?: boolean;
  };
  /** How the wait for the edge polls. Tests pass a fake edge and a sleep that returns at once. */
  edgeWait?: EdgeWait;
}

export interface RegistryCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface UninstallInput {
  appId: string;
  manifest: AppManifest;
  config: InstallerConfig;
  registryCredentials: RegistryCredentials;
  /**
   * Remove only these surfaces and keep the data side, which the other
   * surface or the desktop's sync may still use. Omitted, uninstall removes
   * the app entirely: every surface, its access to data and the registry row.
   * Either way the app's own data stays; `cli:delete-app-data` deletes it.
   */
  surfaces?: readonly AppSurface[];
}

export type { AppSurface };

/**
 * The surfaces a manifest offers: the web app when it declares compute or a
 * public site, the mobile app when it declares an Android build. Drive offers
 * neither.
 */
export function manifestSurfaces(manifest: AppManifest): AppSurface[] {
  const out: AppSurface[] = [];
  const ir = manifest.infraRequirements;
  if (ir.compute.enabled || ir.publicSite) out.push("web");
  if (manifest.mobile?.android) out.push("mobile");
  return out;
}

/** `requested`, or every surface the manifest offers; throws on one it does not. */
function resolveSurfaces(
  appId: string,
  manifest: AppManifest,
  requested: readonly AppSurface[] | undefined,
): readonly AppSurface[] {
  const offered = manifestSurfaces(manifest);
  if (requested === undefined) return offered;
  for (const surface of requested) {
    if (!offered.includes(surface)) {
      throw new Error(
        surface === "web"
          ? `${appId}'s manifest declares no compute and no public site, so it has no web app to install`
          : `${appId}'s manifest declares no mobile build`,
      );
    }
  }
  return requested;
}

/**
 * The install ledger's mark that an install started to upload the app's public
 * site and none has removed it since. `upload_static_assets` cannot say so,
 * because an app's build files record that step too.
 */
const PUBLIC_SITE_MAY_BE_UP = "public_site_may_be_up";

export interface InstallResult {
  appRoleArn: string;
  receipt: InstallReceipt | null;
}

async function runStep(
  registry: Registry,
  appId: string,
  operation: "install" | "uninstall",
  stepName: string,
  done: Set<string>,
  fn: () => Promise<void>,
  opts?: { alwaysRun?: boolean },
): Promise<void> {
  // Most steps are skipped once recorded "done" so a resumed install doesn't
  // repeat completed (and possibly non-idempotent) work. A step flagged
  // alwaysRun reconciles every time instead — used where the desired cloud
  // state can drift from a completed record (e.g. the local HMAC secret was
  // re-minted) and the step is cheap and idempotent.
  if (!opts?.alwaysRun && done.has(stepName)) return;
  await registry.recordStep(appId, operation, stepName, "pending");
  try {
    await fn();
    await registry.recordStep(appId, operation, stepName, "done");
    done.add(stepName);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await registry.recordStep(appId, operation, stepName, "failed", msg);
    throw err;
  }
}

export async function installApp(input: InstallInput): Promise<InstallResult> {
  assertCloudInstallableAppId(input.appId);
  if (!input.allowReservedAppId) assertNotReservedAppId(input.appId);
  const { config } = input;
  const registry = createDsqlRegistry({
    hostname: config.dsqlHostname,
    region: config.region,
    stackPrefix: config.stackPrefix,
    credentials: input.registryCredentials,
  });
  try {
    return await installAppInner(input, registry);
  } finally {
    await registry.close();
  }
}

async function installAppInner(input: InstallInput, registry: Registry): Promise<InstallResult> {
  const { appId, manifest, zipBuffer, config } = input;
  const ir = manifest.infraRequirements;
  // Every install creates the data side: the HMAC secret, the data role, the
  // DDL, the `.keep` marker and the registry row. The web app adds the exec
  // role, the bundle and the compute stack; the mobile app adds the Android
  // identity and the callback.
  const surfaces = resolveSurfaces(appId, manifest, input.surfaces);
  const web = surfaces.includes("web");
  // A web app with a public site and no compute has no Lambda: no exec role,
  // no bundle in the artifacts bucket and no compute stack.
  const compute = web && ir.compute.enabled;
  // Taken after the CLI's dependency install and bundle build, so the
  // fingerprint covers a lockfile the install rewrote.
  const webSourceHash = web && input.webSourceDir ? sourceFingerprint(input.webSourceDir) : null;
  const source = input.sourceDir ? sourceCommitOf(input.sourceDir) : null;
  // Resolved before any step, so a mobile app on a deployment with no
  // mobile-apps client fails before it changes anything.
  const mobileCallback = surfaces.includes("mobile")
    ? mobileCallbackTarget(manifest, config)
    : null;
  // Read before any step, so a bundle the installer would refuse changes
  // nothing: a missing bundleAssetsDir, or a file too large for the Lambda to serve.
  const staticAssets = web && zipBuffer ? collectStaticAssets(manifest, zipBuffer) : [];
  const linkPage = web && zipBuffer ? readPublicLinkPage(manifest, zipBuffer) : undefined;
  // Which side of the app assets bucket this install is on. An install whose
  // manifest does not use the bucket deletes whatever the bucket still holds
  // for the app, because those files are public paths no manifest names. The
  // bucket decides that, not the last recorded manifest: an install that
  // failed after its upload recorded none, and one that touched no web surface
  // recorded a manifest without deleting anything. A deployment whose
  // bootstrap stack predates the bucket reads as holding nothing.
  const usesAssetsBucket = web && manifestUsesAppAssetsBucket(manifest);
  // Before the first change: an install that the cloud's database cannot hold
  // would stop halfway through its tables.
  const database = await registry.cloudTables();
  const sharedNames = (keep: (table: AppSharedTable) => boolean) =>
    (ir.appSharedData?.tables ?? []).filter(keep).map((table) => table.name);
  const filesFor = (keeper: SharedFileKeeper) => keepsFilesFor(ir.appSharedData?.files, keeper);
  const refusal = appTablesRefusal(
    {
      appId,
      stackPrefix: config.stackPrefix,
      personal: tablesOfApp(ir.appSpecificSyncable, filesFor("everyone") || filesFor("groups")),
      shared: sharedNames((table) => table.in !== "groups"),
      groups: sharedNames((table) => table.in === "groups"),
      groupFiles: filesFor("groups"),
    },
    database,
  );
  if (refusal) throw new Error(refusal);
  const problems = tableChangeProblems(
    await registry.storedTables(appId),
    manifest,
    (await registry.storedManifest(appId))?.version,
  );
  if (problems.length > 0) throw new Error(problems.join("\n"));
  // The install brings the app back, so an earlier uninstall's recorded
  // progress describes resources this install may make again. Left in place,
  // those records would make the next uninstall skip their teardown and leave
  // the compute stack and the site up (STA-299). Before the first step, so an
  // install that fails part-way leaves a clean uninstall ledger too.
  await registry.clearSteps(appId, "uninstall");
  const done = await registry.getCompletedSteps(appId, "install");
  const thirdParty = !RESERVED_APP_IDS.has(appId);
  // A manifest that dropped compute takes the Lambda with it. The ledger says
  // whether an install ever made one, and an uninstall forgets the ledger.
  const removesCompute =
    thirdParty &&
    !ir.compute.enabled &&
    (done.has("create_iam_exec_role") || done.has("install_compute_stack"));
  // An install that leaves the web surface alone still takes down a site its
  // manifest dropped. It leaves the build files, which the installed Lambda's
  // pages may still name. Only for an app whose site may be up, which the
  // ledger says: opening the infra bracket waits for IAM to propagate.
  const dropsSiteOnly =
    !web && !ir.publicSite && !removesCompute && done.has(PUBLIC_SITE_MAY_BE_UP);
  // alwaysRun, for the steps that take down what a manifest dropped: an app can
  // drop it more than once, and the temp policy goes at the end of every run.
  const installStep: StepRunner = (name, fn) =>
    runStep(registry, appId, "install", name, done, fn, { alwaysRun: true });

  const managerCreds = await roleChain([config.managerRoleArn]);

  const appRoleArn = `arn:aws:iam::${config.accountId}:role/${config.stackPrefix}-app-${appId}-role`;
  // What the app's Lambdas actually run as. The data role above is what the
  // broker assumes into on their behalf — see createAppExecRole.
  const appExecRoleArn = `arn:aws:iam::${config.accountId}:role/${appExecRoleName(config.stackPrefix, appId)}`;

  // SSM provisioning step: create the app's HMAC secret at
  // /${stackPrefix}/app-creds/${appId}, once. The app's own Lambdas sign with
  // it and the cloud-data-server verifier checks against it; nothing on the
  // operator's machine does — the desktop's sync supervisor presents the device
  // token — so the cloud install needs nothing from a local install.
  //
  // Every surface gets it, not just the web app: the cloud-data-server reads the
  // parameter's existence as "this app is installed" (the signed-in-device
  // branch refuses an app without one), so a mobile-only app or Drive without it
  // would turn the desktop's channel away.
  //
  // alwaysRun: the put is create-only, so re-running it keeps the live secret
  // and only recreates one that was deleted out from under the ledger.
  await runStep(
    registry,
    appId,
    "install",
    "put_app_creds_parameter",
    done,
    () =>
      ensureAppCredsParameter({
        stackPrefix: config.stackPrefix,
        appId,
        region: config.region,
        awsCreds: managerCreds,
      }).then(() => undefined),
    { alwaysRun: true },
  );

  // alwaysRun: a role made by an older install keeps that install's trust and
  // inline policies until something rewrites them. createAppRole rewrites
  // both on a role that exists, so every reinstall carries the current ones.
  await runStep(
    registry,
    appId,
    "install",
    "create_iam_role",
    done,
    async () => {
      await createAppRole({
        stackPrefix: config.stackPrefix,
        appId,
        accountId: config.accountId,
        permissionsBoundaryArn: config.permissionsBoundaryArn,
        foundationalPermissionsBoundaryArn: config.foundationalPermissionsBoundaryArn,
        userDataOwnerPermissionsBoundaryArn: config.userDataOwnerPermissionsBoundaryArn,
        fileAccess: ir.fileAccess,
        fileAccessAll: ir.fileAccessAll,
        brokerPower: ir.brokerPower,
        managerCreds,
      });
    },
    { alwaysRun: true },
  );

  // The app's Lambda execution identity, separate from the data role above.
  // Handlers run as this: logs, their own HMAC credential, their own sibling
  // functions — no S3, no DSQL, no sts:AssumeRole. The data role has those
  // powers, and only the broker can reach them.
  //
  // Only for the web app. Without it (and Starkeep Drive has none) there is
  // no Lambda to run, and a role that can read the HMAC credential existing
  // for nothing to use is surface with no purpose.
  if (compute) {
    await runStep(registry, appId, "install", "create_iam_exec_role", done, async () => {
      await createAppExecRole({
        stackPrefix: config.stackPrefix,
        appId,
        accountId: config.accountId,
        permissionsBoundaryArn: config.permissionsBoundaryArn,
        foundationalPermissionsBoundaryArn: config.foundationalPermissionsBoundaryArn,
        userDataOwnerPermissionsBoundaryArn: config.userDataOwnerPermissionsBoundaryArn,
        managerCreds,
      });
    });
  }

  // alwaysRun on attach, DDL and detach: a redeploy applies the manifest's
  // schema, so a table, index, grant or label key added since the first install
  // reaches an installed app.
  // Every statement runAppInstallDdl issues is idempotent. The DDL needs the
  // temp policy, which the detach below removes at the end of every run, so the
  // three re-run together; the DDL alone would meet AccessDenied until its
  // retry budget ends.
  await runStep(
    registry,
    appId,
    "install",
    "attach_temp_install_ddl_policy",
    done,
    () => attachTempInstallDdlPolicy(config.stackPrefix, appId, managerCreds),
    { alwaysRun: true },
  );

  await runStep(
    registry,
    appId,
    "install",
    "run_dsql_ddl",
    done,
    async () => {
      const ddlCreds = await roleChain([config.managerRoleArn, config.installDdlRoleArn]);
      const dsqlOpts: DsqlDdlOptions = {
        hostname: config.dsqlHostname,
        region: config.region,
        stackPrefix: config.stackPrefix,
        accountId: config.accountId,
        credentials: ddlCreds,
      };
      await runAppInstallDdl(
        dsqlOpts,
        appId,
        ir.fileAccess,
        ir.fileAccessAll,
        ir.appSpecificSyncable.tables,
        ir.appSpecificSyncable.files,
        ir.labelKeys,
        ir.publicSharing,
        ir.appSharedData?.tables,
        filesFor("everyone"),
        filesFor("groups"),
      );
      // In this step, because binding the role again needs the DDL rights that
      // the next step takes away.
      await ensureAppSignIn(dsqlOpts, appId, {
        roleId: await appRoleId(config.stackPrefix, appId, managerCreds),
        open: () => roleChain([config.managerRoleArn, appRoleArn], { assumeAttempts: 1 }),
      });
    },
    { alwaysRun: true },
  );

  await runStep(
    registry,
    appId,
    "install",
    "detach_temp_install_ddl_policy",
    done,
    () => detachTempInstallDdlPolicy(config.stackPrefix, appId, managerCreds),
    { alwaysRun: true },
  );

  // App creds: derived fresh (not persisted) — always re-assume on resume.
  // The per-app role's runtime policy (attached at createAppRole time) covers
  // the data-plane writes done by this orchestrator step (put_s3_keep_file).
  // A reinstall creates the role again under the name the uninstall deleted,
  // and a session minted then can stay refused, so the write assumes the role
  // again after each refusal, one attempt per hop inside its retry (STA-307).
  await runStep(registry, appId, "install", "put_s3_keep_file", done, () =>
    putAppKeepFile(config.stackPrefix, appId, config.filesBucket, config.region, () =>
      roleChain([config.managerRoleArn, appRoleArn], { assumeAttempts: 1 }),
    ),
  );

  let receipt: InstallReceipt | null = null;
  let edge: CloudFrontSender | undefined;
  if (web) {
    // install-infra owns the install-time AWS-provisioning grants (bundle
    // upload + Pulumi up). Attach the per-app temp policy on install-infra,
    // run upload + compute stack as install-infra, then detach. The web app
    // is compute, a public site, or both; a site-only app uploads its site's
    // files and skips the Lambda's bundle and stack.
    // alwaysRun: the temp policy is detached at the end of every run (see the
    // matching detach step below), so on a resume/redeploy — where the ledger
    // already has this step "done" from the first install — a skipped attach
    // would leave install-infra with no grant, and the alwaysRun upload_bundle
    // + install_compute_stack steps below (which run under install-infra) would
    // fail with AccessDenied. Attach is idempotent (PutRolePolicy overwrites).
    await runStep(
      registry,
      appId,
      "install",
      "attach_temp_install_infra_policy",
      done,
      () =>
        attachTempInstallInfraPolicy(
          config.stackPrefix,
          appId,
          config.accountId,
          config.region,
          managerCreds,
          config.distributionId,
        ),
      { alwaysRun: true },
    );

    const infraCreds: AwsCredentials = await roleChain([
      config.managerRoleArn,
      config.installInfraRoleArn,
    ]);

    if (zipBuffer) {
      // alwaysRun: a redeploy must re-upload the freshly-built bundle even
      // though the step is already "done" from the first install — otherwise
      // the Lambda keeps serving the original code and Redeploy is a no-op.
      // Idempotent: it overwrites the same apps/<appId>/latest/dist.zip key.
      // Only the Lambda reads the bundle, so a site-only app skips it.
      if (compute) {
        await runStep(
          registry,
          appId,
          "install",
          "upload_bundle",
          done,
          () =>
            uploadAppBundle(
              config.stackPrefix,
              appId,
              config.artifactsBucket,
              zipBuffer,
              config.region,
              infraCreds,
            ),
          { alwaysRun: true },
        );
      }

      // Before the compute stack, so the new Lambda never serves a shell that
      // names a file CloudFront cannot find yet. alwaysRun for the same reason
      // as upload_bundle: a redeploy ships new files. Only with a bundle in
      // hand, because without one there is nothing new to upload.
      if (usesAssetsBucket) {
        // Before the upload, because one that fails halfway has published pages.
        if (ir.publicSite) {
          await registry.recordStep(appId, "install", PUBLIC_SITE_MAY_BE_UP, "done");
        }
        await runStep(
          registry,
          appId,
          "install",
          "upload_static_assets",
          done,
          () =>
            uploadStaticAssets(
              appId,
              appAssetsBucketName(config.stackPrefix, config.accountId, config.region),
              staticAssets,
              config.region,
              infraCreds,
            ),
          { alwaysRun: true },
        );
      }
    }

    // alwaysRun: Pulumi up is the reconcile that actually pushes new code and
    // routes. Skipping it on a redeploy (because the first install recorded
    // it "done") is why Redeploy never updated the app. Idempotent: a
    // no-change up is a cheap no-op; a changed bundleHash/manifest updates the
    // Lambda code and API Gateway routes. A site-only app has no compute to
    // reconcile.
    if (compute) {
      await runStep(
        registry,
        appId,
        "install",
        "install_compute_stack",
        done,
        async () => {
          const bundleHash = zipBuffer
            ? createHash("sha256").update(zipBuffer).digest("base64")
            : undefined;
          const computeCtx: ComputeContext = {
            stackPrefix: config.stackPrefix,
            appId,
            appRoleArn,
            appExecRoleArn,
            apiGatewayId: config.apiGatewayId,
            apiGatewayExecutionArn: config.apiGatewayExecutionArn,
            apiGatewayUrl: config.apiGatewayUrl,
            authorizerId: config.authorizerId,
            ...(config.sessionAuthorizerId
              ? { sessionAuthorizerId: config.sessionAuthorizerId }
              : {}),
            ...(config.originAuthorizerId ? { originAuthorizerId: config.originAuthorizerId } : {}),
            ...(config.delegatedAuthorizerId
              ? { delegatedAuthorizerId: config.delegatedAuthorizerId }
              : {}),
            region: config.region,
            accountId: config.accountId,
            pulumiStateBucket: config.pulumiStateBucket,
            artifactsBucket: config.artifactsBucket,
            dsqlHostname: config.dsqlHostname,
            filesBucket: config.filesBucket,
            infraCreds,
            bundleHash,
          };
          receipt = await installComputeStack(manifest, computeCtx);
        },
        { alwaysRun: true },
      );
    }

    // The map's write runs after `record_address` below, under this run's
    // temp install-infra grant, which the install detaches last. Its calls
    // retry on a new session while IAM propagates the grant (STA-297).
    if (config.distributionId) {
      edge = installInfraCloudFront([config.managerRoleArn, config.installInfraRoleArn]);
    }

    // The app does not use the bucket, so any files there are public paths no
    // manifest names any more. After the compute stack, because the old
    // Lambda's shell names them until the new one replaces it. alwaysRun: the
    // ledger keeps "done" from an earlier install, and an app can stop using
    // the bucket more than once.
    if (zipBuffer && !usesAssetsBucket) {
      await runStep(
        registry,
        appId,
        "install",
        "delete_static_assets",
        done,
        () =>
          deleteStaticAssets(
            appId,
            appAssetsBucketName(config.stackPrefix, config.accountId, config.region),
            config.region,
            installInfraOpener(config),
          ),
        { alwaysRun: true },
      );
    }

    // After the uploads, so a visitor of a kept site never finds it gone. Under
    // the policy this bracket already holds: attaching the uninstall policy
    // right after a detach lets the readiness probes pass on the old grant,
    // which then lapses in the middle of the destroy.
    if (removesCompute) {
      await tearDownCompute(appId, config, installStep, infraCreds, { keepSite: true });
    }
  }

  // An install that leaves the web surface alone opens the bracket itself, for
  // what the manifest dropped.
  if (!web && (removesCompute || dropsSiteOnly)) {
    await installStep("attach_temp_install_infra_policy", () =>
      attachTempInstallInfraPolicy(
        config.stackPrefix,
        appId,
        config.accountId,
        config.region,
        managerCreds,
      ),
    );
    const infraCreds: AwsCredentials = await roleChain([
      config.managerRoleArn,
      config.installInfraRoleArn,
    ]);
    if (removesCompute) {
      await tearDownCompute(appId, config, installStep, infraCreds, {
        keepSite: ir.publicSite !== undefined,
      });
    } else {
      await installStep("delete_public_site", () =>
        deletePublicSiteFiles(
          appId,
          appAssetsBucketName(config.stackPrefix, config.accountId, config.region),
          config.region,
          installInfraOpener(config),
        ),
      );
    }
    await installStep("detach_temp_install_infra_policy", () =>
      detachTempInstallInfraPolicy(config.stackPrefix, appId, managerCreds),
    );
  }

  // The site is gone by here: a web install's upload or delete removed it, and
  // so did the steps above. A web install with no bundle removes nothing.
  if (!ir.publicSite && (!web || zipBuffer) && done.has(PUBLIC_SITE_MAY_BE_UP)) {
    await registry.recordStep(appId, "install", PUBLIC_SITE_MAY_BE_UP, "pending");
  }

  if (removesCompute) {
    await installStep("delete_iam_exec_role", () =>
      deleteAppExecRoleWithPolicies(config.stackPrefix, appId, managerCreds),
    );
    // The ledger must stop saying the app has a Lambda: a manifest that turns
    // compute back on needs its exec role created again.
    for (const made of ["create_iam_exec_role", "install_compute_stack"]) {
      await registry.recordStep(appId, "install", made, "pending");
    }
  }

  // alwaysRun: the read-modify-write leaves every other app's callback alone,
  // and a cloud data server reinstall keeps the list, so re-adding is cheap
  // and repairs a callback a console edit removed.
  if (mobileCallback) {
    await runStep(
      registry,
      appId,
      "install",
      "add_mobile_callback",
      done,
      () => setMobileAppCallback(mobileCallback.pool, mobileCallback.scheme, true),
      { alwaysRun: true },
    );
  }

  const storedLinkPage =
    linkPage !== undefined && database.upgrades.includes(PUBLIC_LINK_PAGE_MIGRATION_ID)
      ? [linkPage]
      : [];
  // alwaysRun: the row records which surfaces are installed, and an install
  // that adds a surface to an installed app must record it. The page of the
  // public links goes with the manifest that declares it, after the upload of
  // the script files that it names. A cloud database without the upgrade keeps
  // none, and the app's own page then opens each link.
  await runStep(
    registry,
    appId,
    "install",
    "register_app",
    done,
    () => registry.registerApp(manifest, appId, surfaces, webSourceHash, source, ...storedLinkPage),
    { alwaysRun: true },
  );

  const address = surfaces.includes("web") ? input.address : undefined;
  if (address) {
    await runStep(
      registry,
      appId,
      "install",
      "record_address",
      done,
      async () => {
        await registry.recordAddressChoice(appId, address.choice);
        await registry.recordOwnAddress(
          appId,
          address.ownAddress,
          address.answeredBefore ? new Date() : undefined,
        );
      },
      { alwaysRun: true },
    );
  }

  // After the record, as `set-cloud-app-address` does: the map comes from
  // the registry, so a failure in between leaves the registry ahead of the
  // edge, and the next write or platform update publishes it. Waits until
  // the nearest edge serves the map (STA-409). alwaysRun:
  // an address change rewrites it.
  const cloudFront = edge;
  const distributionId = config.distributionId;
  if (address && cloudFront && distributionId) {
    await runStep(
      registry,
      appId,
      "install",
      "write_own_address",
      done,
      async () => {
        await publishAddressMap({
          client: cloudFront,
          stackPrefix: config.stackPrefix,
          rows: () => registry.ownAddressRows(),
        });
        await waitUntilEdgeServes(
          {
            client: cloudFront,
            stackPrefix: config.stackPrefix,
            cloudfrontDomain: edgeNameOf(config),
          },
          input.edgeWait,
        );
      },
      { alwaysRun: true },
    );
  }

  // Last, after the map's write, which runs under this policy's grant.
  // alwaysRun: mirror the attach above — the policy is re-attached on every
  // run, so it must be torn down on every run too (never left dangling on
  // install-infra after the install completes). Idempotent: detach tolerates
  // an already-absent policy.
  if (web) {
    await runStep(
      registry,
      appId,
      "install",
      "detach_temp_install_infra_policy",
      done,
      () => detachTempInstallInfraPolicy(config.stackPrefix, appId, managerCreds),
      { alwaysRun: true },
    );
  }

  return { appRoleArn, receipt };
}

export async function uninstallApp(input: UninstallInput): Promise<void> {
  const { config } = input;
  const registry = createDsqlRegistry({
    hostname: config.dsqlHostname,
    region: config.region,
    stackPrefix: config.stackPrefix,
    credentials: input.registryCredentials,
  });
  try {
    await uninstallAppInner(input, registry);
  } finally {
    await registry.close();
  }
}

async function uninstallAppInner(input: UninstallInput, registry: Registry): Promise<void> {
  const { appId, manifest, config } = input;
  const ir = manifest.infraRequirements;
  const done = await registry.getCompletedSteps(appId, "uninstall");

  const managerCreds = await roleChain([config.managerRoleArn]);

  if (input.surfaces !== undefined) {
    await removeSurfacesInner(input, input.surfaces, registry, done, managerCreds);
    return;
  }

  // Uninstall keeps the app's data and records it in platform.retained_app_data.
  // A cluster whose shared schema predates that table could not record it, so
  // the uninstall stops here, before it changes anything, and says how to fix
  // it. Skipping the record would leave kept data that nothing lists.
  await registry.listRetainedAppData();

  // Whatever the stored manifest says: a manifest can drop its site or its
  // compute after an install published them, and an uninstall leaves nothing
  // of either behind. The stack's teardown tolerates a stack that never
  // existed, and an empty bucket prefix deletes nothing. A built-in app, such
  // as Drive, can never have had either.
  if (!RESERVED_APP_IDS.has(appId)) {
    await removeComputeSteps(
      appId,
      config,
      uninstallStep(registry, appId, done),
      managerCreds,
      registry,
    );
  }

  // The app's files under apps/<appId>/ in the files bucket stay, as its
  // schema does. `cli:delete-app-data` deletes both.

  await runStep(registry, appId, "uninstall", "attach_temp_install_ddl_policy", done, () =>
    attachTempInstallDdlPolicy(config.stackPrefix, appId, managerCreds),
  );

  await runStep(registry, appId, "uninstall", "run_dsql_uninstall_ddl", done, async () => {
    const ddlCreds = await roleChain([config.managerRoleArn, config.installDdlRoleArn]);
    const dsqlOpts: DsqlDdlOptions = {
      hostname: config.dsqlHostname,
      region: config.region,
      stackPrefix: config.stackPrefix,
      accountId: config.accountId,
      credentials: ddlCreds,
    };
    await runAppUninstallDdl(dsqlOpts, appId, manifest.name, ir.fileAccess, ir.fileAccessAll);
  });

  await runStep(registry, appId, "uninstall", "detach_temp_install_ddl_policy", done, () =>
    detachTempInstallDdlPolicy(config.stackPrefix, appId, managerCreds),
  );

  const mobileCallback = config.mobileSignIn ? mobileCallbackTarget(manifest, config) : null;
  if (mobileCallback) {
    await runStep(registry, appId, "uninstall", "remove_mobile_callback", done, () =>
      setMobileAppCallback(mobileCallback.pool, mobileCallback.scheme, false),
    );
  }

  // Takes the Android identity with the row.
  await runStep(registry, appId, "uninstall", "delete_app_registry", done, () =>
    registry.deleteAppRegistryEntry(appId),
  );

  await runStep(registry, appId, "uninstall", "delete_iam_role", done, () =>
    // The app role carries inline policies (runtime, broker-power); DeleteRole
    // fails with DeleteConflict unless they're removed first.
    deleteAppRoleWithPolicies(config.stackPrefix, appId, managerCreds),
  );

  // Unconditional, unlike the create side. An app can be uninstalled after its
  // manifest changed, and `deleteAppExecRoleWithPolicies` tolerates a role that
  // was never created — which is also what makes it safe for an app installed
  // before the split existed.
  await runStep(registry, appId, "uninstall", "delete_iam_exec_role", done, () =>
    deleteAppExecRoleWithPolicies(config.stackPrefix, appId, managerCreds),
  );

  await runStep(registry, appId, "uninstall", "delete_app_creds_parameter", done, () =>
    deleteAppCredsParameter({
      stackPrefix: config.stackPrefix,
      appId,
      region: config.region,
      awsCreds: managerCreds,
    }),
  );

  // Unlike its rows and files, an app's users' vault secrets do not outlive
  // it: they are credentials for the app's own third-party services, and a
  // reinstall starts without them. Its own step, so a rerun finishes the
  // sweep.
  await runStep(registry, appId, "uninstall", "delete_app_vault", done, async () => {
    await deleteAppVault({
      stackPrefix: config.stackPrefix,
      appId,
      region: config.region,
      awsCreds: managerCreds,
    });
  });

  // delete_app_registry already forgot the ledger, but every step after it
  // recorded itself again. Left in place, those records would make the next
  // uninstall of a reinstalled app skip them, and leave the registry entry,
  // both roles and the HMAC secret behind.
  await registry.clearSteps(appId);
}

/**
 * Remove `surfaces` and keep the data side: the role, the schema, the grants,
 * the namespace, the files and the HMAC secret, which the other surface or the
 * desktop's sync may still use. The web app takes its compute stack, bundle
 * and exec role with it; the mobile app takes its callback and its Android
 * identity, so the broker refuses its keys at once.
 *
 * Not checked against the manifest, so a surface whose declaration the
 * manifest has since dropped can still be removed.
 */
async function removeSurfacesInner(
  input: UninstallInput,
  surfaces: readonly AppSurface[],
  registry: Registry,
  done: Set<string>,
  managerCreds: AwsCredentials,
): Promise<void> {
  const { appId, manifest, config } = input;
  if (surfaces.includes("web")) {
    await removeComputeSteps(
      appId,
      config,
      uninstallStep(registry, appId, done),
      managerCreds,
      registry,
    );
    await runStep(registry, appId, "uninstall", "delete_iam_exec_role", done, () =>
      deleteAppExecRoleWithPolicies(config.stackPrefix, appId, managerCreds),
    );
  }
  if (surfaces.includes("mobile")) {
    const mobileCallback = config.mobileSignIn ? mobileCallbackTarget(manifest, config) : null;
    if (mobileCallback) {
      await runStep(registry, appId, "uninstall", "remove_mobile_callback", done, () =>
        setMobileAppCallback(mobileCallback.pool, mobileCallback.scheme, false),
      );
    }
  }
  await runStep(registry, appId, "uninstall", "remove_surfaces", done, async () => {
    await registry.removeSurfaces(appId, surfaces);
    // The choice stays, so reinstalling the web app puts it back where it was.
    if (surfaces.includes("web")) await registry.recordOwnAddress(appId, null);
  });
  // The uninstall ledger would skip tearing down a compute stack installed
  // again later, and once the web app is gone the install ledger would skip
  // re-creating the exec role. While the web app stays, the install ledger
  // stays too: an install reads it to learn that the app has a Lambda to
  // remove when the manifest drops compute.
  if (surfaces.includes("web")) await registry.clearSteps(appId);
  else await registry.clearSteps(appId, "uninstall");
}

/**
 * Opens a new install-infra session on each call, for a step that retries on a
 * new session while IAM propagates a temp policy attached a moment before.
 * One attempt per hop: both roles exist since bootstrap, and the step's retry
 * bounds the wait.
 */
function installInfraOpener(config: InstallerConfig): () => Promise<AwsCredentials> {
  return () =>
    roleChain([config.managerRoleArn, config.installInfraRoleArn], { assumeAttempts: 1 });
}

/** Runs one recorded step of the operation it belongs to. */
type StepRunner = (name: string, fn: () => Promise<void>) => Promise<void>;

function uninstallStep(registry: Registry, appId: string, done: Set<string>): StepRunner {
  return (name, fn) => runStep(registry, appId, "uninstall", name, done, fn);
}

/** Remove the web app's compute stack and served files, in an uninstall's own infra bracket. */
async function removeComputeSteps(
  appId: string,
  config: InstallerConfig,
  step: StepRunner,
  managerCreds: AwsCredentials,
  registry: Registry,
): Promise<void> {
  await step("attach_temp_uninstall_infra_policy", () =>
    attachTempUninstallInfraPolicy(
      config.stackPrefix,
      appId,
      config.accountId,
      config.region,
      managerCreds,
      config.distributionId,
    ),
  );

  const infraCreds: AwsCredentials = await roleChain([
    config.managerRoleArn,
    config.installInfraRoleArn,
  ]);

  await tearDownCompute(appId, config, step, infraCreds);

  // After the compute stack, under the grant attached above: the map drops
  // the app, which the registry still lists until the uninstall's last
  // steps. Uninstall only; an install whose manifest drops compute keeps the
  // app's recorded address. No wait: the app is gone either way.
  const distributionId = config.distributionId;
  if (distributionId) {
    await step("forget_own_address", () =>
      publishAddressMap({
        client: installInfraCloudFront([config.managerRoleArn, config.installInfraRoleArn]),
        stackPrefix: config.stackPrefix,
        rows: async () => (await registry.ownAddressRows()).filter((r) => r.appId !== appId),
      }),
    );
  }

  await step("detach_temp_uninstall_infra_policy", () =>
    detachTempUninstallInfraPolicy(config.stackPrefix, appId, managerCreds),
  );

  // An install that failed keeps its policy for its rerun (STA-482). After the
  // teardown, whose probes could otherwise pass on rights about to lapse.
  await step("detach_temp_install_infra_policy", () =>
    detachTempInstallInfraPolicy(config.stackPrefix, appId, managerCreds),
  );
}

/**
 * Tear down the web app's compute stack, bundle and served files, as
 * install-infra, under a temp policy the caller attached. An install whose
 * manifest dropped compute and kept the public site keeps the site's files.
 */
async function tearDownCompute(
  appId: string,
  config: InstallerConfig,
  step: StepRunner,
  infraCreds: AwsCredentials,
  { keepSite = false }: { keepSite?: boolean } = {},
): Promise<void> {
  const appRoleArn = `arn:aws:iam::${config.accountId}:role/${config.stackPrefix}-app-${appId}-role`;
  // What the app's Lambdas actually run as. The data role above is what the
  // broker assumes into on their behalf — see createAppExecRole.
  const appExecRoleArn = `arn:aws:iam::${config.accountId}:role/${appExecRoleName(config.stackPrefix, appId)}`;

  await step("uninstall_compute_stack", () => {
    const computeCtx: ComputeContext = {
      stackPrefix: config.stackPrefix,
      appId,
      appRoleArn,
      appExecRoleArn,
      apiGatewayId: config.apiGatewayId,
      apiGatewayExecutionArn: config.apiGatewayExecutionArn,
      apiGatewayUrl: config.apiGatewayUrl,
      authorizerId: config.authorizerId,
      ...(config.sessionAuthorizerId ? { sessionAuthorizerId: config.sessionAuthorizerId } : {}),
      ...(config.originAuthorizerId ? { originAuthorizerId: config.originAuthorizerId } : {}),
      ...(config.delegatedAuthorizerId
        ? { delegatedAuthorizerId: config.delegatedAuthorizerId }
        : {}),
      region: config.region,
      accountId: config.accountId,
      pulumiStateBucket: config.pulumiStateBucket,
      artifactsBucket: config.artifactsBucket,
      dsqlHostname: config.dsqlHostname,
      filesBucket: config.filesBucket,
      infraCreds,
    };
    return uninstallComputeStack(computeCtx);
  });

  // Both deletions take a new install-infra session after each refusal, while
  // IAM propagates the temp policy the caller attached (STA-312).
  await step("delete_s3_artifacts", () =>
    deleteAppArtifactsObjects(
      appId,
      config.artifactsBucket,
      config.region,
      installInfraOpener(config),
    ),
  );

  await step("delete_static_assets", () =>
    (keepSite ? deleteBuildFiles : deleteStaticAssets)(
      appId,
      appAssetsBucketName(config.stackPrefix, config.accountId, config.region),
      config.region,
      installInfraOpener(config),
    ),
  );
}

// Re-export so call sites (cli scripts, admin-web) can name the SSM parameter
// without reaching into ./app-creds directly.
export { appCredsParameterName };

/**
 * Does this manifest serve files from the app assets bucket: a handler's
 * build output, or a public site? A handler counts only with compute on,
 * because with compute off the app has no Lambda whose pages could load the
 * files (`collectStaticAssets` reads the same rule).
 */
function manifestUsesAppAssetsBucket(manifest: AppManifest): boolean {
  const { compute, publicSite } = manifest.infraRequirements;
  if (publicSite) return true;
  return compute.enabled && compute.handlers.some(handlerUsesAppAssetsBucket);
}
