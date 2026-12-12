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
 * A third rule is the account's apps (STA-351). The authorizer takes the app
 * from the route the gateway matched, because the cookie names none.
 *
 * - A page load for an app that the account may not use passes with the
 *   sentence that says so in the context. The gateway cannot render a page, so
 *   `@starkeep/app-client`'s Lambda adapter answers with the sentence and runs
 *   no app code. Every other request of the session is refused.
 * - A read that fails or takes too long passes the request. The gateway keeps
 *   every answer, a throw and a timeout included, for five minutes, so a
 *   refusal would lock a member out after one failed read. The broker asks
 *   again on every data request and serves none while its own read fails.
 *
 * The gateway caches the decision per identity source set, so the program
 * lists the route, the host-mode header and the edge's copy of the
 * `Sec-Fetch-*` headers (`x-starkeep-fetch-context`) beside the cookie. See
 * edge-functions.ts in the admin-installer.
 *
 * It never throws. An authorizer that throws is a 500, and on the auth path a
 * 500 is indistinguishable from an outage — every failure to verify the
 * session returns `{ isAuthorized: false }` instead.
 */
import {
  HOST_MODE_HEADER,
  hostModeOf,
  tokenCookieName,
} from "@starkeep/app-client/session-cookies";
import { USER_DATA_OWNER_APP_ID } from "./access-enforcer.js";
import { refuseAccountApp } from "./account-apps.js";
import { AppDsqlClientFactory, getAccountId, getAppCreds } from "./app-database.js";
import type { LambdaContext } from "./handler-utils.js";
import { cameThroughCloudFront } from "./origin-header.js";
import { userPoolConfig, verifyUserToken } from "./verify-user-token.js";

export { resetKeySetCache } from "./verify-user-token.js";

interface AuthorizerEvent {
  /** The route the gateway matched, such as `ANY /apps/photos/{proxy+}`. */
  routeKey?: string;
  headers?: Record<string, string | undefined>;
  requestContext?: { http?: { method?: string } };
}

interface AuthorizerContext extends LambdaContext {
  getRemainingTimeInMillis(): number;
}

/** Whether the request loads a page: a followed link, a typed address or a reload. */
function isPageLoad(mode: string | undefined, method: string | undefined): boolean {
  const m = (method ?? "").toUpperCase();
  return mode === "navigate" && (m === "GET" || m === "HEAD");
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
  return !isPageLoad(mode, method);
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

/** How long before the authorizer's own timeout it stops waiting for the read. */
const ANSWER_MARGIN_MS = 1000;

/**
 * Why the account may not use the app, as the sentence for the member, or null
 * for an app that the account may use and for a choice that could not be read
 * in time.
 */
async function refusedApp(
  userId: string,
  appId: string,
  context: AuthorizerContext,
): Promise<string | null> {
  let client: ReturnType<typeof openAsDrive> | null = null;
  const check = refuseAccountApp(userId, appId, () => (client ??= openAsDrive(context))).finally(
    () => {
      void client?.then((c) => c.end()).catch(() => {});
    },
  );
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<"late">((resolve) => {
    const wait = Math.max(0, context.getRemainingTimeInMillis() - ANSWER_MARGIN_MS);
    timer = setTimeout(() => resolve("late"), wait);
  });
  try {
    const answer = await Promise.race([check, tooLate]);
    if (answer === "late") {
      console.error("[session-authorizer] reading the account's apps took too long");
      return null;
    }
    // A failed read is logged where it fails.
    return answer?.status === 403 ? answer.message : null;
  } catch (err) {
    console.error("[session-authorizer] checking the account's apps failed:", err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** A database client as Starkeep Drive with no user, as the broker's `platformClient` opens. */
async function openAsDrive(context: AuthorizerContext) {
  const hostname = process.env.AURORA_ENDPOINT;
  const stackPrefix = process.env.STACK_PREFIX;
  if (!hostname || !stackPrefix) {
    throw new Error("AURORA_ENDPOINT and STACK_PREFIX env vars are required");
  }
  const creds = await getAppCreds(
    USER_DATA_OWNER_APP_ID,
    getAccountId(context.invokedFunctionArn),
    null,
  );
  return new AppDsqlClientFactory(USER_DATA_OWNER_APP_ID, creds, stackPrefix).createClient({
    hostname,
    region: process.env.AWS_REGION ?? "us-east-1",
  });
}

export async function handler(
  event: AuthorizerEvent,
  context?: AuthorizerContext,
): Promise<SimpleResponse> {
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
    const mode = headers["sec-fetch-mode"];
    const method = event.requestContext?.http?.method;
    if (fromAnotherSite(headers["sec-fetch-site"], mode, method)) return DENY;

    const claims = await verifyUserToken(token, cfg);
    if (!claims) return DENY;

    // The decision is cached by authorizerResultTtlInSeconds, so this context
    // is only as fresh as that window. Nothing downstream authorizes on it —
    // the broker verifies the end-user token itself — so `sub` is here for logs.
    const passed = { isAuthorized: true, context: { sub: claims.sub } };
    const appId = /^\S+ \/apps\/([^/]+)/.exec(event.routeKey ?? "")?.[1];
    if (!appId || !context) return passed;
    const refusal = await refusedApp(claims.sub, appId, context);
    if (refusal === null) return passed;
    return isPageLoad(mode, method)
      ? { isAuthorized: true, context: { sub: claims.sub, appRefusal: refusal } }
      : DENY;
  } catch (err) {
    console.error("[session-authorizer] unexpected failure:", err);
    return DENY;
  }
}
