/**
 * Which address each cloud web app answers on, and how the edge learns it
 * (STA-95, then STA-409).
 *
 * The cloud operator chooses an app's address, or leaves the choice to the
 * deployment's default. The registry keeps the choice (`address_choice`), the
 * address the app answers on now (`own_address`) and the time of its last
 * move (`own_address_moved_at`). The edge reads an address map that the two
 * functions binding hosts to apps carry as their first line
 * (`edge-address-map.ts`), built from the registry:
 *
 * - `OWN` lists an app whose recorded address is `<appId>.<domain>`;
 * - `SHARED` lists an app on the shared address, which makes its name under
 *   the domain forward bookmarks to the main address (`edge-functions.ts`);
 * - `MOVED` holds the moves of the last 30 days, for the old address's drain.
 *
 * A web app that is only a public site always answers on the shared address,
 * since it has no pages and its site answers on the main address only
 * (SITES-039).
 *
 * The default is an own address whenever the deployment can serve one: an
 * active custom domain whose certificate covers the wildcard name, and in
 * external mode a wildcard name that points at the cloud. Otherwise it is
 * the shared address (APP-LIFE-288, APP-LIFE-289). A stored `own` choice that
 * the deployment cannot serve, as after a domain removal, leaves the app on
 * the shared address and keeps the choice. The edge's functions take at most
 * 10 KB, so an app that would not fit in the map stays on the shared address
 * too (F141, APP-LIFE-385).
 *
 * Every writer records its change in the registry first, then rebuilds the
 * map from the registry and publishes it through CloudFront's function API
 * (`edge-address-publish.ts`), which bills nothing. So the registry is always
 * at or ahead of the live map, and a platform update, an app install or a
 * domain step can move every app without redeploying each app's compute
 * stack (APP-LIFE-294, APP-LIFE-295).
 */
import { ownAddressOf } from "./builtin-programs/edge-functions";
import { checkDomainPointsAt, ownAddressDomain, type CustomDomainStatus } from "./custom-domain";
import { noRoomMessage } from "./edge-address-map";
import { readinessMessages, type OwnAddressReadiness } from "./own-address-readiness";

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
  if (status?.status === "active" && status.wildcardRecord) {
    // CLOUD-SETUP-177: someone else's record holds the wildcard name.
    return {
      refusal:
        `Route53 already has ${status.wildcardRecord}, which the cloud did not create. ` +
        "Remove it and update the cloud to give apps their own addresses.",
    };
  }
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

/** One app the sync kept on the shared address because of its code (STA-392), and why. */
export interface KeptSharedApp {
  appId: string;
  reason: string;
}

/** One app that answers on an own address its app client cannot sign members in on (F101). */
export interface UnusableOwnAddress {
  appId: string;
  version: string;
}

/** One app the platform's sync kept off its own address, and the records that hide it. */
export interface HiddenOwnAddress {
  appId: string;
  host: string;
  records: string[];
}

/** What the platform's sync did to the apps' addresses. */
export interface SyncedAddresses {
  moves: AddressMove[];
  unchecked: UncheckedApp[];
  hidden: HiddenOwnAddress[];
  keptShared: KeptSharedApp[];
  unusable: UnusableOwnAddress[];
}

/** How often the sync decides an app again after a concurrent change, before it gives up. */
const MAX_SYNC_ATTEMPTS = 5;

/** One decision of the sync for one app. */
interface SyncDecision {
  to: string | null;
  unchecked?: string;
  hidden?: Omit<HiddenOwnAddress, "appId">;
  keptShared?: string;
  unusableVersion?: string;
}

/**
 * Bring every installed web app's address in line with its choice and the
 * deployment, as a platform update does after the distribution changes.
 * Records each app's address in the registry through `record`, and returns
 * the apps that moved, so the update can name them and publish the map once.
 * An app whose DNS lookup did not answer keeps its recorded address, and
 * lands in `unchecked`.
 *
 * `record` writes only while the row still holds the choice and the address
 * the sync read (`Registry.recordSyncedAddress`), so an address move that runs
 * at the same time wins: the write finds the moved row, and the sync decides
 * again on fresh data. An app whose row is gone, as after a concurrent
 * uninstall, is left alone.
 *
 * `hiddenBy` names the records that hide an own address (APP-LIFE-300,
 * APP-LIFE-301). An app that would move onto a hidden address answers on the
 * shared address instead, and `hidden` names it, so the update can fail with
 * the record to remove. `fits` says whether the edge's map has room for the
 * app's own address (F141); an app that has none stays on the shared address,
 * and `keptShared` says why (APP-LIFE-385). Only a move looks either up: an
 * app already on its address keeps it, as an install would.
 */
