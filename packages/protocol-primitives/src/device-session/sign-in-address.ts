/**
 * The sign-in page's address on a cloud with its own domain, `auth.<domain>`
 * (STA-300).
 *
 * The page belongs to AWS, and the user pool has it on two addresses then: the
 * one that AWS gave the pool, which always works, and this one. The installer
 * creates the address, checks that it shows this cloud's page, and writes the
 * parameter below. The broker names the address only while the parameter does.
 *
 * Unlike the consent pages' parameter, this one needs no state in which both
 * addresses answer and nobody is sent on: both pages answer from the creation
 * to the deletion, and AWS accepts a code or a token of one address at the
 * other. A copy of the broker that still names the AWS address is right too.
 * Only a deletion waits, {@link SIGN_IN_ADDRESS_SWITCH_WAIT_MS} after the
 * parameter is gone, until no copy names the address any more.
 */
import { isCognitoDomain } from "./auth-config.js";

/** The address of the sign-in page on a cloud whose domain is `domain`. */
export function signInHostOf(domain: string): string {
  return `auth.${domain}`;
}

/** AWS's limit on the length of a user pool's own address. */
export const MAX_SIGN_IN_HOST_LENGTH = 63;

/** Why `domain` can carry no sign-in address, or null when it can. */
export function signInAddressProblem(domain: string): "too-long" | null {
  return signInHostOf(domain).length > MAX_SIGN_IN_HOST_LENGTH ? "too-long" : null;
}

/** The parameter that names the address while it is live. */
export function signInAddressParameterName(stackPrefix: string): string {
  return `/${stackPrefix}/app-creds/_sign-in-address`;
}

/** The parameter's value. */
export function formatSignInAddress(signInHost: string): string {
  return JSON.stringify({ signInHost });
}

/** The host name that the parameter's value names, or null when it names none. */
export function parseSignInAddress(raw: string): string | null {
  let value: { signInHost?: unknown } | null;
  try {
    value = JSON.parse(raw) as typeof value;
  } catch {
    return null;
  }
  const host = value?.signInHost;
  return isCognitoDomain(host) && host.startsWith("auth.") ? host : null;
}

/** How long the broker keeps the parameter's value, or its absence. */
export const SIGN_IN_ADDRESS_TTL_MS = 60_000;

/**
 * How long after the parameter's deletion no copy of the broker names the
 * address any more: the time that a copy keeps the value, and five seconds for
 * a late answer of Parameter Store and a redirect under way.
 */
export const SIGN_IN_ADDRESS_SWITCH_WAIT_MS = SIGN_IN_ADDRESS_TTL_MS + 5_000;
