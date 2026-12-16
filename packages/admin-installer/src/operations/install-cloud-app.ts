/**
 * Install, reinstall or update an app in the cloud.
 *
 * Every install creates the app's data side: its role, schema, tables, grants
 * and namespace. The `web` surface adds the cloud web app (its compute), and
 * `mobile` adds the mobile app (its Android identity and sign-in callback).
 * Without `surfaces`, the install adds every surface the manifest offers. A
 * surface already installed stays installed.
 *
 * For a web app, the operation first installs the app's dependencies, then
 * runs its bundle command: the manifest's `installDependencies` and `bundle`,
 * or the commands its lockfile implies (`<manager> run bundle`), each checked
 * against the approved list in `approved-commands.ts`. The bundle command gets:
 *
 *   STARKEEP_APP_BASE_PATH   = /apps/<appId>
 *   STARKEEP_BUNDLE_OUT      = the path to write dist.zip to
 *   STARKEEP_PUBLIC_BASE_URL = the deployment's browser-facing base URL, when known
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateManifest, type AppManifest } from "@starkeep/admin-manifest";
import { formatAnonymousRouteReport } from "../anonymous-route-report";
import { appDirFor, cloudBuildCommands, cloudInstallInput, resolveAppDir } from "../app-cli-config";
import {
  deployedReadiness,
  ownAddressReadiness,
  readinessMessages,
  type OwnAddressReadiness,
} from "../own-address-readiness";
import { unattendedArgs, type CommandResolution } from "../approved-commands";
import { withoutAwsVariables, type InstallerAwsCredentials } from "../aws-env";
import { findForeignRecords, isAccessDenied } from "../custom-domain";
import { manifestDigest } from "../manifest-approval";
import { installApp, manifestSurfaces, type AppSurface } from "../orchestrator";
import { formatProbeReport, probeAnonymousSurface } from "../post-install-probe";
import { probePublicSite } from "../public-site-probe";
import { protocolRefusal } from "../protocol-check";
import { platformEnvValues } from "../platform-env";
import type { Operation, OperationContext } from "./context";
import {
  CLOUD_DATA_SERVER_FIELDS,
  deploymentBanner,
  installerConfigPath,
  loadInstallerConfig,
  regionOf,
  requireConfigFields,
  resolveAccountId,
  type InstallerFileConfig,
} from "./config";
import type { Emit } from "./events";
import { OperationError } from "./errors";
import { runCommand } from "./steps";
import { createDsqlRegistry, type OwnAddressRow, type RecordedAddress } from "../registry";
import { noRoomMessage, ownAddressFits } from "../edge-address-map";
import { NO_OWN_ADDRESSES_REFUSAL, ownAddressEdge, refuseStoreEdge } from "./edge-addresses";
import type { SourceCommit } from "../deployed-source";
import { assertNotBackward, comparisonNote, compareWithDeployed } from "./deploy-guard";
import {
  effectiveOwnAddress,
  servableOwnAddress,
  type AddressChoice,
  type AddressDeployment,
} from "../own-address-sync";

export interface InstallCloudAppInput {
  appId: string;
  /** The app's source folder. Without it, the discovery folders are scanned for the id. */
  appDir?: string;
  /** The surfaces to add on top of the data side. Omitted, every surface the manifest offers. */
  surfaces?: AppSurface[];
  /**
   * The digest of the manifest the person approved (`manifest-approval.ts`).
   * A folder whose manifest no longer matches deploys nothing.
   */
  manifestDigest?: string;
  /**
   * Deploy even when the cloud runs patches the folder's checkout lacks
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
   * The web app's address (STA-95): `own` for `<appId>.<domain>`, `shared`
   * for the cloud's shared address. `own` needs an active custom domain with
   * its wildcard name, and in external mode a wildcard name that points at
   * the cloud. Omitted, a reinstall keeps the recorded choice, and a first
   * install follows the deployment's default (`own-address-sync.ts`).
   */
  address?: AddressChoice;
}

