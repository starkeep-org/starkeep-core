/**
 * Install, reinstall or update the cloud data server: the foundational
 * infrastructure (DSQL, the files bucket, Lambda, API Gateway, CloudFront)
 * and the cloud schema. Writes the install's outputs to `config.json`.
 */
import { isDeploymentName } from "@starkeep/aws-bootstrap";
import { deriveInstallerArns } from "../app-cli-config";
import { installCloudDataServer, type CloudDataServerInstallOutputs } from "../builtin-installs";
import { customDomainInstallInput, nextCustomDomainConfig } from "../custom-domain";
import { checkCostReport, COST_REPORT_DENIED_MESSAGE, costReportRefusal } from "../cost-report";
import { ensurePulumiPassphrase } from "../pulumi-passphrase";
import type { Operation } from "./context";
import {
  deploymentBanner,
  installerConfigPath,
  loadInstallerConfig,
  regionOf,
  requireConfigFields,
  resolveAccountId,
  writeInstallerConfig,
  type InstallerFileConfig,
} from "./config";
import { OperationError } from "./errors";
import { MigrationError } from "@starkeep/storage-adapter";
import { runCommand, workspaceRoot } from "./steps";
import {
  platformFingerprint,
  readPlatformDeployRecord,
  sourceCommitOf,
  writePlatformDeployRecord,
  type PlatformDeployRecord,
} from "../deployed-source";
import { bootstrapVersionRefusal, readBootstrapVersion } from "../bootstrap-version";
import { PUSH_NEEDS_BOOTSTRAP_NOTE, readBootstrapCapabilities } from "../bootstrap-capabilities";
import { roleChain } from "../session";
import type { InstallerAwsCredentials } from "../aws-env";
import { assertNotBackward, comparisonNote, compareWithDeployed } from "./deploy-guard";
import type { OperationContext } from "./context";
import { readinessMessages } from "../own-address-readiness";
import {
  syncAllAddresses,
  type AddressMove,
  type HiddenOwnAddress,
  type KeptSharedApp,
  type SyncedAddresses,
  type UncheckedApp,
} from "../own-address-sync";
import { addressRoomFits, edgeFullMessage } from "../edge-address-map";
import { ownAddressEdge, ownAddressRowsOf, publishOwnAddresses } from "./edge-addresses";
import { nowInSeconds } from "../edge-address-map";
import { ADDRESS_ROUTE, DRAIN_WINDOW_SECONDS } from "../builtin-programs/edge-retired-address";
import { createDsqlRegistry, openInstallerPool, type OwnAddressRow } from "../registry";
import { readRecordedApps } from "../recorded-apps";
import type { SqlRunner } from "../dsql-migrations/state";
import { addressDeployment, appReadiness, hiddenOwnAddressRecords } from "./install-cloud-app";
import { CONNECTIONS_ROUTE } from "@starkeep/protocol-primitives";
import type { ConnectAddressOutcome } from "../connect-address";
import { settleConnectAddress, withdrawSignInAddress } from "./connect-address";
import { ensureBackups } from "../backups";
import { backupAwsFor, ensureResult, type EnsureBackupsOpResult } from "./ensure-backups";

export interface InstallCloudDataServerInput {
  /**
   * Provision disposable infrastructure without the production
   * data-protection hardening. Only the cloud e2e harness sets it. It travels
   * in the operation's input, never in an inherited environment variable, so
   * a real install cannot pick it up by accident.
   */
  ephemeral?: boolean;
  /**
   * Deploy even when the cloud runs patches this checkout lacks
   * (`deploy-guard.ts`). The CLI's `--force` sets it.
   */
  allowBackward?: boolean;
  /**
   * Commits whose patches count as this checkout's own for the
   * backward-deploy guard (`withoutHeld` in `deploy-guard.ts`).
   * `starkeep update --to` passes the commit before the move and the upstream.
   */
  heldCommits?: string[];
  /**
   * Turn the deployment's cost report on or off (STA-148). Absent, the
   * install keeps the switch as the stack's state holds it, as every update
   * that does not name the switch must.
   */
  costReport?: "on" | "off";
  /**
   * Run a pending cloud database migration that changes stored data. Only
   * `starkeep update --platform` passes it, after it asked the operator and
   * set the maintenance flag. Without it, such a migration stops the install
   * before any change (STA-295, CLOUD-SETUP-218).
   */
  allowBreaking?: boolean;
  /**
   * Run the cloud database's pending migrations up to the first breaking
   * one, and deploy. `starkeep update --platform` passes it first for a
   * cloud from before the ledger, whose code never reads the maintenance
   * flag (STA-295, CLOUD-SETUP-228).
   */
  stopBeforeBreaking?: boolean;
  /**
   * The migrations whose stored files the caller already copied, with the
   * `move-objects` operation (STA-295).
   */
  objectsMoved?: string[];
  /**
   * A line to print once the cloud database's migrations are through,
   * before the deploy itself: `starkeep update --platform` announces the
   * redeploy here, after the database's line (CLOUD-SETUP-211).
   */
  redeployLine?: string;
}

