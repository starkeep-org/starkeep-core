/**
 * Which address each cloud web app answers on, and the edge's store entry
 * that says so (STA-95, PR 5).
 *
 * The cloud operator chooses an app's address, or leaves the choice to the
 * deployment's default. The registry keeps the choice (`address_choice`) and
 * the address the app answers on now (`own_address`). The edge reads only
 * its KeyValueStore, so every change to an app's address writes the store
 * entry `app:<appId>`:
 *
 * - the app's host, `<appId>.<domain>`, when it answers on its own address;
 * - `shared` when it answers on the shared address, which makes its name
 *   under the domain forward bookmarks to the main address
 *   (`edge-functions.ts`);
 * - no entry when the app has no web app.
 *
 * The default is an own address whenever the deployment can serve one: an
 * active custom domain whose certificate covers the wildcard name, and in
 * external mode a wildcard name that points at the cloud. Otherwise it is
 * the shared address (APP-LIFE-288, APP-LIFE-289). A stored `own` choice that
 * the deployment cannot serve, as after a domain removal, leaves the app on
 * the shared address and keeps the choice. PR 6 gives such an app a
 * cloudfront.net name of its own.
 *
 * The installer writes the store directly, not through Pulumi, so a platform
 * update and a domain setup or removal can move every app without
 * redeploying each app's compute stack (APP-LIFE-294, APP-LIFE-295). The
 * store's data plane signs with SigV4A, which `@aws-sdk/signature-v4a`
 * provides in plain JavaScript.
 */
import "@aws-sdk/signature-v4a";
import {
  CloudFrontKeyValueStoreClient,
  type CloudFrontKeyValueStoreClientConfig,
  DeleteKeyCommand,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  PutKeyCommand,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import {
  ownAddressKey,
  ownAddressOf,
  SHARED_ADDRESS_VALUE,
} from "./builtin-programs/edge-functions";
import { checkDomainPointsAt, ownAddressDomain, type CustomDomainStatus } from "./custom-domain";
import type { AwsCredentials } from "./session";

/** The cloud operator's choice; null leaves the app on the deployment's default. */
export type AddressChoice = "own" | "shared";

/** What the deployment can serve, as the effective address needs it. */
export interface AddressDeployment {
  customDomainStatus?: CustomDomainStatus;
  /**
   * Checks that a name resolves to the cloud, and throws when the lookup
   * cannot answer. Defaults to DNS.
   */
  pointsAt?: (host: string, aliasTarget: string) => Promise<boolean>;
}

/**
 * An app's own address the deployment can serve now, or why it cannot.
 * `unchecked` marks a DNS lookup that did not answer: the address may be
 * servable, so nothing should move on it.
 */
export type ServableOwnAddress = { host: string } | { refusal: string; unchecked?: true };

/**
 * The own address the deployment can serve for `appId`, or the reason it
 * cannot, in words the cloud operator acts on.
 */
export async function servableOwnAddress(
  appId: string,
  deployment: AddressDeployment,
): Promise<ServableOwnAddress> {
  const status = deployment.customDomainStatus;
  const domain = ownAddressDomain(status);
  if (!domain || !status) {
    return {
      refusal:
        "Own addresses need a custom domain whose certificate covers its wildcard name. " +
        "Set up a custom domain, or update the cloud once its new certificate is issued.",
    };
  }
  const host = ownAddressOf(appId, domain);
  // An app id may take 63 characters and a domain 239, so their sum can pass
  // the 253 that DNS allows, and no browser could reach the address.
  if (host.length > 253) {
    return {
      refusal: `${appId}'s own address, ${host}, is longer than DNS allows. Install it on the shared address.`,
    };
  }
  if (status.mode === "external") {
    const pointsAt = deployment.pointsAt ?? checkDomainPointsAt;
    let points: boolean;
    try {
      points = await pointsAt(host, status.aliasTarget);
    } catch (err) {
      return {
        refusal:
          `Could not check that ${host} points at the cloud: ` +
          `${err instanceof Error ? err.message : String(err)}. Try again.`,
        unchecked: true,
      };
    }
    if (!points) {
      return {
        refusal:
          `${host} does not point at the cloud. Add a CNAME from *.${domain} to ` +
          `${status.aliasTarget} at your DNS provider.`,
      };
    }
  }
  return { host };
}

/**
 * The host the app answers on, or null for the shared address. `choice` null
 * follows the default. Throws when DNS did not answer, so a caller changes
 * nothing on a resolver's timeout.
 */
export async function effectiveOwnAddress(
  appId: string,
  choice: AddressChoice | null,
  deployment: AddressDeployment,
): Promise<string | null> {
  if (choice === "shared") return null;
  const servable = await servableOwnAddress(appId, deployment);
  if ("host" in servable) return servable.host;
  if (servable.unchecked) throw new Error(servable.refusal);
  return null;
}

/** The edge's store, as the sync reads and writes it. */
export interface OwnAddressStore {
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** A write that named an ETag another write had already replaced. */
function isStaleEtag(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e?.name === "ConflictException" ||
    e?.$metadata?.httpStatusCode === 409 ||
    e?.$metadata?.httpStatusCode === 412
  );
}

function isMissingKey(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "ResourceNotFoundException" || e?.$metadata?.httpStatusCode === 404;
}

/**
 * The deployment's store through the KeyValueStore API. Every write names
 * the store's current ETag, so two installs that write at once both land:
 * the loser of the race reads the new ETag and writes again.
 */
export function keyValueStore(
  arn: string,
  credentials: AwsCredentials,
  /** Tests answer the signed requests without the network. */
  requestHandler?: CloudFrontKeyValueStoreClientConfig["requestHandler"],
): OwnAddressStore {
  // The store is global; the client's region only picks the signing scope,
  // which SigV4A widens to every region.
  const client = new CloudFrontKeyValueStoreClient({
    region: "us-east-1",
    credentials,
    ...(requestHandler ? { requestHandler } : {}),
  });
  async function withEtag(write: (etag: string) => Promise<unknown>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const { ETag } = await client.send(new DescribeKeyValueStoreCommand({ KvsARN: arn }));
      try {
        await write(ETag!);
        return;
      } catch (err) {
        if (attempt >= 5 || !isStaleEtag(err)) throw err;
      }
    }
  }
  return {
    async get(key) {
      try {
        const res = await client.send(new GetKeyCommand({ KvsARN: arn, Key: key }));
        return res.Value;
      } catch (err) {
        if (isMissingKey(err)) return undefined;
        throw err;
      }
    },
    async put(key, value) {
      await withEtag((etag) =>
        client.send(new PutKeyCommand({ KvsARN: arn, Key: key, Value: value, IfMatch: etag })),
      );
    },
    async delete(key) {
      await withEtag(async (etag) => {
        try {
          await client.send(new DeleteKeyCommand({ KvsARN: arn, Key: key, IfMatch: etag }));
        } catch (err) {
          if (!isMissingKey(err)) throw err;
        }
      });
    },
  };
}

