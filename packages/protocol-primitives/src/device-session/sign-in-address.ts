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

/** The cookies that AWS's sign-in page reads. */
const PAGE_COOKIES = [
  "cognito",
  "csrf-state",
  "csrf-state-legacy",
  "XSRF-TOKEN",
  "lang",
  "page-data",
];
/** Every cookie path that a browser counts for `/oauth2/authorize` or `/login`. */
const PAGE_PATHS = ["/", "/oauth2", "/oauth2/", "/oauth2/authorize", "/login"];

/**
 * What one answer carries: 60 `Set-Cookie` headers and 4,800 bytes of them. A
 * try through the cloud's distribution carried 60 deletions of 4,818 bytes.
 * AWS documents no limit for the headers of an answer.
 */
export const COOKIE_DELETIONS_PER_ANSWER = { count: 60, bytes: 4_800 } as const;
/** The name of the header, its colon, its space and the line's end. */
const SET_COOKIE_BYTES = "set-cookie: \r\n".length;

/** A sign-in redirects to itself at most four times to send all deletions. */
export const MAX_DELETION_ANSWERS = 5;

/**
 * `Set-Cookie` values that delete the sign-in page's cookies of every page
 * beside it, one list for each answer that must carry them. A page under the
 * domain, or under a parent of the domain, can set cookies that the browser
 * also sends to `auth.<domain>`. They could make a sign-in fail long after the
 * page is closed. AWS's own cookies belong to `auth.<domain>` alone, so no
 * other host can delete them.
 */
export function signInCookieDeletions(domain: string): string[][] {
  const labels = domain.split(".");
  // The nearest scope first: the cloud's own apps can write there.
  const scopes = labels.slice(0, -1).map((_, from) => labels.slice(from).join("."));
  const answers: string[][] = [];
  let bytes = Infinity;
  // A browser keeps partitioned cookies apart, and a deletion reaches one kind.
  for (const kind of ["", "; Secure; Partitioned"]) {
    for (const scope of scopes) {
      for (const path of PAGE_PATHS) {
        for (const name of PAGE_COOKIES) {
          const deletion = `${name}=; Domain=${scope}; Path=${path}; Max-Age=0${kind}`;
          bytes += SET_COOKIE_BYTES + deletion.length;
          if (
            bytes > COOKIE_DELETIONS_PER_ANSWER.bytes ||
            answers.at(-1)!.length === COOKIE_DELETIONS_PER_ANSWER.count
          ) {
            answers.push([]);
            bytes = SET_COOKIE_BYTES + deletion.length;
          }
          answers.at(-1)!.push(deletion);
        }
      }
    }
  }
  return answers;
}

/**
 * Why `domain` can carry no sign-in address, or null when it can. A phone app
 * from before this feature opens no address whose last label holds a digit or
 * a hyphen (`isCognitoDomain`), so such a domain would lock the phone out. A
 * domain with many parts would send each sign-in through too many redirects
 * ({@link MAX_DELETION_ANSWERS}).
 */
export function signInAddressProblem(
  domain: string,
): "too-long" | "ending" | "too-many-parts" | null {
  const host = signInHostOf(domain);
  if (host.length > MAX_SIGN_IN_HOST_LENGTH) return "too-long";
  if (!isCognitoDomain(host)) return "ending";
  return signInCookieDeletions(domain).length > MAX_DELETION_ANSWERS ? "too-many-parts" : null;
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
  return isCognitoDomain(host) && /^auth(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

/** How long the broker keeps the parameter's value, or its absence. */
export const SIGN_IN_ADDRESS_TTL_MS = 60_000;

/**
 * How long after the parameter's deletion no copy of the broker names the
 * address any more: the time that a copy keeps the value, and five seconds for
 * a late answer of Parameter Store and a redirect under way.
 */
export const SIGN_IN_ADDRESS_SWITCH_WAIT_MS = SIGN_IN_ADDRESS_TTL_MS + 5_000;