export interface InstallCloudAppResult {
  appId: string;
  surfaces: AppSurface[];
  /** Where the web app answers, when the install added one with compute. */
  url?: string;
  /** Where the public site answers, when the install added one. */
  siteUrl?: string;
  /** The own address the web app answers on, when it has one. */
  ownAddress?: string;
  /**
   * Set when the web app keeps an own address that its app client cannot
   * sign members in on (STA-392, F101): the version, and whether the app
   * keeps offline copies in members' browsers. The CLI offers the move to
   * the shared address.
   */
  ownAddressUnusable?: { version: string; offline: boolean };
}

/** What the deployment can serve, as `own-address-sync.ts` needs it. */
export function addressDeployment(
  ctx: OperationContext,
  config: InstallerFileConfig,
): AddressDeployment {
  return {
    ...(config.customDomainStatus ? { customDomainStatus: config.customDomainStatus } : {}),
    ...(ctx.overrides?.domainPointsAt ? { pointsAt: ctx.overrides.domainPointsAt } : {}),
  };
}

/**
 * Whether the code the cloud runs for `appId` can sign members in on an own
 * address, judged by its folder on this computer (STA-392, F100). Paths that
 * move an app without deploying it use this; an install reads the folder it
 * deploys instead.
 */
export function appReadiness(
  ctx: OperationContext,
  config: InstallerFileConfig,
  appId: string,
  deployed: () => Promise<SourceCommit | null>,
): Promise<OwnAddressReadiness> {
  if (ctx.overrides?.appReadiness) return ctx.overrides.appReadiness(appId);
  return deployedReadiness({
    appDir: () => {
      try {
        return resolveAppDir(config, appId);
      } catch {
        return null;
      }
    },
    deployed,
  });
}

/**
 * The app's own address, or a REFUSED error saying why the deployment cannot
 * serve one yet. Checked before anything deploys.
 */
export async function requireOwnAddress(
  ctx: OperationContext,
  config: InstallerFileConfig,
  appId: string,
  installsWeb: boolean,
): Promise<string> {
  if (!installsWeb) {
    throw new OperationError("INVALID_INPUT", `An own address needs ${appId}'s web app.`);
  }
  refuseStoreEdge(config);
  if (ownAddressEdge(config) !== "map") {
    throw new OperationError("REFUSED", NO_OWN_ADDRESSES_REFUSAL);
  }
  const servable = await servableOwnAddress(appId, addressDeployment(ctx, config));
  if ("refusal" in servable) throw new OperationError("REFUSED", servable.refusal);
  return servable.host;
}

/**
 * Refuse an own address for an app whose web app is only a public site
 * (SITES-039). Such an app has no pages under `/apps/<appId>/`, and its site
 * answers on the main address only, so an own address would serve nothing.
 */
export function refuseSiteOnlyOwnAddress(appId: string): never {
  throw new OperationError(
    "INVALID_INPUT",
    `${appId} has only a public site, which answers on the main address.`,
  );
}

/**
 * The records in the domain's Route53 zone that hide the own address `host`,
 * as text naming each one; see refuseHiddenOwnAddress. Empty for a domain
 * hosted elsewhere, and for a role that cannot read the zone's records.
 */
export async function hiddenOwnAddressRecords(
  ctx: OperationContext,
  config: Pick<InstallerFileConfig, "customDomainStatus">,
  host: string,
  credentials: InstallerAwsCredentials,
): Promise<string[]> {
  const status = config.customDomainStatus;
  if (status?.mode !== "route53" || !status.hostedZoneId) return [];
  const find = ctx.overrides?.findForeignRecords ?? findForeignRecords;
  try {
    return await find({
      name: host,
      hostedZoneId: status.hostedZoneId,
      ownedAliasTargets: [status.aliasTarget],
      creds: credentials,
    });
  } catch (err) {
    if (isAccessDenied(err)) return [];
    throw err;
  }
}

/**
 * Refuses an own address that an explicit record in the domain's Route53 zone
 * hides. Such a record outranks the wildcard record, so the main address's
 * redirect would send members to whatever it names. The cloud never writes a
 * record at `<appId>.<domain>`, so any A, AAAA or CNAME there is someone
 * else's. A role from before the bootstrap update that grants the read skips
 * the lookup. An external domain's DNS lives elsewhere; `servableOwnAddress`
 * checks that the name points at the cloud instead.
 */