/**
 * A migration error as the operation's error: a refusal changed nothing, and
 * a failure left the stopped migration for the next run (CLOUD-SETUP-216).
 */
function migrationOperationError(err: unknown): unknown {
  if (!(err instanceof MigrationError)) return err;
  return new OperationError(err.code === "FAILED" ? "INSTALL_FAILED" : "REFUSED", err.message, {
    cause: err,
  });
}

/** A `pulumi up` failure whose cause is a refused `cur:PutReportDefinition`. */
function isReportCreationDenied(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return /PutReportDefinition/.test(text) && /AccessDenied/.test(text);
}

export interface InstallCloudDataServerResult {
  apiGatewayUrl: string;
  publicBaseUrl: string;
  cloudfrontDomain: string;
  s3Bucket: string;
  auroraEndpoint: string;
  customDomain?: CloudDataServerInstallOutputs["customDomain"];
  /** Where the consent pages and the sign-in page answer (STA-300); absent while an upgrade is still pending. */
  connectAddress?: ConnectAddressOutcome;
  /** The database's backups after the install (STA-309); absent when setting them up failed. */
  backups?: EnsureBackupsOpResult;
  /**
   * Apps that answer on an own address their app client cannot sign members
   * in on (STA-392), with whether each keeps offline copies in members'
   * browsers. The CLI offers to move them to the shared address.
   */
  ownAddressUnusable?: UnusableApp[];
}

/** An app on an own address it cannot use, as the install reports it. */
export interface UnusableApp {
  appId: string;
  version: string;
  offline: boolean;
}

/** The record's store: SSM through Manager, unless a test passes its own. */
function platformRecordStore(
  ctx: OperationContext,
  opts: { stackPrefix: string; region: string; managerRoleArn: string },
): NonNullable<NonNullable<OperationContext["overrides"]>["platformRecord"]> {
  if (ctx.overrides?.platformRecord) return ctx.overrides.platformRecord;
  // The admin lane already holds this process's credentials, so the default
  // chain starts from the admin's role.
  const manager = () =>
    roleChain([opts.managerRoleArn], {
      region: opts.region,
      sessionPrefix: "starkeep-deploy-record",
    });
  return {
    read: async () => readPlatformDeployRecord({ ...opts, awsCreds: await manager() }),
    write: async (record) =>
      writePlatformDeployRecord({ ...opts, awsCreds: await manager(), record }),
  };
}

const SIGN_IN_REMEDY =
  "Run `starkeep setup --cloud`, or the Stack outputs step of admin-web's cloud setup. If the field stays missing, update the bootstrap stack first.";

/**
 * Bring every installed web app's address in line with the deployment that
 * just installed (`own-address-sync.ts`), and publish the edge's map from
 * the registry once. A first install has no apps yet. An app whose own
 * address a Route53 record hides stays on the shared address, and the result
 * names it (APP-LIFE-301).
 */
