/**
 * Move an installed cloud web app to its own address or to the shared address,
 * or back to the deployment's default (STA-95, APP-LIFE-292).
 *
 * The move records the choice and the address in the registry, publishes the
 * edge's address map, and waits until the distribution serves it
 * (`own-address-sync.ts`, STA-409). Nothing deploys: the app's compute stack serves
 * every address, and the edge decides which host answers. A bookmark of the
 * old address follows the app, because the main address forwards a navigation
 * to an own address, and an app's name under the domain forwards to the main
 * address once the app is back on the shared address.
 *
 * Each member signs in once more on the new address, since a browser keeps
 * cookies per host.
 */
import { noRoomMessage, ownAddressFits } from "../edge-address-map";
import { effectiveOwnAddress, type AddressChoice } from "../own-address-sync";
import { createDsqlRegistry } from "../registry";
import type { Operation } from "./context";
import {
  CLOUD_DATA_SERVER_FIELDS,
  loadInstallerConfig,
  regionOf,
  requireConfigFields,
  resolveAccountId,
} from "./config";
import { OperationError } from "./errors";
import {
  NO_OWN_ADDRESSES_REFUSAL,
  ownAddressEdge,
  ownAddressRowsOf,
  publishOwnAddresses,
  refuseStoreEdge,
} from "./edge-addresses";
import { readinessMessages } from "../own-address-readiness";
import {
  addressDeployment,
  appReadiness,
  refuseHiddenOwnAddress,
  refuseSiteOnlyOwnAddress,
  requireOwnAddress,
} from "./install-cloud-app";

export interface SetCloudAppAddressInput {
  appId: string;
  /** `own`, `shared`, or `default` to follow the deployment's default. */
  address: AddressChoice | "default";
}

export interface SetCloudAppAddressResult {
  appId: string;
  /** The choice the registry now holds; null follows the default. */
  choice: AddressChoice | null;
  /** The own address the app answers on, or null on the shared address. */
  ownAddress: string | null;
  /** Where the app's pages open now. */
  url: string;
}

export const setCloudAppAddressOp: Operation<
  SetCloudAppAddressInput,
  SetCloudAppAddressResult
> = async (ctx, input, emit) => {
  const { appId } = input;
  if (!appId) throw new OperationError("INVALID_INPUT", "Name the app to move.");
  if (input.address !== "own" && input.address !== "shared" && input.address !== "default") {
    throw new OperationError(
      "INVALID_INPUT",
      `Unknown address "${String(input.address)}": use own, shared or default.`,
    );
  }
  const config = loadInstallerConfig(ctx.starkeepDir);
  requireConfigFields(
    ctx.starkeepDir,
    config,
    CLOUD_DATA_SERVER_FIELDS,
    "Install the cloud data server first.",
  );
  // APP-LIFE-384: the edge of a cloud from before STA-409 reads the old store.
  refuseStoreEdge(config);
  const distributionId = config.distributionId;
  if (ownAddressEdge(config) !== "map" || !distributionId) {
    throw new OperationError("REFUSED", NO_OWN_ADDRESSES_REFUSAL);
  }
  const choice = input.address === "default" ? null : input.address;
  // Checked before any sign-in, as an install checks it.
  const asked = choice === "own" ? await requireOwnAddress(ctx, config, appId, true) : null;

  const region = regionOf(config);
  const credentials = await ctx.adminLane(region);
  const accountId = await resolveAccountId(ctx, config, region);
  const registry = (ctx.overrides?.createDsqlRegistry ?? createDsqlRegistry)({
    hostname: config.auroraEndpoint,
    region,
    stackPrefix: config.stackPrefix,
    credentials,
  });
  try {
    const app = (await registry.listInstalledApps()).find((a) => a.appId === appId);
    if (!app?.webApp) {
      throw new OperationError(
        "INVALID_INPUT",
        `${appId} has no web app in the cloud, so it has no address to move.`,
      );
    }
    if (app.siteOnly && choice === "own") refuseSiteOnlyOwnAddress(appId);
    let ownAddress = app.siteOnly
      ? null
      : (asked ?? (await effectiveOwnAddress(appId, choice, addressDeployment(ctx, config))));
    // A move onto an own address needs code that signs members in there,
    // checked before the choice or the store changes (STA-392, APP-LIFE-341).
    if (ownAddress && ownAddress !== app.ownAddress) {
      const readiness = await appReadiness(ctx, config, appId, () =>
        registry.deployedSource(appId),
      );
      if (readiness.state !== "ready") {
        const reason =
          readiness.state === "not-ready"
            ? choice === "own"
              ? readinessMessages.refused(appId, readiness.version)
              : readinessMessages.staysShared(appId, readiness.version)
            : choice === "own"
              ? readinessMessages.uncheckedMove(appId)
              : readinessMessages.unchecked(appId);
        if (choice === "own") throw new OperationError("REFUSED", reason);
        emit({ type: "progress", message: reason });
        ownAddress = null;
      }
    }
    if (ownAddress) await refuseHiddenOwnAddress(ctx, config, ownAddress, credentials);
    // The edge's functions hold at most 10 KB, so the map may have no room
    // for another own address (F141, APP-LIFE-385).
    const rows = ownAddressRowsOf(ctx, registry);
    if (ownAddress && ownAddress !== app.ownAddress) {
      if (!ownAddressFits(await rows(), appId, ownAddress)) {
        if (choice === "own") throw new OperationError("REFUSED", noRoomMessage(appId));
        emit({ type: "progress", message: noRoomMessage(appId) });
        ownAddress = null;
      }
    }
    // The registry goes first, and the map comes from it: a platform update
    // publishes the record even when the publish below fails.
    await registry.recordAddressChoice(appId, choice);
    await registry.recordOwnAddress(appId, ownAddress, new Date());
    await publishOwnAddresses(
      ctx,
      { ...config, distributionId },
      { accountId, region, holder: appId, rows },
    );
    const base = config.publicBaseUrl ?? config.apiGatewayUrl ?? "";
    const url = `${ownAddress ? `https://${ownAddress}` : base}/apps/${appId}`;
    const moved = ownAddress !== app.ownAddress;
    emit({
      type: "progress",
      message: moved
        ? `${appId} now answers at ${url}. Members sign in to ${appId} once more there, ` +
          "and links to the old address open the same page at the new one."
        : `${appId} already answers at ${url}.`,
    });
    return { appId, choice, ownAddress, url };
  } finally {
    await registry.close();
  }
};
