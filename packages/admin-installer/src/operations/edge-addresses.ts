/**
 * The operations' side of the edge's address map (STA-409): which kind of
 * edge the cloud runs, the refusals for an older one, the registry's rows, and
 * the publish with its wait (`edge-address-publish.ts`).
 */
import { deriveInstallerArns } from "../app-cli-config";
import { addressRoomFits, edgeFullMessage } from "../edge-address-map";
import {
  publishAddressMap,
  waitUntilEdgeServes,
  withEdgeAddressWriter,
  type CloudFrontSender,
} from "../edge-address-publish";
import type { OwnAddressRow, Registry } from "../registry";
import type { OperationContext } from "./context";
import type { InstallerFileConfig } from "./config";
import { OperationError } from "./errors";

/**
 * How the cloud's edge learns each app's address: from the map in its
 * functions (`map`), from the old KeyValueStore that the next platform update
 * removes (`store`), or not at all, before own addresses (`none`).
 */
export function ownAddressEdge(config: InstallerFileConfig): "map" | "store" | "none" {
  if (config.ownAddressStoreArn) return "store";
  return config.distributionId ? "map" : "none";
}

/** The refusal on a cloud whose edge still reads the old store (APP-LIFE-384). */
export const STORE_EDGE_REFUSAL =
  "This cloud predates the current own addresses. Update the platform first: starkeep update --all.";

/** The refusal on a cloud from before own addresses. */
export const NO_OWN_ADDRESSES_REFUSAL =
  "This cloud data server predates own addresses. Update the cloud first.";

/**
 * Refuse a write of a web app's address on a cloud whose edge still reads the
 * old store, before anything changes (APP-LIFE-384). Its edge would never
 * learn an address recorded now, and the next platform update would apply
 * the record as a move.
 */
export function refuseStoreEdge(config: InstallerFileConfig): void {
  if (ownAddressEdge(config) === "store") throw new OperationError("REFUSED", STORE_EDGE_REFUSAL);
}

/**
 * Refuse a write that would leave the web apps `appIds` without room in the
 * edge's map, before anything changes (F141, APP-LIFE-385). The functions
 * carry the domain the edge serves, so the check counts the longer of the
 * domain the operator chose and the one the last install attached.
 */
export function refuseNoRoom(
  config: InstallerFileConfig,
  appIds: readonly string[],
  appId: string,
  refused: string,
): void {
  if (!addressRoomFits([...appIds, appId], roomDomain(config))) {
    throw new OperationError("REFUSED", edgeFullMessage(refused));
  }
}

/** The longest domain the edge's functions carry before or after the next deploy. */
export function roomDomain(config: InstallerFileConfig): string {
  const chosen = config.customDomain ?? "";
  const attached = config.customDomainStatus?.name ?? "";
  return chosen.length >= attached.length ? chosen : attached;
}

/** The installed web apps' addresses and moves, from the registry or a test's override. */
export function ownAddressRowsOf(
  ctx: OperationContext,
  registry: Pick<Registry, "ownAddressRows">,
): () => Promise<OwnAddressRow[]> {
  return ctx.overrides?.ownAddressRows ?? (() => registry.ownAddressRows());
}

/**
 * Publish the map built from `rows` as install-infra, under the temp policy
 * `temp-own-address-<holder>`, and wait until the nearest edge serves it.
 * Without `rows`, only wait, as after a deploy that built the map itself.
 */
export async function publishOwnAddresses(
  ctx: OperationContext,
  config: InstallerFileConfig & { distributionId: string },
  opts: {
    accountId: string;
    region: string;
    holder: string;
    rows?: () => Promise<readonly OwnAddressRow[]>;
  },
): Promise<void> {
  const run = async (client: CloudFrontSender) => {
    if (opts.rows) {
      await publishAddressMap({ client, stackPrefix: config.stackPrefix, rows: opts.rows });
    }
    if (!config.cloudfrontDomain) {
      throw new Error(
        "The installer config names no cloudfrontDomain. Run the platform update again.",
      );
    }
    await waitUntilEdgeServes(
      { client, stackPrefix: config.stackPrefix, cloudfrontDomain: config.cloudfrontDomain },
      ctx.overrides?.edgeWait,
    );
  };
  if (ctx.overrides?.edgeCloudFront) return run(ctx.overrides.edgeCloudFront);
  const arns = deriveInstallerArns(config, opts.accountId, opts.region);
  await withEdgeAddressWriter(
    {
      stackPrefix: config.stackPrefix,
      accountId: opts.accountId,
      managerRoleArn: arns.managerRoleArn,
      installInfraRoleArn: arns.installInfraRoleArn,
      holder: opts.holder,
    },
    run,
  );
}