export async function refuseHiddenOwnAddress(
  ctx: OperationContext,
  config: InstallerFileConfig,
  host: string,
  credentials: InstallerAwsCredentials,
): Promise<void> {
  const records = await hiddenOwnAddressRecords(ctx, config, host, credentials);
  if (records.length > 0) {
    throw new OperationError(
      "REFUSED",
      `Route53 already has ${records.join(" and ")}, which hides ${host}. Remove it first.`,
    );
  }
}

/** The protocol version the cloud data server reports, or null for one that reports none. */
async function cloudProtocolVersion(
  ctx: OperationContext,
  dir: string,
  apiGatewayUrl: string | undefined,
): Promise<string | null> {
  if (!apiGatewayUrl) {
    throw new OperationError(
      "CONFIG_INCOMPLETE",
      `${installerConfigPath(dir)} has no apiGatewayUrl. Install the cloud data server first.`,
    );
  }
  const doFetch = ctx.overrides?.fetch ?? fetch;
  let body: { protocolVersion?: unknown };
  try {
    const res = await doFetch(`${apiGatewayUrl}/health`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    body = (await res.json()) as { protocolVersion?: unknown };
  } catch (err) {
    throw new OperationError(
      "INSTALL_FAILED",
      `Could not read the cloud data server's protocol version from ${apiGatewayUrl}/health: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  return typeof body.protocolVersion === "string" ? body.protocolVersion : null;
}

async function installDependencies(
  ctx: OperationContext,
  install: CommandResolution,
  emit: Emit,
): Promise<void> {
  if (install.kind === "skip") return;
  if (install.kind === "refused") {
    emit({
      type: "progress",
      message:
        `Warning: not running the manifest's install command \`${install.display}\`: ${install.reason} ` +
        `Run it yourself in ${install.cwd} if the bundle build needs it.`,
    });
    return;
  }
  emit({
    type: "progress",
    message: `Installing dependencies (${install.display} in ${install.cwd})…`,
  });
  const run = ctx.overrides?.runCommand ?? runCommand;
  const code = await run(
    {
      command: install.command,
      args: unattendedArgs(install.command, install.args),
      cwd: install.cwd,
      // Hygiene, not isolation: see the module comment in aws-env.ts.
      env: withoutAwsVariables(process.env),
    },
    emit,
  );
  if (code !== 0) {
    throw new OperationError(
      "BUNDLE_FAILED",
      `Dependency install failed (${install.display} exited ${code ?? "without a code"}).`,
    );
  }
}