async function syncAppAddresses(
  ctx: OperationContext,
  config: InstallerFileConfig,
  opts: {
    credentials: InstallerAwsCredentials;
    region: string;
    accountId: string;
  },
): Promise<Omit<SyncedAddresses, "unusable"> & { unusable: UnusableApp[] }> {
  const none = { moves: [], unchecked: [], hidden: [], keptShared: [], unusable: [] };
  const distributionId = config.distributionId;
  if (!distributionId || config.ownAddressStoreArn || !config.auroraEndpoint) return none;
  const registry = (ctx.overrides?.createDsqlRegistry ?? createDsqlRegistry)({
    hostname: config.auroraEndpoint,
    region: opts.region,
    stackPrefix: config.stackPrefix,
    credentials: opts.credentials,
  });
  try {
    const appIds = (await registry.listInstalledApps()).filter((a) => a.webApp).map((a) => a.appId);
    if (appIds.length === 0) return none;
    const rows = ownAddressRowsOf(ctx, registry);
    const synced = await syncAllAddresses({
      appIds,
      deployment: addressDeployment(ctx, config),
      recorded: (appId) => registry.recordedAddress(appId),
      record: (appId, read, ownAddress) =>
        registry.recordSyncedAddress(appId, read, ownAddress, new Date()),
      hiddenBy: (host) => hiddenOwnAddressRecords(ctx, config, host, opts.credentials),
      readiness: (appId) => appReadiness(ctx, config, appId, () => registry.deployedSource(appId)),
    });
    // Pulumi built the map from the rows it read before the deploy, and its
    // refresh took in any map that an install or an address change published
    // meanwhile, so the deploy may have put an older map back. The publish
    // rebuilds the map from the registry, which holds every change, and
    // writes nothing when the live map already matches. The update reports
    // success once the nearest edge serves it (requirement 5 of STA-409).
    await publishOwnAddresses(
      ctx,
      { ...config, distributionId },
      { accountId: opts.accountId, region: opts.region, holder: "platform", rows },
    );
    const unusable: UnusableApp[] = [];
    for (const u of synced.unusable) {
      const manifest = await registry.storedManifest(u.appId);
      unusable.push({ ...u, offline: manifest?.infraRequirements.offline?.replica === true });
    }
    return { ...synced, unusable };
  } finally {
    await registry.close();
  }
}

/** The ids of every app in the cloud's registry. */
async function installedAppIds(
  ctx: OperationContext,
  config: InstallerFileConfig,
  opts: { region: string; credentials: InstallerAwsCredentials },
): Promise<string[]> {
  if (!config.auroraEndpoint) return [];
  const registry = (ctx.overrides?.createDsqlRegistry ?? createDsqlRegistry)({
    hostname: config.auroraEndpoint,
    region: opts.region,
    stackPrefix: config.stackPrefix,
    credentials: opts.credentials,
  });
  try {
    return (await registry.listInstalledApps()).map((a) => a.appId);
  } finally {
    await registry.close();
  }
}

/**
 * The installed web apps' addresses and last moves, for the map the deploy
 * builds (STA-409). On a cloud that still holds the old own-address store,
 * first read each open drain window from the edge's own answer, and keep the
 * windows in `config.json` before the deploy deletes the store: the edge
 * reads the store itself, so the carry makes no store API call. A failed
 * read stops the update before the deploy, whichever install it is
 * (APP-LIFE-383). The windows go into the registry once it holds the move
 * column, which may be the second install of `starkeep update --platform`.
 */
async function readOwnAddresses(
  ctx: OperationContext,
  config: InstallerFileConfig,
  opts: {
    hostname: string;
    region: string;
    credentials: InstallerAwsCredentials;
    stopBeforeBreaking: boolean;
    /** Keeps the windows read so far, before anything records them. */
    keep: (carried: Record<string, string>) => void;
  },
): Promise<OwnAddressRow[] | undefined> {
  let carried = config.carriedMoves ?? {};
  if (ownAddressEdge(config) === "store") {
    try {
      carried = laterMoves(carried, await edgeMoves(ctx, config, opts));
    } catch (err) {
      throw new OperationError(
        "INSTALL_FAILED",
        "Could not read the apps' recent address moves from the edge " +
          `(${err instanceof Error ? err.message : String(err)}). ` +
          "Nothing was deployed, and the edge keeps them. Run the update again.",
        { cause: err },
      );
    }
    opts.keep(carried);
  }
  const registry = (ctx.overrides?.createDsqlRegistry ?? createDsqlRegistry)({
    hostname: opts.hostname,
    region: opts.region,
    stackPrefix: config.stackPrefix,
    credentials: opts.credentials,
  });
  try {
    for (const [appId, at] of Object.entries(carried)) {
      await registry.recordCarriedMove(appId, new Date(at));
    }
    return await registry.ownAddressRows();
  } catch (err) {
    // A cloud from before the ledger, or one whose code predates the
    // upgrade flag, keeps the registry under its old layout until the second
    // install of `starkeep update --platform`, which holds the cloud
    // meanwhile and then builds the map from the registry (CLOUD-SETUP-228).
    // `config.json` keeps the carried windows until then.
    if (opts.stopBeforeBreaking) return undefined;
    throw new OperationError(
      "INSTALL_FAILED",
      "Could not read the apps' addresses before the deploy " +
        `(${err instanceof Error ? err.message : String(err)}). ` +
        "Nothing was deployed. Run the update again.",
      { cause: err },
    );
  } finally {
    await registry.close();
  }
}

