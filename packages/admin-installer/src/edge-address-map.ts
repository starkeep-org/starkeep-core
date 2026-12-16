/**
 * The edge's address map, built from the registry (STA-409).
 *
 * The two viewer-request functions that bind hosts to apps
 * (`edge-functions.ts`) carry the map as their first line:
 *
 *     var OWN=",dice,",SHARED=",photos,",MOVED={"dice":1765900000};
 *
 * `OWN` lists the apps that answer on their own address under the
 * deployment's domain, `SHARED` the installed web apps on the shared
 * address, and `MOVED` the time of each move in the last 30 days. The
 * registry is the only source: Pulumi builds both functions from it on every
 * cloud data server install, and the installer rewrites the first line of the
 * live functions on every address change (`edge-address-publish.ts`). Neither
 * path reads or writes a CloudFront KeyValueStore, whose every API call bills.
 *
 * CloudFront caps a function at 10 KB, so the map takes the room the rules
 * leave (F141). Every installed web app keeps room for its entry and for a
 * move (`addressRoomFits`), so no move, address change or platform update
 * runs out of room; an install beyond the room stops before it changes
 * anything.
 */
import {
  ADDRESS_MAP_MARKER,
  appAssetHostFunctionCode,
  edgeRouterFunctionCode,
  ownAddressOf,
  type AddressMap,
} from "./builtin-programs/edge-functions";
import { DRAIN_WINDOW_SECONDS } from "./builtin-programs/edge-retired-address";
import type { OwnAddressRow } from "./registry";

export type { AddressMap } from "./builtin-programs/edge-functions";

/** CloudFront's cap on a function's code, which it does not raise. */
export const FUNCTION_SIZE_LIMIT = 10 * 1024;

/** A map with no app, as a first install has. */
export const EMPTY_ADDRESS_MAP: AddressMap = { own: [], shared: [], moved: {} };

/** Seconds since the epoch, as the edge compares them. */
export function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * The map for `domain` from the registry's rows at `now`. An app answers on
 * its own address only when its recorded address is `<appId>.<domain>`; an
 * address under another domain, as after a domain change, counts as none. A
 * move older than 30 days drops out.
 */
export function buildAddressMap(
  rows: readonly OwnAddressRow[],
  domain: string,
  now: number = nowInSeconds(),
): AddressMap {
  const own: string[] = [];
  const shared: string[] = [];
  const moved: Record<string, number> = {};
  for (const row of [...rows].sort((a, b) => a.appId.localeCompare(b.appId))) {
    if (row.siteOnly || row.ownAddress === null) shared.push(row.appId);
    else if (domain !== "" && row.ownAddress === ownAddressOf(row.appId, domain)) {
      own.push(row.appId);
    }
    if (row.movedAt !== null && row.movedAt + DRAIN_WINDOW_SECONDS > now) {
      moved[row.appId] = row.movedAt;
    }
  }
  return { own, shared, moved };
}

/** Raised for live code that holds no address map, as before STA-409. */
export class AddressMapMissingError extends Error {
  constructor(functionName: string) {
    super(
      `The edge function ${functionName} holds no address map, because the cloud's platform ` +
        "predates the current own addresses. Update the platform first: starkeep update --all.",
    );
    this.name = "AddressMapMissingError";
  }
}

/** `code` with its first line replaced by `map`'s line. */
export function replaceAddressMapLine(functionName: string, code: string, mapLine: string): string {
  const end = code.indexOf("\n");
  if (!code.startsWith(ADDRESS_MAP_MARKER) || end < 0) {
    throw new AddressMapMissingError(functionName);
  }
  return mapLine + code.slice(end);
}

/** Whether both functions that carry `map` stay under CloudFront's cap. */
export function addressMapFits(map: AddressMap, domain: string): boolean {
  const opts = { ownAddressDomain: domain };
  return [edgeRouterFunctionCode(map, opts), appAssetHostFunctionCode(map, opts)].every(
    (code) => Buffer.byteLength(code) <= FUNCTION_SIZE_LIMIT,
  );
}

/** A move time with as many digits as any the edge compares until 2286. */
const LATEST_MOVE = 9_999_999_999;

/**
 * Whether the edge has room for the web apps `appIds` under `domain` in every
 * map they can reach: each app on either address and each moved in the last
 * 30 days, the largest case. Every entry costs the same on either list, so a
 * map that this check admits stays under the cap after any move or address
 * change (F141, APP-LIFE-385).
 */
export function addressRoomFits(appIds: readonly string[], domain: string): boolean {
  const own = [...new Set(appIds)].sort();
  const moved = Object.fromEntries(own.map((id) => [id, LATEST_MOVE]));
  return addressMapFits({ own, shared: [], moved }, domain);
}

/** The refusal of an install or a move that the room cannot hold (APP-LIFE-385). */
export function noRoomMessage(appId: string): string {
  return (
    `The cloud's edge has no room for ${appId}: every web app takes room in the edge's 10 KB address map. ` +
    "Uninstall a web app to make room."
  );
}

/** The refusal of a platform deploy whose web apps the room cannot hold. */
export function edgeFullMessage(domain: string): string {
  return (
    `The cloud's edge has no room for its web apps${domain ? ` under ${domain}` : ""}: every web app takes room ` +
    "in the edge's 10 KB address map. Nothing was deployed. Uninstall a web app, then run the update again."
  );
}