async function buildBundle(
  ctx: OperationContext,
  bundle: Extract<CommandResolution, { kind: "run" }>,
  appBasePath: string,
  publicBaseUrl: string | undefined,
  emit: Emit,
): Promise<Buffer> {
  const stagingDir = join(tmpdir(), `starkeep-app-bundle-${Date.now()}-${process.pid}`);
  const distZip = join(stagingDir, "dist.zip");
  try {
    mkdirSync(stagingDir, { recursive: true });
    emit({
      type: "progress",
      message: `Building the app bundle (${bundle.display} in ${bundle.cwd})…`,
    });
    const run = ctx.overrides?.runCommand ?? runCommand;
    const code = await run(
      {
        command: bundle.command,
        args: bundle.args,
        cwd: bundle.cwd,
        env: {
          ...withoutAwsVariables(process.env),
          STARKEEP_APP_BASE_PATH: appBasePath,
          STARKEEP_BUNDLE_OUT: distZip,
          // A file the build writes into its static assets is served from the
          // assets bucket, never by the app's Lambda, so a file that must name
          // the deployment's own URL needs it here.
          ...(publicBaseUrl ? { STARKEEP_PUBLIC_BASE_URL: publicBaseUrl } : {}),
        },
      },
      emit,
    );
    if (code !== 0) {
      throw new OperationError(
        "BUNDLE_FAILED",
        `App bundle build failed (${bundle.display} exited ${code ?? "without a code"}). ` +
          `Cloud-installable apps must provide a "bundle" script that writes ` +
          `dist.zip to STARKEEP_BUNDLE_OUT.`,
      );
    }
    if (!existsSync(distZip)) {
      throw new OperationError(
        "BUNDLE_FAILED",
        `App bundle build did not produce a dist.zip at ${distZip}.`,
      );
    }
    return readFileSync(distZip);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/**
 * Fill each handler's empty platform variables with the deployment's values.
 * Handlers declare the keys they want by listing them empty in the manifest.
 */
function fillPlatformEnv(
  manifest: AppManifest,
  config: InstallerFileConfig,
  cloudAppsUserPoolClientId: string,
): void {
  // Readers compare the recorded manifest with these same values
  // (`platform-env.ts`), so one function computes both.
  const platformEnv = platformEnvValues({ ...config, cloudAppsUserPoolClientId });
  for (const handler of manifest.infraRequirements.compute.handlers) {
    for (const key of Object.keys(handler.env)) {
      if (handler.env[key] === "" && key in platformEnv) {
        handler.env[key] = platformEnv[key as keyof typeof platformEnv];
      }
    }
  }
}

/** The commit the app's last cloud install recorded, and the app's recorded address. */
async function deployedAppState(
  ctx: OperationContext,
  appId: string,
  registryOptions: Parameters<typeof createDsqlRegistry>[0],
): Promise<{ source: SourceCommit | null; address: RecordedAddress | null }> {
  const o = ctx.overrides;
  if (o?.deployedAppSource || o?.recordedAddress) {
    return {
      source: o.deployedAppSource ? await o.deployedAppSource(appId) : null,
      address: o.recordedAddress ? await o.recordedAddress(appId) : null,
    };
  }
  const create = o?.createDsqlRegistry ?? createDsqlRegistry;
  const registry = create(registryOptions);
  try {
    return {
      source: await registry.deployedSource(appId),
      address: await registry.recordedAddress(appId),
    };
  } finally {
    await registry.close();
  }
}

/** The installed web apps' addresses and moves, for the map's room (F141). */
async function installedAddressRows(
  ctx: OperationContext,
  registryOptions: Parameters<typeof createDsqlRegistry>[0],
): Promise<OwnAddressRow[]> {
  if (ctx.overrides?.ownAddressRows) return ctx.overrides.ownAddressRows();
  const registry = (ctx.overrides?.createDsqlRegistry ?? createDsqlRegistry)(registryOptions);
  try {
    return await registry.ownAddressRows();
  } finally {
    await registry.close();
  }
}

export const installCloudAppOp: Operation<InstallCloudAppInput, InstallCloudAppResult> = async (
  ctx,
  input,
  emit,
) => {
  const { appId } = input;
  const dir = ctx.starkeepDir;
  if (!appId) throw new OperationError("INVALID_INPUT", "Name the app to install.");
  for (const s of input.surfaces ?? []) {
    if (s !== "web" && s !== "mobile") {
      throw new OperationError(
        "INVALID_INPUT",
        `Unknown surface "${String(s)}": use web or mobile.`,
      );
    }
  }
  const config = loadInstallerConfig(dir);
  requireConfigFields(
    dir,
    config,
    CLOUD_DATA_SERVER_FIELDS,
    "Install the cloud data server first.",
  );
  const region = regionOf(config);

  // Everything up to the deploy reads only this computer and the cloud's
  // public health check, so a refusal costs no sign-in.
  let appDir: string;
  try {
    appDir = appDirFor(config, appId, input.appDir);
  } catch (err) {
    throw new OperationError("MANIFEST_INVALID", err instanceof Error ? err.message : String(err));
  }
  const manifestPath = resolve(appDir, "starkeep.manifest.json");
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  } catch (err) {
    throw new OperationError(
      "MANIFEST_INVALID",
      `Could not read ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // The protocol check runs before validation and before any build: an app
  // written for a newer platform usually fails the older validator too, and
  // the version mismatch is the message that says to redeploy.
  const protocolProblem = protocolRefusal({
    appId,
    rawManifest,
    platformVersion: await cloudProtocolVersion(ctx, dir, config.apiGatewayUrl),
    target: "cloud",
  });
  if (protocolProblem) throw new OperationError("PROTOCOL_MISMATCH", protocolProblem);
  // Full validation, not a bare schema parse: the cross-field rules hold the
  // "an anonymous catch-all must declare its publicPaths" gate.
  const validation = validateManifest(rawManifest);
  for (const warning of validation.warnings)
    emit({ type: "progress", message: `Warning: ${warning}` });
  if (!validation.manifest) {
    throw new OperationError(
      "MANIFEST_INVALID",
      `${manifestPath} is not a valid app manifest:\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`,
    );
  }
  const manifest = validation.manifest;
  if (input.manifestDigest !== undefined && manifestDigest(manifest) !== input.manifestDigest) {
    throw new OperationError(
      "MANIFEST_NOT_APPROVED",
      `${manifestPath} changed after the manifest was approved. Review the new manifest and deploy again.`,
    );
  }

  const offered = manifestSurfaces(manifest);
  const surfaces = input.surfaces ?? offered;
  for (const surface of surfaces) {
    if (!offered.includes(surface)) {
      throw new OperationError(
        "INVALID_INPUT",
        surface === "web"
          ? `${appId}'s manifest declares no compute and no public site, so it has no web app.`
          : `${appId}'s manifest declares no mobile build (mobile.android).`,
      );
    }
  }
  const installsWeb = surfaces.includes("web");
  // A site-only web app has no pages, so it always answers on the shared
  // address, and the edge's map lists it as shared (SITES-039).
  const installsPages = installsWeb && manifest.infraRequirements.compute.enabled;
  // APP-LIFE-384: the edge of a cloud from before STA-409 reads the old store,
  // which would never learn the address this install records.
  if (installsWeb) refuseStoreEdge(config);
  // Checked before anything deploys: a web app without an approved bundle
  // command has nothing to deploy.
  const build = installsWeb ? cloudBuildCommands(appDir, manifest) : null;
  if (build && !build.ok) throw new OperationError("COMMAND_NOT_APPROVED", build.message);
  if (installsWeb && !config.cloudAppsUserPoolClientId) {
    throw new OperationError(
      "CONFIG_INCOMPLETE",
      `${installerConfigPath(dir)} has no cloudAppsUserPoolClientId. ` +
        "Reinstall the cloud data server first; it creates the client cloud apps sign in with.",
    );
  }
  if (input.address !== undefined && input.address !== "own" && input.address !== "shared") {
    throw new OperationError(
      "INVALID_INPUT",
      `Unknown address "${String(input.address)}": use own or shared.`,
    );
  }
  if (input.address && !installsWeb) {
    throw new OperationError("INVALID_INPUT", `An address needs ${appId}'s web app.`);
  }
  if (input.address === "own" && installsWeb && !installsPages) refuseSiteOnlyOwnAddress(appId);
  const askedOwnAddress =
    input.address === "own" ? await requireOwnAddress(ctx, config, appId, installsWeb) : null;
  if (surfaces.includes("mobile") && !config.mobileAppsUserPoolClientId) {
    throw new OperationError(
      "CONFIG_INCOMPLETE",
      `${installerConfigPath(dir)} has no mobileAppsUserPoolClientId. ` +
        "Reinstall the cloud data server first; it creates the client mobile apps sign in with.",
    );
  }

  const credentials = await ctx.adminLane(region);
  const accountId = await resolveAccountId(ctx, config, region);
  emit({
    type: "progress",
    message: [
      deploymentBanner(`Starkeep ${appId} cloud install`, {
        region,
        stackPrefix: config.stackPrefix,
        accountId,
      }),
      `  App dir: ${appDir}`,
      `  Adds   : ${surfaces.length > 0 ? surfaces.join(", ") : "the data side only"}`,
    ].join("\n"),
  });

  // Before anything deploys: does the cloud run patches this folder lacks?
  const state = await deployedAppState(ctx, appId, {
    hostname: config.auroraEndpoint!,
    region,
    stackPrefix: config.stackPrefix,
    credentials,
  });
  const deployed = state.source;
  // Omitted, the recorded choice holds, and a first install follows the
  // default. A deployment from before the map serves no own address.
  const choice = input.address ?? state.address?.choice ?? null;
  let ownAddress =
    askedOwnAddress ??
    (installsPages && ownAddressEdge(config) === "map"
      ? await effectiveOwnAddress(appId, choice, addressDeployment(ctx, config))
      : null);
  const comparison = compareWithDeployed(appDir, deployed, { held: input.heldCommits });
  const note = comparisonNote(comparison, `${appId} in the cloud`);
  if (note) emit({ type: "progress", message: note });
  if (!input.allowBackward) {
    assertNotBackward(
      comparison,
      `${appId} in the cloud`,
      `\`starkeep install ${appId} --cloud --force\``,
      { dir: appDir, name: appId },
    );
  } else if (comparison.kind === "backward" || comparison.kind === "unknown-commit") {
    emit({
      type: "progress",
      message: `Warning: the cloud runs changes to ${appId} that this folder lacks, and this deploy removes them (forced).`,
    });
  }

  let zipBuffer: Buffer | undefined;
  if (build?.ok) {
    // Print the anonymous surface before any work, so it shows whether or not
    // the install succeeds. Anything printed was declared on purpose.
    const anonymousReport = formatAnonymousRouteReport(manifest);
    if (anonymousReport) emit({ type: "progress", message: anonymousReport });
    fillPlatformEnv(manifest, config, config.cloudAppsUserPoolClientId!);
    await installDependencies(ctx, build.install, emit);
  }

  // The app client that the dependency install left is the code this install
  // deploys, and it decides whether members can sign in on an own address
  // (STA-392, APP-LIFE-341). Checked before the bundle builds.
  const readiness = installsPages ? ownAddressReadiness(appDir) : null;
  if (readiness?.state === "ready" && readiness.warning) {
    emit({ type: "progress", message: `Warning: ${readiness.warning}` });
  }
  if (input.address === "own" && readiness?.state === "not-ready") {
    throw new OperationError("REFUSED", readinessMessages.refused(appId, readiness.version));
  }
  // An app client from before own addresses keeps the app off a new own
  // address, and keeps the choice (APP-LIFE-340). An app that already answers
  // there stays, and the CLI asks whether to move it (APP-LIFE-342, F101).
  let ownAddressUnusable: InstallCloudAppResult["ownAddressUnusable"];
  if (ownAddress && readiness?.state === "not-ready") {
    if (state.address?.ownAddress === ownAddress) {
      ownAddressUnusable = {
        version: readiness.version,
        offline: manifest.infraRequirements.offline?.replica === true,
      };
      emit({
        type: "progress",
        message: `Warning: ${readinessMessages.stuck(appId, readiness.version)}`,
      });
    } else {
      emit({ type: "progress", message: readinessMessages.staysShared(appId, readiness.version) });
      ownAddress = null;
    }
  }
  if (ownAddress) await refuseHiddenOwnAddress(ctx, config, ownAddress, credentials);
  // The edge's functions hold at most 10 KB, so the map may have no room for
  // another own address (F141, APP-LIFE-385).
  let noRoom = false;
  if (ownAddress && ownAddress !== state.address?.ownAddress) {
    const rows = await installedAddressRows(ctx, {
      hostname: config.auroraEndpoint!,
      region,
      stackPrefix: config.stackPrefix,
      credentials,
    });
    if (!ownAddressFits(rows, appId, ownAddress)) {
      if (input.address === "own") throw new OperationError("REFUSED", noRoomMessage(appId));
      emit({ type: "progress", message: noRoomMessage(appId) });
      ownAddress = null;
      noRoom = true;
    }
  }
  if (
    installsPages &&
    choice === "own" &&
    !ownAddress &&
    !noRoom &&
    readiness?.state !== "not-ready"
  ) {
    emit({
      type: "progress",
      message:
        `Warning: ${appId} keeps its own-address setting, but this cloud cannot serve an own ` +
        "address now, so it answers on the shared address.",
    });
  }

  if (build?.ok) {
    zipBuffer = await buildBundle(ctx, build.bundle, `/apps/${appId}`, config.publicBaseUrl, emit);
    emit({
      type: "progress",
      message: `Bundle size: ${(zipBuffer.length / 1024 / 1024).toFixed(1)} MB`,
    });
  }

  emit({ type: "progress", message: `Installing ${appId}…` });
  const install = ctx.overrides?.installApp ?? installApp;
  await install(
    cloudInstallInput({
      appId,
      appDir,
      manifest,
      surfaces,
      ...(zipBuffer ? { zipBuffer } : {}),
      config,
      region,
      accountId,
      registryCredentials: credentials,
      ...(installsWeb
        ? {
            address: {
              choice,
              ownAddress,
              ...(state.address?.webApp ? { answeredBefore: true } : {}),
            },
          }
        : {}),
    }),
  );

  if (!installsWeb) {
    const lines = [
      `${appId} is installed${surfaces.length > 0 ? ` with its ${surfaces.join(" and ")} app` : ""}.`,
    ];
    const android = surfaces.includes("mobile") ? manifest.mobile?.android : undefined;
    if (android) {
      lines.push(
        `Registered ${android.package}, signing in at ${android.callbackScheme}://auth/callback.`,
      );
    }
    emit({ type: "progress", message: lines.join("\n") });
    return { appId, surfaces };
  }

  const base = config.publicBaseUrl ?? config.apiGatewayUrl;
  if (!base) {
    emit({
      type: "progress",
      message:
        "Warning: skipping the post-install probe: the config has no publicBaseUrl or apiGatewayUrl, " +
        "so there is no live URL to ask.",
    });
    return { appId, surfaces };
  }
  // The public site answers from S3 through CloudFront, so it needs no route
  // probe, only a check that the address answers.
  let siteUrl: string | undefined;
  if (manifest.infraRequirements.publicSite) {
    const probeSite = ctx.overrides?.probePublicSite ?? probePublicSite;
    const site = await probeSite(base, appId);
    siteUrl = site.url;
    emit({
      type: "progress",
      message: site.ok
        ? `Public site: ${site.url} answered ${site.status}.`
        : `Warning: the public site ${site.url} answered ${site.status ?? "nothing"}. ${site.advice}`,
    });
  }
  // A site-only app has no Lambda and no routes, so the route probe asks nothing.
  if (!manifest.infraRequirements.compute.enabled) {
    emit({
      type: "progress",
      message: `Install complete. ${appId}'s public site is at:\n  ${siteUrl}`,
    });
    return { appId, surfaces, siteUrl };
  }
  // Ask the deployment what is actually anonymous, rather than trusting the
  // manifest. The two can disagree, and the August exposure is what that
  // disagreement looks like.
  const probe = ctx.overrides?.probeAnonymousSurface ?? probeAnonymousSurface;
  const report = await probe(manifest, base);
  emit({ type: "progress", message: formatProbeReport(report) });
  for (const r of report.unreachablePublicPaths) {
    emit({
      type: "progress",
      message: `Warning: ${r.url} is declared public but answered ${r.status}.`,
    });
  }
  if (report.coldStart?.level === "warn") {
    emit({
      type: "progress",
      message:
        `Warning: the "${report.coldStart.handlerName}" handler's first request took ` +
        `${(report.coldStart.elapsedMs / 1000).toFixed(1)}s of its ${report.coldStart.timeoutMs / 1000}s timeout.`,
    });
  }
  if (report.exposed) {
    throw new OperationError(
      "INSTALL_FAILED",
      `${appId} is installed but EXPOSED. Take it down before doing anything else:\n` +
        `  starkeep uninstall ${appId} --web`,
    );
  }
  // Four fifths of the timeout fails the install: the app loads its module
  // graph inside the handler, and the next cold start on a slower container
  // times out. Checked after the exposure verdict, so the takedown
  // instruction wins when both fire.
  if (report.coldStart?.level === "fail") {
    throw new OperationError(
      "INSTALL_FAILED",
      `${appId} is installed but its "${report.coldStart.handlerName}" handler spent ` +
        `${(report.coldStart.elapsedMs / 1000).toFixed(1)}s of its ${report.coldStart.timeoutMs / 1000}s ` +
        "timeout on the first request.\nLoad the app's module graph at module scope: build the entry " +
        "with createLambdaEntry or createWebAppHandler from @starkeep/app-client. See docs/authoring-an-app.md §7.",
    );
  }
  // No trailing slash: the app root is registered as `ANY /apps/<appId>`, and
  // only that spelling works on a deployment with no distribution.
  const url = `${ownAddress ? `https://${ownAddress}` : base}/apps/${appId}`;
  const lines = [`Install complete. ${appId} is available at:`, `  ${url}`];
  if (siteUrl) lines.push("Its public site is at:", `  ${siteUrl}`);
  emit({ type: "progress", message: lines.join("\n") });
  return {
    appId,
    surfaces,
    url,
    ...(siteUrl ? { siteUrl } : {}),
    ...(ownAddress ? { ownAddress } : {}),
    ...(ownAddressUnusable ? { ownAddressUnusable } : {}),
  };
};