/** Each app's later move time of `a` and `b`. */
function laterMoves(a: Record<string, string>, b: Record<string, string>): Record<string, string> {
  const out = { ...a };
  for (const [appId, at] of Object.entries(b)) {
    if (!(appId in out) || Date.parse(at) > Date.parse(out[appId]!)) out[appId] = at;
  }
  return out;
}

/**
 * Each open drain window that the old edge answers, as the move's time. The
 * app ids come from the registry in whichever layout the cloud holds
 * (`recorded-apps.ts`), so the read works before the registry's upgrade.
 */
async function edgeMoves(
  ctx: OperationContext,
  config: InstallerFileConfig,
  opts: { hostname: string; region: string; credentials: InstallerAwsCredentials },
): Promise<Record<string, string>> {
  const domain = config.cloudfrontDomain;
  if (!domain) throw new Error("The installer config names no cloudfrontDomain.");
  const apps = await installerSqlAt(ctx, config, opts, readRecordedApps);
  const fetchFn = ctx.overrides?.fetch ?? fetch;
  const now = nowInSeconds();
  const moves: Record<string, string> = {};
  for (const { appId } of apps) {
    const url = `https://${domain}/apps/${encodeURIComponent(appId)}${ADDRESS_ROUTE}`;
    const res = await fetchFn(url, { cache: "no-store" });
    // An edge from before the address route answers 404, or forwards the
    // path to the app, and never held a move time: it carries nothing. A
    // server error, a throttle or a lost connection may hide a window, so
    // the update stops and tries again later.
    if (res.status >= 500 || res.status === 429) {
      throw new Error(`${url} answered ${res.status}`);
    }
    if (!res.ok) continue;
    const drainUntil = routeDrainUntil(await res.text());
    if (drainUntil === null || drainUntil <= now) continue;
    moves[appId] = new Date((drainUntil - DRAIN_WINDOW_SECONDS) * 1000).toISOString();
  }
  return moves;
}

/** The drain end in the address route's JSON answer, or null for any other body. */
function routeDrainUntil(body: string): number | null {
  try {
    const parsed = JSON.parse(body) as { address?: unknown; drainUntil?: unknown } | null;
    if (typeof parsed?.address !== "string") return null;
    return typeof parsed.drainUntil === "number" ? parsed.drainUntil : null;
  } catch {
    return null;
  }
}

/** Run `body` as the installer on the cloud database at `opts.hostname`. */
async function installerSqlAt<T>(
  ctx: OperationContext,
  config: InstallerFileConfig,
  opts: { hostname: string; region: string; credentials: InstallerAwsCredentials },
  body: (run: SqlRunner) => Promise<T>,
): Promise<T> {
  if (ctx.overrides?.installerSql) return body(ctx.overrides.installerSql);
  const pool = await openInstallerPool({
    hostname: opts.hostname,
    region: opts.region,
    stackPrefix: config.stackPrefix,
    credentials: opts.credentials,
  });
  try {
    return await body((text, values) => pool.query(text, values));
  } finally {
    await pool.end().catch(() => {});
  }
}

export const installCloudDataServerOp: Operation<
  InstallCloudDataServerInput,
  InstallCloudDataServerResult
