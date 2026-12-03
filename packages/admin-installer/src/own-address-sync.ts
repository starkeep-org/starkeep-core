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
 * A web app that is only a public site always answers on the shared address,
 * since it has no pages and its site answers on the main address only
 * (SITES-039).
 *
 * The default is an own address whenever the deployment can serve one: an
 * active custom domain whose certificate covers the wildcard name, and in
 * external mode a wildcard name that points at the cloud. Otherwise it is
 * the shared address (APP-LIFE-288, APP-LIFE-289). A stored `own` choice on
 * a deployment without a custom domain gets a CloudFront distribution of the
 * app's own, with a `d<id>.cloudfront.net` host (STA-95 PR 6,
 * `own-distribution.ts`). While a configured domain cannot serve own
 * addresses yet, an app that answers on its distribution keeps it, and any
 * other own choice answers on the shared address and keeps the choice.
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
  isCloudFrontHost,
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
  /**
   * Whether the cloud data server makes apps' own distributions: its install
   * wrote `ownDistributionParts` (STA-95 PR 6).
   */
  ownDistributions?: boolean;
}

/**
 * An own address's target: a host under the domain, a CloudFront
 * distribution of the app's own (whose host only its address stack knows), or
 * the reason the deployment can serve neither now. `unchecked` marks a DNS
 * lookup that did not answer: the address may be servable, so nothing should
 * move on it.
 */
export type ServableOwnAddress =
  | { host: string }
  | { distribution: true }
  | { refusal: string; unchecked?: true };

/** An own address the deployment can serve: a domain host or a distribution. */
export type OwnAddressTarget = { host: string } | { distribution: true };

/**
 * The own address the deployment can serve for `appId`, or the reason it
 * cannot, in words the cloud operator acts on. `current` is the host the app
 * answers on now, if any: an app on its own distribution keeps it while a
 * configured domain cannot serve own addresses yet (APP-LIFE-307).
 */
export async function servableOwnAddress(
  appId: string,
  deployment: AddressDeployment,
  current: string | null = null,
): Promise<ServableOwnAddress> {
  const status = deployment.customDomainStatus;
  if (!status) {
    if (deployment.ownDistributions) return { distribution: true };
    return {
      refusal:
        "Own addresses need a custom domain, or a platform update that gives apps " +
        "cloudfront.net names of their own: `starkeep update --platform`.",
    };
  }
  const onDistribution = current !== null && isCloudFrontHost(current);
  const answer = await domainHost(appId, status, deployment);
  if ("refusal" in answer && !answer.unchecked && onDistribution) return { distribution: true };
  return answer;
}