export async function syncAllAddresses(opts: {
  appIds: readonly string[];
  deployment: AddressDeployment;
  recorded: (appId: string) => Promise<RecordedAppAddress | null>;
  record: (
    appId: string,
    read: { choice: AddressChoice | null; ownAddress: string | null },
    ownAddress: string | null,
  ) => Promise<boolean>;
  hiddenBy?: (host: string) => Promise<string[]>;
  /**
   * Whether the app's deployed code can sign members in on an own address
   * (STA-392). Without it, every app counts as ready.
   */
  readiness?: (appId: string) => Promise<OwnAddressReadiness>;
  /** Whether the edge's map has room for the app's own address. Without it, every app fits. */
  fits?: (appId: string, host: string) => Promise<boolean>;
}): Promise<SyncedAddresses> {
  const result: SyncedAddresses = {
    moves: [],
    unchecked: [],
    hidden: [],
    keptShared: [],
    unusable: [],
  };
  for (const appId of opts.appIds) {
    // DNS, Route53 and the app's folder answer the same for every attempt,
    // so each runs at most once.
    let servable: Promise<ServableOwnAddress> | undefined;
    let ready: Promise<OwnAddressReadiness> | undefined;
    const lookups = new Map<string, Promise<string[]>>();
    const decide = async (now: RecordedAppAddress): Promise<SyncDecision> => {
      let host: string | null = null;
      if (now.choice !== "shared" && !now.siteOnly) {
        const answer = await (servable ??= servableOwnAddress(appId, opts.deployment));
        if ("host" in answer) host = answer.host;
        else if (answer.unchecked) return { to: now.ownAddress, unchecked: answer.refusal };
      }
      if (!host) return { to: null };
      // An app moves onto an own address only with code that signs members
      // in there (APP-LIFE-343); one already there stays, and the update
      // names it (APP-LIFE-342, F101). An app on an own address that this
      // computer cannot check follows the domain to its next own address.
      if (opts.readiness) {
        const answer = await (ready ??= opts.readiness(appId));
        const blocked =
          answer.state === "not-ready" || (answer.state === "unknown" && !now.ownAddress);
        if (host !== now.ownAddress && blocked) {
          return {
            to: null,
            keptShared:
              answer.state === "not-ready"
                ? readinessMessages.staysShared(appId, answer.version)
                : readinessMessages.unchecked(appId),
          };
        }
        if (host === now.ownAddress && answer.state === "not-ready") {
          return { to: host, unusableVersion: answer.version };
        }
      }
      if (host === now.ownAddress) return { to: host };
      if (opts.hiddenBy) {
        let lookup = lookups.get(host);
        if (!lookup) {
          lookup = opts.hiddenBy(host);
          lookups.set(host, lookup);
        }
        const records = await lookup;
        if (records.length > 0) return { to: null, hidden: { host, records } };
      }
      if (opts.fits && !(await opts.fits(appId, host))) {
        return { to: null, keptShared: noRoomMessage(appId) };
      }
      return { to: host };
    };
    for (let attempt = 1; ; attempt++) {
      const now = await opts.recorded(appId);
      if (!now) break;
      const decision = await decide(now);
      if (decision.unchecked !== undefined) {
        result.unchecked.push({ appId, reason: decision.unchecked });
        break;
      }
      const landed =
        decision.to === now.ownAddress ||
        (await opts.record(appId, { choice: now.choice, ownAddress: now.ownAddress }, decision.to));
      if (!landed) {
        if (attempt >= MAX_SYNC_ATTEMPTS) {
          throw new Error(
            `${appId}'s address kept changing while the update moved it. Run the update again.`,
          );
        }
        continue;
      }
      if (decision.hidden) result.hidden.push({ appId, ...decision.hidden });
      if (decision.keptShared !== undefined) {
        result.keptShared.push({ appId, reason: decision.keptShared });
      }
      if (decision.unusableVersion !== undefined) {
        result.unusable.push({ appId, version: decision.unusableVersion });
      }
      if (decision.to !== now.ownAddress) {
        result.moves.push({ appId, from: now.ownAddress, to: decision.to });
      }
      break;
    }
  }
  return result;
}