/**
 * Write `appId`'s store entry for the address it answers on: its host, or
 * `shared`. Writes nothing when the entry already holds the value.
 */
export async function writeAppAddress(
  store: OwnAddressStore,
  appId: string,
  ownAddress: string | null,
): Promise<void> {
  const want = ownAddress ?? SHARED_ADDRESS_VALUE;
  if ((await store.get(ownAddressKey(appId))) === want) return;
  await store.put(ownAddressKey(appId), want);
}

/** Delete `appId`'s store entry, as an uninstall of its web app does. */
export async function forgetAppAddress(store: OwnAddressStore, appId: string): Promise<void> {
  if ((await store.get(ownAddressKey(appId))) === undefined) return;
  await store.delete(ownAddressKey(appId));
}

/** One installed app as the platform's sync reads it. */
export interface AddressedApp {
  appId: string;
  webApp: boolean;
  addressChoice: AddressChoice | null;
  ownAddress: string | null;
}

/** One app the platform's sync moved. */
export interface AddressMove {
  appId: string;
  from: string | null;
  to: string | null;
}

/** One app whose address the platform's sync left alone, and why. */
export interface UncheckedApp {
  appId: string;
  reason: string;
}

/**
 * Bring every installed web app's address in line with its choice and the
 * deployment, as a platform update does after the distribution changes.
 * Records each app's address through `record`, and returns the apps that
 * moved, so the update can name them. An app whose DNS lookup did not answer
 * keeps its store entry and recorded address, and lands in `unchecked`.
 */
export async function syncAllAddresses(opts: {
  apps: readonly AddressedApp[];
  store: OwnAddressStore;
  deployment: AddressDeployment;
  record: (appId: string, ownAddress: string | null) => Promise<void>;
}): Promise<{ moves: AddressMove[]; unchecked: UncheckedApp[] }> {
  const moves: AddressMove[] = [];
  const unchecked: UncheckedApp[] = [];
  for (const app of opts.apps) {
    if (!app.webApp) continue;
    let to: string | null = null;
    if (app.addressChoice !== "shared") {
      const servable = await servableOwnAddress(app.appId, opts.deployment);
      if ("host" in servable) to = servable.host;
      else if (servable.unchecked) {
        unchecked.push({ appId: app.appId, reason: servable.refusal });
        continue;
      }
    }
    await writeAppAddress(opts.store, app.appId, to);
    if (to !== app.ownAddress) {
      await opts.record(app.appId, to);
      moves.push({ appId: app.appId, from: app.ownAddress, to });
    }
  }
  return { moves, unchecked };
}
