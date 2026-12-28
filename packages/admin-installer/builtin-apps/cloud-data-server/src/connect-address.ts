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
 */
import { GetParameterCommand, ParameterNotFound, type SSMClient } from "@aws-sdk/client-ssm";
import {
  CONNECT_ADDRESS_TTL_MS,
  CONNECT_JWKS_ROUTE,
  findConsentRoute,
  isGatewayHost,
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

/**
 * Whether `connect.<domain>` has an answer for a path: the pages, and the
 * public keys, which the installer reads to see that the name leads here.
 */
export function answersOnConnectAddress(method: string, rawPath: string): boolean {
  const route = findConsentRoute(method, rawPath)?.route;
  return route !== undefined && (route.browserPage || route.path === CONNECT_JWKS_ROUTE);
}

/**
 * How old the parameter's value may be for `connect.<domain>` to refuse a
 * page. Another copy of this function forwards as soon as it reads the
 * parameter, so a copy that holds an earlier value looks again.
 */
export const REFUSAL_MAX_AGE_MS = 1_000;

export type ConsentPlace =
  /** This host answers. An OAuth client reads `issuerHost` as the issuer on both hosts. */
  | { kind: "here"; issuerHost: string }
  | { kind: "forward"; answer: ConnectResponse }
  | { kind: "not-found" }
  | { kind: "unavailable" };

/** Where a request for a consent route is answered. */
export async function consentPlace(
  request: { host: string; method: string; rawPath: string; rawQuery: string },
  readAddress: (maxAgeMs?: number) => Promise<ConnectAddress | null>,
): Promise<ConsentPlace> {
  const { host } = request;
  const route = findConsentRoute(request.method, request.rawPath)?.route;
  if (!route) return { kind: "not-found" };

  if (arrivedOnConnectAddress(host)) {
    if (!answersOnConnectAddress(request.method, request.rawPath)) return { kind: "not-found" };
    // The installer reads the keys before it writes the parameter.
    if (!route.browserPage) return { kind: "here", issuerHost: host };
    let address: ConnectAddress | null;
    try {
      address = await readAddress();
      if (address?.connectHost !== host) address = await readAddress(REFUSAL_MAX_AGE_MS);
    } catch {
      return { kind: "unavailable" };
    }
    if (address?.connectHost !== host) return { kind: "not-found" };
    return { kind: "here", issuerHost: address.gatewayHost };
  }

  const here: ConsentPlace = { kind: "here", issuerHost: host };
  if (!route.forwards) return here;
  // The gateway can always serve the page, so an unreadable parameter costs
  // the person only the familiar address.
  const address = await readAddress().catch(() => null);
  if (!address?.forwards || address.gatewayHost !== host) return here;
  const query = request.rawQuery === "" ? "" : `?${request.rawQuery}`;
  return {
    kind: "forward",
    answer: redirect(`https://${address.connectHost}${route.path}${query}`),
  };
}

let cache: { name: string; address: ConnectAddress | null; readAt: number } | null = null;

/**
 * The live address, or null when the cloud has none. The absence is kept as
 * long as a value. A failed read is logged, thrown and not kept. `maxAgeMs`
 * is the greatest age of a kept answer that the caller accepts.
 */
export async function readConnectAddress(
  ssm: SSMClient,
  name: string | undefined,
  maxAgeMs = CONNECT_ADDRESS_TTL_MS,
): Promise<ConnectAddress | null> {
  if (!name) return null;
  if (cache?.name === name && Date.now() - cache.readAt < maxAgeMs) {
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