/** The app's own address under the configured domain, or why there is none yet. */
async function domainHost(
  appId: string,
  status: CustomDomainStatus,
  deployment: AddressDeployment,
): Promise<{ host: string } | { refusal: string; unchecked?: true }> {
  const domain = ownAddressDomain(status);
  if (status.status === "active" && status.wildcardRecord) {
    // CLOUD-SETUP-177: someone else's record holds the wildcard name.
    return {
      refusal:
        `Route53 already has ${status.wildcardRecord}, which the cloud did not create. ` +
        "Remove it and update the cloud to give apps their own addresses.",
    };
  }
  if (!domain) {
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
 * Where the app answers, or null for the shared address. `choice` null
 * follows the default, which is an own address only under a domain that
 * serves one: a deployment without a custom domain gives a distribution only
 * to an `own` choice. Throws when DNS did not answer, so a caller changes
 * nothing on a resolver's timeout.
 */
export async function addressTarget(
  appId: string,
  choice: AddressChoice | null,
  deployment: AddressDeployment,
  current: string | null,
): Promise<OwnAddressTarget | null> {
  if (choice === "shared") return null;
  const servable = await servableOwnAddress(appId, deployment, current);
  if ("host" in servable) return servable;
  if ("distribution" in servable) return choice === "own" ? servable : null;
  if (servable.unchecked) throw new Error(servable.refusal);
  return null;
}

/**
 * The host under the domain the app answers on, or null for the shared
 * address or a distribution. See `addressTarget`.
 */
export async function effectiveOwnAddress(
  appId: string,
  choice: AddressChoice | null,
  deployment: AddressDeployment,
): Promise<string | null> {
  const target = await addressTarget(appId, choice, deployment, null);
  return target && "host" in target ? target.host : null;
}

/** The edge's store, as the sync reads and writes it. */
export interface OwnAddressStore {
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Write the value `decide` returns for the entry's current value, or
   * nothing when it returns undefined or the current value. The write names
   * the ETag read before `decide` runs, so a write that lands in between
   * makes `decide` run again on fresh data.
   */
  update(
    key: string,
    decide: (current: string | undefined) => Promise<string | undefined>,
  ): Promise<void>;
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
  async function get(key: string): Promise<string | undefined> {
    try {
      const res = await client.send(new GetKeyCommand({ KvsARN: arn, Key: key }));
      return res.Value;
    } catch (err) {
      if (isMissingKey(err)) return undefined;
      throw err;
    }
  }
  return {
    get,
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
    async update(key, decide) {
      await withEtag(async (etag) => {
        const current = await get(key);
        const want = await decide(current);
        if (want === undefined || want === current) return;
        await client.send(new PutKeyCommand({ KvsARN: arn, Key: key, Value: want, IfMatch: etag }));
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

/** An app's recorded address, as the platform's sync reads it at write time. */
export interface RecordedAppAddress {
  choice: AddressChoice | null;
  ownAddress: string | null;
  /** Set when the web app is only a public site, which keeps it on the shared address (SITES-039). */
  siteOnly?: true;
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

/** One app the platform's sync kept off its own address, and the records that hide it. */
export interface HiddenOwnAddress {
  appId: string;
  host: string;
  records: string[];
}

/**
 * Bring every installed web app's address in line with its choice and the
 * deployment, as a platform update does after the distribution changes.
 * Records each app's address through `record`, and returns the apps that
 * moved, so the update can name them. An app whose DNS lookup did not answer
 * keeps its store entry and recorded address, and lands in `unchecked`.
 *
 * The sync reads each app's recorded choice through `recorded` inside the
 * store's conditional write, so an address move that runs at the same time
 * wins: its write replaces the ETag the sync read, and the sync decides
 * again on the moved choice. An app whose row is gone, as after a
 * concurrent uninstall, keeps its entry.
 *
 * `hiddenBy` names the records that hide an own address (APP-LIFE-300,
 * APP-LIFE-301). An app that would move onto a hidden address answers on the
 * shared address instead, and `hidden` names it, so the update can fail with
 * the record to remove. Only a move looks the name up: an app already on its
 * address keeps it, as an install would.
 */
export async function syncAllAddresses(opts: {
  appIds: readonly string[];
  store: OwnAddressStore;
  deployment: AddressDeployment;
  recorded: (appId: string) => Promise<RecordedAppAddress | null>;
  record: (appId: string, ownAddress: string | null) => Promise<void>;
  hiddenBy?: (host: string) => Promise<string[]>;
  /**
   * The hosts of the distributions the platform ensured before the sync, by
   * app (STA-95 PR 6). An app whose target is a distribution that is not
   * here keeps the distribution it answers on, or lands in `unchecked`.
   */
  distributionHosts?: ReadonlyMap<string, string>;
}): Promise<{ moves: AddressMove[]; unchecked: UncheckedApp[]; hidden: HiddenOwnAddress[] }> {
  const moves: AddressMove[] = [];
  const unchecked: UncheckedApp[] = [];
  const hidden: HiddenOwnAddress[] = [];
  for (const appId of opts.appIds) {
    // DNS and Route53 answer the same for every attempt, so each runs at most once.
    let servable: Promise<ServableOwnAddress> | undefined;
    const lookups = new Map<string, Promise<string[]>>();
    let now: RecordedAppAddress | null = null;
    let to: string | null = null;
    let reason: string | undefined;
    let hiddenAt: Omit<HiddenOwnAddress, "appId"> | undefined;
    await opts.store.update(ownAddressKey(appId), async () => {
      now = await opts.recorded(appId);
      to = null;
      reason = undefined;
      hiddenAt = undefined;
      if (!now) return undefined;
      if (now.choice !== "shared" && !now.siteOnly) {
        const answer = await (servable ??= servableOwnAddress(
          appId,
          opts.deployment,
          now.ownAddress,
        ));
        if ("host" in answer) to = answer.host;
        else if ("distribution" in answer) {
          if (now.choice === "own") {
            const ensured =
              opts.distributionHosts?.get(appId) ??
              (now.ownAddress && isCloudFrontHost(now.ownAddress) ? now.ownAddress : undefined);
            if (!ensured) {
              reason = `Could not make ${appId}'s own cloudfront.net address. Update the cloud again.`;
              return undefined;
            }
            to = ensured;
          }
        } else if (answer.unchecked) {
          reason = answer.refusal;
          return undefined;
        }
      }
      const host: string | null = to;
      // Only a name under the domain can be hidden by a record in its zone.
      if (host && host !== now.ownAddress && !isCloudFrontHost(host) && opts.hiddenBy) {
        let lookup = lookups.get(host);
        if (!lookup) {
          lookup = opts.hiddenBy(host);
          lookups.set(host, lookup);
        }
        const records = await lookup;
        if (records.length > 0) {
          hiddenAt = { host, records };
          to = null;
        }
      }
      return to ?? SHARED_ADDRESS_VALUE;
    });
    const settled = now as RecordedAppAddress | null;
    if (!settled) continue;
    if (reason !== undefined) {
      unchecked.push({ appId, reason });
      continue;
    }
    const kept = hiddenAt as Omit<HiddenOwnAddress, "appId"> | undefined;
    if (kept) hidden.push({ appId, ...kept });
    if (to !== settled.ownAddress) {
      await opts.record(appId, to);
      moves.push({ appId, from: settled.ownAddress, to });
    }
  }
  return { moves, unchecked, hidden };
}