> = async (ctx, input, emit) => {
  const dir = ctx.starkeepDir;
  const config = loadInstallerConfig(dir);
  requireConfigFields(dir, config, ["deviceUserPoolClientId", "cognitoDomain"], SIGN_IN_REMEDY);
  // The sign-in page shows the deployment's name under the star.
  if (!config.deploymentName || !isDeploymentName(config.deploymentName)) {
    throw new OperationError(
      "CONFIG_INCOMPLETE",
      `${installerConfigPath(dir)} has no valid deploymentName. Name the deployment with \`starkeep setup --cloud --name\`, or on step 1 of admin-web's cloud setup.`,
    );
  }
  if (input.costReport !== undefined && input.costReport !== "on" && input.costReport !== "off") {
    throw new OperationError("INVALID_INPUT", "costReport must be on or off.");
  }
  const region = regionOf(config);
  const credentials = await ctx.adminLane(region);
  const accountId = await resolveAccountId(ctx, config, region);
  const arns = deriveInstallerArns(config, accountId, region);

  // A switch change checks the account first, with a call that changes
  // nothing, before the deploy guard and before any IAM change, so a refusal
  // leaves no update started (CLOUD-SETUP-203).
  if (input.costReport) {
    const check = await (ctx.overrides?.checkCostReport ?? checkCostReport)(credentials, {
      stackPrefix: config.stackPrefix,
      region,
      accountId,
    });
    const refusal = costReportRefusal(check, input.costReport);
    if (refusal) throw new OperationError(refusal.code, refusal.message);
  }

  emit({
    type: "progress",
    message: deploymentBanner("Starkeep cloud data server install", {
      region,
      stackPrefix: config.stackPrefix,
      accountId,
    }),
  });

  // The install's grants and the cloud's code need this version's boundaries.
  const bootstrapRefusal = bootstrapVersionRefusal(
    await (ctx.overrides?.bootstrapVersion?.() ??
      readBootstrapVersion({
        stackPrefix: config.stackPrefix,
        region,
        awsCreds: await roleChain([arns.managerRoleArn], {
          region,
          sessionPrefix: "starkeep-bootstrap-version",
        }),
      })),
  );
  if (bootstrapRefusal) throw new OperationError("REFUSED", bootstrapRefusal);

  // Push sync needs the boundary's IoT grants (STA-353). Without them the
  // deploy goes on with today's cloud, which offers devices no notices.
  const capabilities = await (ctx.overrides?.bootstrapCapabilities?.() ??
    readBootstrapCapabilities({
      stackPrefix: config.stackPrefix,
      region,
      awsCreds: await roleChain([arns.managerRoleArn], {
        region,
        sessionPrefix: "starkeep-bootstrap-capabilities",
      }),
    }));
  const push = capabilities.has("push");
  if (!push) emit({ type: "progress", message: PUSH_NEEDS_BOOTSTRAP_NOTE });

  // Before anything changes: does the cloud run patches this checkout lacks?
  const checkout = ctx.overrides?.platformCheckout ?? workspaceRoot();
  const records = platformRecordStore(ctx, {
    stackPrefix: config.stackPrefix,
    region,
    managerRoleArn: arns.managerRoleArn,
  });
  const deployed = await records.read();
  const comparison = compareWithDeployed(checkout, deployed, { held: input.heldCommits });
  const note = comparisonNote(comparison, "The cloud data server");
  if (note) emit({ type: "progress", message: note });
  if (input.allowBackward) {
    if (comparison.kind === "backward" || comparison.kind === "unknown-commit") {
      emit({
        type: "progress",
        message:
          "Warning: the cloud runs changes this checkout lacks, and this deploy removes them (forced).",
      });
    }
  } else {
    assertNotBackward(comparison, "The cloud data server", "`starkeep update --platform --force`");
  }

  // Rebuild dist.zip first. Otherwise the install uploads whatever zip was
  // built last, and when its hash matches what Lambda holds, Pulumi skips the
  // code update without a word.
  emit({ type: "progress", message: "Building the cloud data server bundle…" });
  const run = ctx.overrides?.runCommand ?? runCommand;
  const built = await run(
    {
      command: "pnpm",
      args: ["--filter", "@starkeep/builtin-cloud-data-server", "build"],
      cwd: workspaceRoot(),
    },
    emit,
  );
  if (built !== 0) {
    throw new OperationError(
      "BUNDLE_FAILED",
      `The cloud data server's build failed (exit ${built ?? "without a code"}).`,
    );
  }
  // What this deploy runs, taken once the bundle is built and before the
  // deploy's long wait, so a commit made meanwhile is not recorded as deployed.
  const deploying = { ...sourceCommitOf(checkout), fingerprint: platformFingerprint(checkout) };

  // CloudFormation cannot create a SecureString, so the installer creates the
  // Pulumi state passphrase once and never changes it.
  emit({ type: "progress", message: "Checking the Pulumi state passphrase…" });
  const ensure = ctx.overrides?.ensurePulumiPassphrase ?? ensurePulumiPassphrase;
  const passphrase = await ensure({ stackPrefix: config.stackPrefix, region });
  emit({
    type: "progress",
    message:
      passphrase === "created"
        ? "  Created the passphrase with a fresh random value."
        : "  The passphrase exists; leaving it as it is.",
  });

  // Record the domain this run attaches before anything touches AWS. A run
  // that fails part-way can leave the domain's certificate and records
  // behind, and the next run's grants must still cover them.
  let starting: InstallerFileConfig;
  try {
    starting = nextCustomDomainConfig(config, { stage: "starting" });
  } catch (err) {
    throw new OperationError("REFUSED", err instanceof Error ? err.message : String(err));
  }
  writeInstallerConfig(dir, starting);
  const signInWithdrawn = await withdrawSignInAddress(ctx, { region, accountId });

  emit({ type: "progress", message: "Installing the cloud data server…" });
  // The drain windows still to record in the registry, and whether this
  // install recorded them (APP-LIFE-383).
  let carriedMoves = config.carriedMoves;
  let carriedRecorded = false;
  const install = ctx.overrides?.installCloudDataServer ?? installCloudDataServer;
  let outputs: CloudDataServerInstallOutputs;
  try {
    outputs = await install({
      stackPrefix: config.stackPrefix,
      region,
      accountId,
      permissionsBoundaryArn: arns.permissionsBoundaryArn,
      foundationalPermissionsBoundaryArn: arns.foundationalPermissionsBoundaryArn,
      userDataOwnerPermissionsBoundaryArn: arns.userDataOwnerPermissionsBoundaryArn,
      managerRoleArn: arns.managerRoleArn,
      renewAdmin: () => ctx.adminLane(region, { renew: true }),
      pulumiStateBucket: arns.pulumiStateBucket,
      userPoolId: config.userPoolId,
      adminUserPoolClientId: config.userPoolClientId,
      deviceUserPoolClientId: config.deviceUserPoolClientId,
      cognitoDomain: config.cognitoDomain,
      deploymentName: config.deploymentName,
      ephemeral: input.ephemeral === true,
      push,
      ...(config.deploymentSettings !== undefined
        ? { deploymentSettings: config.deploymentSettings }
        : {}),
      // The domain to attach, and the earlier ones whose records and
      // certificate this run may need to delete.
      ...customDomainInstallInput(config),
      ...(input.costReport ? { costReport: input.costReport } : {}),
      ...(config.auroraEndpoint ? { existingAuroraHostname: config.auroraEndpoint } : {}),
      ...(config.auroraEndpoint
        ? {
            readOwnAddresses: () =>
              readOwnAddresses(ctx, config, {
                hostname: config.auroraEndpoint!,
                region,
                credentials,
                stopBeforeBreaking: input.stopBeforeBreaking === true,
                keep: (moves) => {
                  carriedMoves = moves;
                  writeInstallerConfig(dir, { ...loadInstallerConfig(dir), carriedMoves: moves });
                },
              }).then((rows) => {
                // The deploy builds the map, and the sync after it may move
                // every app, so the room must hold each app with a move
                // (APP-LIFE-385).
                const domain = config.customDomain ?? "";
                if (
                  rows &&
                  !addressRoomFits(
                    rows.map((r) => r.appId),
                    domain,
                  )
                ) {
                  throw new OperationError(
                    "REFUSED",
                    edgeFullMessage(
                      "The update stopped before the deploy, and nothing was deployed.",
                    ),
                  );
                }
                carriedRecorded = rows !== undefined;
                return rows;
              }),
          }
        : {}),
      ...(input.redeployLine
        ? { onDatabaseChecked: () => emit({ type: "progress", message: input.redeployLine! }) }
        : {}),
      migrate: {
        build: deploying.commit ?? "unknown",
        allowBreaking: input.allowBreaking === true,
        ...(input.stopBeforeBreaking ? { stopBeforeBreaking: true } : {}),
        ...(input.objectsMoved ? { objectsMoved: input.objectsMoved } : {}),
        onEvent: (event) => {
          if (event.type === "line") emit({ type: "progress", message: event.message });
        },
      },
    });
  } catch (err) {
    // A creation that an organization policy refuses although the check
    // passed (CLOUD-SETUP-205). The state then holds no report, so the switch
    // reads off, and the next update drops the empty bucket.
    if (isReportCreationDenied(err)) {
      throw new OperationError("COST_REPORT_DENIED", COST_REPORT_DENIED_MESSAGE, { cause: err });
    }
    throw migrationOperationError(err);
  }

  const updated: InstallerFileConfig = {
    ...nextCustomDomainConfig(config, {
      stage: "succeeded",
      status: outputs.customDomain,
      kept: outputs.keptCertificate,
    }),
    accountId,
    permissionsBoundaryArn: arns.permissionsBoundaryArn,
    foundationalPermissionsBoundaryArn: arns.foundationalPermissionsBoundaryArn,
    userDataOwnerPermissionsBoundaryArn: arns.userDataOwnerPermissionsBoundaryArn,
    managerRoleArn: arns.managerRoleArn,
    pulumiStateBucket: arns.pulumiStateBucket,
    apiGatewayUrl: outputs.apiGatewayUrl,
    publicBaseUrl: outputs.publicBaseUrl,
    cloudfrontDomain: outputs.cloudfrontDomain,
    // The deploy deleted the old own-address store, if the stack held one,
    // and the map in the functions replaced it (CLOUD-SETUP-380).
    ownAddressStoreArn: undefined,
    distributionId: outputs.distributionId,
    carriedMoves: carriedRecorded ? undefined : carriedMoves,
    apiGatewayId: outputs.apiGatewayId,
    apiGatewayExecutionArn: outputs.apiGatewayExecutionArn,
    authorizerId: outputs.authorizerId,
    sessionAuthorizerId: outputs.sessionAuthorizerId,
    originAuthorizerId: outputs.originAuthorizerId,
    delegatedAuthorizerId: outputs.delegatedAuthorizerId,
    s3Bucket: outputs.bucketName,
    auroraEndpoint: outputs.auroraHostname,
    cloudAppsUserPoolClientId: outputs.cloudAppsUserPoolClientId,
    mobileAppsUserPoolClientId: outputs.mobileAppsUserPoolClientId,
  };
  writeInstallerConfig(dir, updated);

  // What this deploy ran, for the next deploy's guard and `cloud status`.
  const record: PlatformDeployRecord = { ...deploying, deployedAt: new Date().toISOString() };
  try {
    await records.write(record);
  } catch (err) {
    // The cloud already runs the new code, so the install succeeded. The
    // next deploy's guard then compares against the older record.
    emit({
      type: "progress",
      message: `Warning: could not record the deployed commit: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // Every app follows its choice and the new deployment: a domain setup or
  // removal, or a certificate that now covers the wildcard name, moves the
  // apps that follow the default (APP-LIFE-294, APP-LIFE-295).
  // An install that stops before an upgrade leaves the app registry under the
  // name the older code reads, and the install after the upgrade follows.
  let moves: AddressMove[] = [];
  let unchecked: UncheckedApp[] = [];
  let hidden: HiddenOwnAddress[] = [];
  let keptShared: KeptSharedApp[] = [];
  let unusable: UnusableApp[] = [];
  try {
    if (!input.stopBeforeBreaking) {
      ({ moves, unchecked, hidden, keptShared, unusable } = await syncAppAddresses(ctx, updated, {
        credentials,
        region,
        accountId,
      }));
    }
  } catch (err) {
    throw new OperationError(
      "INSTALL_FAILED",
      "The cloud data server is installed, but the apps' addresses did not follow it: " +
        `${err instanceof Error ? err.message : String(err)}\nRun the install again.`,
    );
  }

  // Backups of the database, create-if-missing (STA-309, CLOUD-SETUP-240).
  // An older bootstrap leaves them "not set up", and the install goes on.
  let backups: EnsureBackupsOpResult | undefined;
  let backupFailure: string | null = null;
  try {
    const ensured = await ensureBackups(await backupAwsFor(ctx, updated, { inLane: true }));
    backups = ensureResult(ensured.created, ensured.setup);
  } catch (err) {
    backupFailure = err instanceof Error ? err.message : String(err);
  }

  // The cloud's own addresses of the sign-in page and the consent pages, last,
  // because they can wait minutes for AWS and never fail the update
  // (CLOUD-SETUP-844, CLOUD-SETUP-862). The install after an upgrade
  // follows for the app registry, as for the addresses above.
  let connectAddress: ConnectAddressOutcome | undefined;
  if (!input.stopBeforeBreaking) {
    connectAddress = await settleConnectAddress(ctx, {
      region,
      accountId,
      ...(outputs.customDomain?.status === "active" ? { domain: outputs.customDomain.name } : {}),
      bootstrapCapabilities: async () => capabilities,
      installedApps: () => installedAppIds(ctx, updated, { region, credentials }),
      signIn: {
        withdrawn: signInWithdrawn,
        keepCertificatesOf: [outputs.customDomain, outputs.keptCertificate].flatMap((held) =>
          held ? [held.name] : [],
        ),
      },
    });
  }

  const lines = [
    `Install complete. Updated ${installerConfigPath(dir)}:`,
    `  apiGatewayUrl  : ${outputs.apiGatewayUrl}`,
    `  publicBaseUrl  : ${outputs.publicBaseUrl}`,
  ];
  const domain = outputs.customDomain;
  if (domain?.status === "pending-validation") {
    lines.push(`  customDomain   : ${domain.name} awaits certificate validation.`);
    const record = domain.validationRecord;
    if (record)
      lines.push(`    Add ${record.type} ${record.name} -> ${record.value}, then install again.`);
  } else if (domain?.status === "awaiting-dns") {
    lines.push(`  customDomain   : ${domain.name} attached, but does not point at the cloud yet.`);
    lines.push(
      `    Point a CNAME at ${outputs.cloudfrontDomain}, then install again to make it canonical.`,
    );
  } else if (domain?.mode === "external") {
    lines.push(
      `  customDomain   : ${domain.name} attached. Point a CNAME at ${outputs.cloudfrontDomain}.`,
    );
  } else if (domain) {
    lines.push(`  customDomain   : ${domain.name} attached.`);
  }
  if (domain?.mode === "external" && domain.status !== "pending-validation") {
    // Apps get their own addresses through the wildcard name (CLOUD-SETUP-176).
    lines.push(
      domain.wildcard
        ? `    Point a CNAME from *.${domain.name} at ${outputs.cloudfrontDomain} too, so apps can have their own addresses.`
        : `    The certificate for *.${domain.name} awaits validation; apps stay on the shared address until an install attaches it.`,
    );
  }
  if (outputs.keptCertificate) {
    lines.push(
      `  customDomain   : the certificate for ${outputs.keptCertificate.name} stays on the ` +
        "distribution, with no alias, until another domain replaces it.",
    );
  }
  const signIn = connectAddress?.signIn;
  if (signIn?.state === "ready") lines.push(`  sign-in page   : https://${signIn.host}`);
  if (signIn?.message) lines.push(`  sign-in page   : ${signIn.message}`);
  if (connectAddress?.state === "ready") {
    lines.push(`  consent pages  : https://${connectAddress.host}${CONNECTIONS_ROUTE}`);
  }
  if (connectAddress?.message) lines.push(`  consent pages  : ${connectAddress.message}`);
  lines.push(`  s3Bucket       : ${outputs.bucketName}`);
  lines.push(`  auroraEndpoint : ${outputs.auroraHostname}`);
  if (moves.length > 0) {
    lines.push("  Apps that moved, where members sign in once more:");
    for (const move of moves) {
      const base = move.to ? `https://${move.to}` : outputs.publicBaseUrl;
      lines.push(`    ${move.appId} -> ${base}/apps/${move.appId}`);
    }
  }
  if (backups) lines.push(backups.line);
  emit({ type: "progress", message: lines.join("\n") });
  // Apps the sync kept off an own address because of their code
  // (APP-LIFE-340, APP-LIFE-343), and apps on one they cannot use (APP-LIFE-342).
  for (const kept of keptShared) emit({ type: "progress", message: kept.reason });
  for (const u of unusable) {
    emit({ type: "progress", message: `Warning: ${readinessMessages.stuck(u.appId, u.version)}` });
  }

  // Work the update left undone fails it. A DNS lookup that did not answer
  // moves no app, so a rerun checks those apps again. An app kept off a hidden
  // own address names the record to remove (APP-LIFE-301).
  const undone: string[] = [];
  if (backupFailure !== null) {
    undone.push(
      `The cloud data server is installed, but backups were not set up: ${backupFailure}\n` +
        "Run the install again.",
    );
  }
  if (unchecked.length > 0) {
    undone.push(
      "The cloud data server is installed, but DNS did not answer for some apps' own addresses:\n" +
        unchecked.map((u) => `  ${u.appId} keeps its address. ${u.reason}`).join("\n") +
        "\nRun the install again.",
    );
  }
  for (const h of hidden) {
    undone.push(
      `The cloud data server is installed, but ${h.appId} stays on the shared address: ` +
        `Route53 already has ${h.records.join(" and ")}, which hides ${h.host}. ` +
        "Remove it, then update the cloud.",
    );
  }
  if (undone.length > 0) {
    throw new OperationError("INSTALL_FAILED", undone.join("\n"));
  }

  return {
    apiGatewayUrl: outputs.apiGatewayUrl,
    publicBaseUrl: outputs.publicBaseUrl,
    cloudfrontDomain: outputs.cloudfrontDomain,
    s3Bucket: outputs.bucketName,
    auroraEndpoint: outputs.auroraHostname,
    ...(outputs.customDomain ? { customDomain: outputs.customDomain } : {}),
    ...(connectAddress ? { connectAddress } : {}),
    ...(backups ? { backups } : {}),
    ...(unusable.length > 0 ? { ownAddressUnusable: unusable } : {}),
  };
};
