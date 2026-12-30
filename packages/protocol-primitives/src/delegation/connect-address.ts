/**
 * The consent and connections pages' address on a cloud with its own domain,
 * `connect.<domain>`.
 *
 * The name leads straight to the gateway and never through CloudFront, so no
 * app's page shares its origin. The installer creates the name, checks it on
 * the live cloud, and then writes the parameter below. The broker answers the
 * pages on the name only while the parameter names both hosts, and forwards
 * the gateway's own links there only while the parameter says so.
 */

/** The address of the consent pages on a cloud whose domain is `domain`. */
export function connectHostOf(domain: string): string {
  return `connect.${domain}`;
}

/** The parameter's value: the two hosts that serve the consent pages, and the forward. */
export interface ConnectAddress {
  /** The gateway's own execute-api host name, the OAuth issuer of apps on the cloudfront.net name. */
  readonly gatewayHost: string;
  /** `connect.<domain>`, the OAuth issuer of apps on the domain while the links lead there. */
  readonly connectHost: string;
  /**
   * Whether the gateway's own links lead to `connectHost`, which answers in
   * both states. The installer writes false for
   * {@link CONNECT_ADDRESS_SWITCH_WAIT_MS} before the first true and after the
   * last one, because each copy of the broker learns of a change by itself.
   */
  readonly forwards: boolean;
}

/** The parameter that names the address while it is live. */
export function connectAddressParameterName(stackPrefix: string): string {
  return `/${stackPrefix}/app-creds/_connect-address`;
}

/** How long the broker keeps the parameter's value, or its absence. */
export const CONNECT_ADDRESS_TTL_MS = 60_000;

/**
 * How long after a write of the parameter every copy of the broker knows the
 * new value: the time that a copy keeps the earlier one, and five seconds for
 * a late answer of Parameter Store and a redirect under way.
 */
export const CONNECT_ADDRESS_SWITCH_WAIT_MS = CONNECT_ADDRESS_TTL_MS + 5_000;

/** Whether `host` is the name that AWS gave a gateway. */
export function isGatewayHost(host: string): boolean {
  return /^[a-z0-9-]+\.execute-api\.[a-z0-9.-]+$/i.test(host);
}

/** The value of the parameter, or null when it names no usable pair of hosts. */
export function parseConnectAddress(raw: string): ConnectAddress | null {
  let value: Partial<Record<keyof ConnectAddress, unknown>> | null;
  try {
    value = JSON.parse(raw) as typeof value;
  } catch {
    return null;
  }
  const { gatewayHost, connectHost, forwards } = value ?? {};
  if (typeof forwards !== "boolean") return null;
  if (typeof gatewayHost !== "string" || !isGatewayHost(gatewayHost)) return null;
  if (typeof connectHost !== "string" || !/^connect(\.[a-z0-9-]+)+$/.test(connectHost)) return null;
  return { gatewayHost, connectHost, forwards };
}
