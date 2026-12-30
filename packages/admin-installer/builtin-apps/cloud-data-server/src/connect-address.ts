/**
 * The two addresses of the consent and connections pages.
 *
 * Without a domain of its own, a cloud serves the pages on the gateway's
 * execute-api host name. With one, a second gateway leads `connect.<domain>`
 * to this function, and the first one's links forward there. The parameter of
 * `@starkeep/protocol-primitives`' `ConnectAddress` names both hosts while the
 * new address is live.
 *
 * - The second gateway has one route for every path, so this module, and no
 *   gateway route, decides what `connect.<domain>` answers.
 * - A request is accepted only on one of the two hosts, compared exactly.
 * - A forward goes to the parameter's host with the request's own query. It
 *   carries no cookie, and no form ever forwards.
 * - Each host describes itself as an OAuth issuer, and both answer programs. An
 *   app on the cloud's domain names `connect.<domain>`. An app on the
 *   cloudfront.net address, which outlives every domain, names the gateway.
 */
import { GetParameterCommand, ParameterNotFound, type SSMClient } from "@aws-sdk/client-ssm";
import {
  CONNECT_ADDRESS_TTL_MS,
  CONNECT_AUTHORIZE_ROUTE,
  connectHostOf,
  findConsentRoute,
  isGatewayHost,
  OAUTH_AS_METADATA_ROUTE,
  parseConnectAddress,
  type ConnectAddress,
} from "@starkeep/protocol-primitives";
import { redirect, type ConnectResponse } from "./connect-pages.js";

/**
 * Whether a request arrived on another name than the gateway's own, which can
 * only be the second gateway's `connect.<domain>`. An event without a host
 * name comes from no gateway.
 */
export function arrivedOnConnectAddress(host: string): boolean {
  return host !== "" && !isGatewayHost(host);
}

/** Whether `connect.<domain>` has an answer for a path: a consent route, or its own description. */
export function answersOnConnectAddress(method: string, rawPath: string): boolean {
  return (
    findConsentRoute(method, rawPath) !== null ||
    (method === "GET" && rawPath === OAUTH_AS_METADATA_ROUTE)
  );
}

/**
 * The query that the gateway adds when it forwards a program's request for an
 * approval. The program read the gateway's description, and it refuses an
 * answer whose `iss` names another issuer.
 */
export const FORWARDED_ISSUER = { name: "starkeep_issuer", value: "gateway" } as const;

/**
 * The host of the authorization server that an app on `viewerHost` names. A
 * program drops its connection when this host changes, so a failed read of the
 * address throws instead of naming the other host.
 */
export async function issuerHostFor(
  viewerHost: string,
  gatewayHost: string,
  readAddress: () => Promise<ConnectAddress | null>,
): Promise<string> {
  if (viewerHost.endsWith(".cloudfront.net")) return gatewayHost;
  const address = await readAddress();
  return address?.forwards &&
    address.gatewayHost === gatewayHost &&
    address.connectHost === connectHostOf(viewerHost)
    ? address.connectHost
    : gatewayHost;
}

export type ConsentPlace =
  | { kind: "here"; gatewayHost: string }
  | { kind: "forward"; answer: ConnectResponse }
  | { kind: "not-found" }
  | { kind: "unavailable" };

/** Where a request for a consent route is answered. */
export async function consentPlace(
  request: { host: string; method: string; rawPath: string; rawQuery: string },
  readAddress: () => Promise<ConnectAddress | null>,
): Promise<ConsentPlace> {
  const { host } = request;
  const route = findConsentRoute(request.method, request.rawPath)?.route;
  if (!route) return { kind: "not-found" };

  if (arrivedOnConnectAddress(host)) {
    // The installer reads the keys before it writes the parameter, and a
    // program renews its access until the name is gone.
    if (!route.browserPage) return { kind: "here", gatewayHost: host };
    let address: ConnectAddress | null;
    try {
      address = await readAddress();
    } catch {
      return { kind: "unavailable" };
    }
    if (address?.connectHost !== host) return { kind: "not-found" };
    return { kind: "here", gatewayHost: address.gatewayHost };
  }

  const here: ConsentPlace = { kind: "here", gatewayHost: host };
  if (!route.forwards) return here;
  // The gateway can always serve the page, so an unreadable parameter costs
  // the person only the familiar address.
  const address = await readAddress().catch(() => null);
  if (!address?.forwards || address.gatewayHost !== host) return here;
  const mark =
    route.path === CONNECT_AUTHORIZE_ROUTE
      ? `${FORWARDED_ISSUER.name}=${FORWARDED_ISSUER.value}`
      : "";
  const query = [request.rawQuery, mark].filter(Boolean).join("&");
  return {
    kind: "forward",
    answer: redirect(`https://${address.connectHost}${route.path}${query && `?${query}`}`),
  };
}

let cache: { name: string; address: ConnectAddress | null; readAt: number } | null = null;

/**
 * The live address, or null when the cloud has none. The absence is kept as
 * long as a value. A failed read is logged, thrown and not kept.
 */
export async function readConnectAddress(
  ssm: SSMClient,
  name: string | undefined,
): Promise<ConnectAddress | null> {
  if (!name) return null;
  if (cache?.name === name && Date.now() - cache.readAt < CONNECT_ADDRESS_TTL_MS) {
    return cache.address;
  }
  const readAt = Date.now();
  let raw: string | undefined;
  try {
    raw = (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value;
  } catch (err) {
    if (!(err instanceof ParameterNotFound)) {
      console.error("[connect] the address of the consent pages could not be read:", err);
      throw err;
    }
  }
  const address = raw === undefined ? null : parseConnectAddress(raw);
  if (raw !== undefined && !address) {
    console.error("[connect] the parameter with the address of the consent pages is malformed");
  }
  cache = { name, address, readAt };
  return address;
}

/** Test seam: forget the address. */
export function __resetConnectAddressForTests(): void {
  cache = null;
}
