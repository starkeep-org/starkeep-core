/**
 * Which address of the sign-in page a person's browser opens.
 *
 * AWS gives every user pool one address. On a cloud with its own domain the
 * page answers on `auth.<domain>` too, and the parameter of
 * `@starkeep/protocol-primitives`' `signInAddressParameterName` names it while
 * it is live. New sign-ins and sign-outs then open it.
 *
 * The cloud's own calls to AWS, for codes, renewals and ends of sign-ins,
 * always go to AWS's address. AWS accepts a code or a token of one address at
 * the other, and a dead DNS record must not end a connected program's access.
 */
import { GetParameterCommand, ParameterNotFound, type SSMClient } from "@aws-sdk/client-ssm";
import {
  parseSignInAddress,
  SIGN_IN_ADDRESS_TTL_MS,
  signInHostOf,
} from "@starkeep/protocol-primitives";

let cache: { name: string; host: string | null; readAt: number } | null = null;

/**
 * The live `auth.<domain>`, or null while sign-ins open AWS's address. The
 * absence is kept as long as a value. AWS's address always works, so a failed
 * read is logged, not kept, and answers null.
 */
export async function readSignInHost(
  ssm: SSMClient,
  name: string | undefined,
): Promise<string | null> {
  if (!name) return null;
  if (cache?.name === name && Date.now() - cache.readAt < SIGN_IN_ADDRESS_TTL_MS) return cache.host;
  const readAt = Date.now();
  let raw: string | undefined;
  try {
    raw = (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value;
  } catch (err) {
    if (!(err instanceof ParameterNotFound)) {
      console.error("[sign-in] the address of the sign-in page could not be read:", err);
      return null;
    }
  }
  const host = raw === undefined ? null : parseSignInAddress(raw);
  if (raw !== undefined && !host) {
    console.error("[sign-in] the parameter with the address of the sign-in page is malformed");
  }
  cache = { name, host, readAt };
  return host;
}

/**
 * Every address that a sign-in from a consent page may open. A form there can
 * end at the sign-in page through redirects, which some browsers hold against
 * the page's `form-action`, and another copy of this function may choose the
 * address. So the page names `auth.<domain>` by its own domain, whether or not
 * this copy knows the address to be live.
 */
export function signInHosts(opts: {
  awsHost: string;
  live: string | null;
  /** The host the request arrived on. */
  host: string;
  /** The cloud's main host. */
  publicHost: string | null;
}): string[] {
  const { awsHost, live, host, publicHost } = opts;
  const domain = host.startsWith("connect.")
    ? host.slice("connect.".length)
    : publicHost && !publicHost.endsWith(".cloudfront.net")
      ? publicHost
      : null;
  return [
    ...new Set([awsHost, ...(live ? [live] : []), ...(domain ? [signInHostOf(domain)] : [])]),
  ];
}

/** The cookies that AWS's sign-in page reads, those that matter most first. */
const PAGE_COOKIES = [
  "cognito",
  "csrf-state",
  "XSRF-TOKEN",
  "csrf-state-legacy",
  "page-data",
  "lang",
];
/** Every cookie path that a browser counts for `/oauth2/authorize` or `/login`. */
const PAGE_PATHS = ["/", "/oauth2", "/oauth2/", "/oauth2/authorize", "/login"];
/**
 * What the deletions may take of one answer, header names included. In a probe
 * of 2026-12-29, API Gateway handed on 31,000 bytes of them and failed with 502
 * at 40,000, and CloudFront handed on 16,000 and failed with 502 at 24,000. The
 * rest is for the redirect's address and the cookie of the sign-in itself.
 */
const MAX_DELETION_BYTES = 8_000;
/** The name of the header, its colon, its space and the line's end. */
const SET_COOKIE_BYTES = "set-cookie: \r\n".length;

/**
 * `Set-Cookie` values that delete the sign-in page's cookies of every page
 * beside it. A page under the domain, or under a parent of the domain, can set
 * cookies that the browser also sends to `auth.<domain>`. They could make a
 * sign-in fail long after the page is closed. AWS's own cookies belong to
 * `auth.<domain>` alone, so no other host can delete them.
 *
 * The most useful deletions come first, and the list ends at
 * {@link MAX_DELETION_BYTES}. A list that is cut stops no sign-in (ACCESS-860).
 *
 * Only a host under the domain can delete such cookies, so there is nothing to
 * send from the gateway's address, and nothing while sign-ins open AWS's
 * address, which has no such neighbour.
 */
export function pageCookieDeletions(signInHost: string | null, host: string): string[] {
  if (!signInHost?.startsWith("auth.")) return [];
  const domain = signInHost.slice("auth.".length);
  if (host !== domain && !host.endsWith(`.${domain}`)) return [];
  const labels = domain.split(".");
  // The nearest scope first: the cloud's own apps can write there.
  const scopes = labels.slice(0, -1).map((_, from) => labels.slice(from).join("."));
  const deletions: string[] = [];
  let bytes = 0;
  for (const name of PAGE_COOKIES) {
    // A browser keeps partitioned cookies apart, and a deletion reaches one kind.
    for (const kind of ["", "; Secure; Partitioned"]) {
      for (const scope of scopes) {
        for (const path of PAGE_PATHS) {
          const deletion = `${name}=; Domain=${scope}; Path=${path}; Max-Age=0${kind}`;
          bytes += SET_COOKIE_BYTES + deletion.length;
          if (bytes > MAX_DELETION_BYTES) return deletions;
          deletions.push(deletion);
        }
      }
    }
  }
  return deletions;
}

/** Test seam: forget the address. */
export function __resetSignInAddressForTests(): void {
  cache = null;
}
