/**
 * The suite's view of the sign-in page's own address, `auth.<domain>`
 * (STA-300): what AWS holds of it, which address a new sign-in opens, and the
 * cookies that a page beside it could plant. Everything here only reads.
 *
 * No message holds a cookie's value or an address's query, because a query can
 * carry a code or a state.
 */
import {
  CognitoIdentityProviderClient,
  DescribeUserPoolDomainCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { parseSignInAddress, signInAddressParameterName } from "@starkeep/protocol-primitives";
import { look, watchPage, type Look, type Seen, type WatchOptions } from "./connect.js";

/** The user pool and the certificate of a sign-in address, or null when AWS holds none. */
export async function signInAddress(
  host: string,
  region: string,
): Promise<{ userPoolId: string; certificateArn: string } | null> {
  const { DomainDescription: found } = await new CognitoIdentityProviderClient({ region }).send(
    new DescribeUserPoolDomainCommand({ Domain: host }),
  );
  if (!found?.UserPoolId) return null;
  return {
    userPoolId: found.UserPoolId,
    certificateArn: found.CustomDomainConfig?.CertificateArn ?? "",
  };
}

/** The address that the broker reads for new sign-ins, or null for AWS's own. */
export async function namedSignInHost(stackPrefix: string, region: string): Promise<string | null> {
  try {
    const read = await new SSMClient({ region }).send(
      new GetParameterCommand({ Name: signInAddressParameterName(stackPrefix) }),
    );
    const host = parseSignInAddress(read.Parameter?.Value ?? "");
    if (!host) throw new Error("the parameter of the sign-in page's address names no host");
    return host;
  } catch (err) {
    if ((err as { name?: string }).name === "ParameterNotFound") return null;
    throw err;
  }
}

/** The page that a sign-in opens first, on either address. */
const AUTHORIZE_PATH = "/oauth2/authorize";

/**
 * Start a sign-in from the gateway's link to the connections page, as a
 * signed-out member does, and return the host whose sign-in form answers. AWS
 * leads a sign-in of a client that it knows to `/login` on the same host, so an
 * answer of the cloud's own distribution counts as none.
 */
export async function signInPageHost(gatewayUrl: string, open: Look = look): Promise<string> {
  let url = new URL("/connections", gatewayUrl);
  // The gateway, connect.<domain> and the sign-in page: three answers at most.
  for (let answers = 0; answers < 3; answers++) {
    const { status, location } = await open(url.href);
    const next = location ? new URL(location, url) : null;
    if (status >= 400 || !next) throw new Error(`${url.host}${url.pathname} answered ${status}`);
    if (url.pathname === AUTHORIZE_PATH) {
      if (next.host === url.host && next.pathname === "/login") return url.host;
      throw new Error(`${url.host} led a sign-in to ${next.host}${next.pathname}`);
    }
    url = next;
  }
  throw new Error(`the sign-in did not reach the sign-in page, but ${url.host}${url.pathname}`);
}

/**
 * Start a sign-in every five seconds until `stop()`. One slow loop keeps the
 * load on AWS's sign-in page small, which the browser steps use too.
 */
export function watchSignInPage(
  gatewayUrl: string,
  options: WatchOptions = {},
): { stop: () => Promise<Seen> } {
  return watchPage((open) => signInPageHost(gatewayUrl, open), {
    loops: 1,
    everyMs: 5_000,
    ...options,
  });
}

/** The name of the header, its colon, its space and the line's end. */
const SET_COOKIE_BYTES = "set-cookie: \r\n".length;

/**
 * The deletions among an answer's `Set-Cookie` values that reach other pages'
 * cookies, and their bytes as the broker counts them
 * (`cloud-data-server/src/sign-in-address.ts`). The page's own cookies name no
 * domain.
 */
export function pageCookieDeletions(setCookies: readonly string[]): {
  count: number;
  bytes: number;
} {
  const deletions = setCookies.filter((c) => /; Domain=/i.test(c) && /; Max-Age=0(;|$)/i.test(c));
  return {
    count: deletions.length,
    bytes: deletions.reduce((sum, c) => sum + SET_COOKIE_BYTES + c.length, 0),
  };
}

const PLANTED = "planted";

/**
 * What a page under `scopes` writes to `document.cookie` to disturb the sign-in
 * page: the session's cookie, which names the account, and the one that stops a
 * sign-in, at each path that a browser sends to the page, plain and partitioned.
 */
export function plantedPageCookies(scopes: readonly string[]): string[] {
  return ["cognito", "csrf-state"].flatMap((name) =>
    ["", "; Partitioned"].flatMap((kind) =>
      scopes.flatMap((scope) =>
        ["/", "/oauth2", "/oauth2/", "/oauth2/authorize", "/login"].map(
          (path) => `${name}=${PLANTED}; Domain=${scope}; Path=${path}; Secure${kind}`,
        ),
      ),
    ),
  );
}

/** The planted ones among a browser's cookies, by name, scope, path and kind. */
export function plantedLeft(
  cookies: readonly { name: string; value: string; domain: string; path: string }[],
): string[] {
  return cookies
    .filter((c) => c.value === PLANTED)
    .map((c) => {
      const kind = (c as { partitionKey?: string }).partitionKey ? "partitioned" : "plain";
      return `${c.name} ${c.domain}${c.path} ${kind}`;
    });
}
