/**
 * The platform's session authorizer — a REQUEST authorizer on the shared API
 * Gateway that reads the `sk_token` cookie (`__Host-sk_token` on an app's own
 * address) and verifies it against the user pool's JWKS.
 *
 * Why this exists rather than the JWT authorizer beside it: a JWT authorizer
 * reads a bare token from `Authorization`, and a browser navigating to a URL
 * cannot send that header. That limitation is why the first pass at this
 * design concluded the gateway could not gate a browser app at all, and pushed
 * enforcement into the app bundle instead — which is the app gating itself,
 * the assumption that produced the 2026-08 exposure. A REQUEST authorizer can
 * read any header, `Cookie` included, so the gateway can do the job after all.
 *
 * Two rules decide which cookie counts (STA-95):
 *
 * - On an app's own address the edge says `x-starkeep-host-mode: own`, and the
 *   authorizer reads `__Host-sk_token` only. A plain `sk_token` there can only
 *   be a cookie another app's page planted on the parent domain.
 * - A cookie-authenticated request that the browser sent from a page on
 *   another site is refused. Sibling hosts under one domain are one site, so
 *   `SameSite=Lax` still sends a member's cookie on a request from another
 *   app's own address; the browser's `Sec-Fetch-Site` says `same-site` there.
 *   A `GET` or `HEAD` navigation passes, as a followed link writes nothing
 *   and the sending page cannot read the answer. The rule matches the data
 *   proxy's `fromAnotherSite` in `@starkeep/app-client`.
 *
 * The gateway caches the decision per identity source set, so the program
 * lists the host-mode header and the edge's copy of the `Sec-Fetch-*` headers
 * (`x-starkeep-fetch-context`) beside the cookie, and the authorizer decides
 * from that copy alone. See edge-functions.ts in the
 * admin-installer.
 *
 * It never throws. An authorizer that throws is a 500, and on the auth path a
 * 500 is indistinguishable from an outage — every failure returns
 * `{ isAuthorized: false }` instead.
 */
import {
  HOST_MODE_HEADER,
  hostModeOf,
  tokenCookieName,
} from "@starkeep/app-client/session-cookies";
import { cameThroughCloudFront } from "./origin-header.js";
import { userPoolConfig, verifyUserToken } from "./verify-user-token.js";

export { resetKeySetCache } from "./verify-user-token.js";

interface AuthorizerEvent {
  headers?: Record<string, string | undefined>;
  requestContext?: { http?: { method?: string } };
}

/**
 * Whether the browser sent this request from a page on another site, by its
 * own `Sec-Fetch-Site` verdict, which no page can set. A request without the
 * header passes: servers, scripts and browsers that predate it send none.
 */
export function fromAnotherSite(
  site: string | undefined,
  mode: string | undefined,
  method: string | undefined,
): boolean {
  if (site !== "same-site" && site !== "cross-site") return false;
  const m = (method ?? "").toUpperCase();
  return !(mode === "navigate" && (m === "GET" || m === "HEAD"));
}

/**
 * The edge's copy of the viewer's fetch metadata: `<site> <mode> <METHOD>`,
 * with `-` for a header the viewer did not send. MUST match the router
 * function in the admin-installer's edge-functions.ts. Null when the header is
 * missing or malformed, which only a request that skipped the edge sends.
 */
export const FETCH_CONTEXT_HEADER = "x-starkeep-fetch-context";

export function fetchContextOf(
  value: string | undefined,
): { site: string | undefined; mode: string | undefined; method: string } | null {
  const parts = value?.split(" ");
  if (!parts || parts.length !== 3 || !parts[2]) return null;
  const [site, mode, method] = parts as [string, string, string];
  return {
    site: site === "-" ? undefined : site,
    mode: mode === "-" ? undefined : mode,
    method,
  };
}

interface SimpleResponse {
  isAuthorized: boolean;
  context?: Record<string, string>;
}

const DENY: SimpleResponse = { isAuthorized: false };

/**
 * Pull one cookie out of a `Cookie` header. Written by hand because the value
 * is a JWT — `=` padding and `.` separators — and a careless split on `=`
 * truncates it.
 */
export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    if (trimmed.slice(0, eq) !== name) continue;
    return decodeURIComponent(trimmed.slice(eq + 1));
  }
  return null;
}

export async function handler(event: AuthorizerEvent): Promise<SimpleResponse> {
  try {
    const cfg = userPoolConfig();
    if (!cfg) {
      console.error("[session-authorizer] no user pool configured in env");
      return DENY;
    }

    // API Gateway lower-cases header names in the v2 payload, but a caller can
    // still send `Cookie`, so check both rather than trusting one.
    const headers = event.headers ?? {};
    // An app's pages load through CloudFront only. On the gateway's own
    // hostname they would share an origin with the consent pages, which
    // issue credentials that leave the deployment. See origin-header.ts.
    if (!cameThroughCloudFront(headers)) return DENY;
    const tokenName = tokenCookieName(hostModeOf(headers[HOST_MODE_HEADER]));
    const token = readCookie(headers["cookie"] ?? headers["Cookie"], tokenName);
    if (!token) return DENY;
    // From the edge's copy, not the viewer's own headers: the copy is what
    // the gateway caches the decision on, and in a tier-3 run the viewer's
    // `Sec-Fetch-Mode` did not reach the authorizer, which then refused every
    // followed link from a sibling app.
    const context = fetchContextOf(headers[FETCH_CONTEXT_HEADER]);
    if (!context || fromAnotherSite(context.site, context.mode, context.method)) {
      return DENY;
    }

    const claims = await verifyUserToken(token, cfg);
    if (!claims) return DENY;

    // The decision is cached by authorizerResultTtlInSeconds, so this context
    // is only as fresh as that window. Nothing downstream authorizes on it —
    // the broker verifies the end-user token itself — so it is here for logs.
    return { isAuthorized: true, context: { sub: claims.sub } };
  } catch (err) {
    console.error("[session-authorizer] unexpected failure:", err);
    return DENY;
  }
}
