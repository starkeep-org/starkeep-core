/**
 * What the consent pages share: the request and response shapes, cookies,
 * the CSRF check, page rendering with its security headers, the managed
 * login round trip, and the sign-in that waits for the person's answer.
 *
 * Three flows use these. `connect-routes.ts` serves the pasted-token consent
 * and the connections list, `job-consent.ts` a background job, and
 * `oauth-authorize.ts` an OAuth client's authorization request. They answer
 * only on the gateway's execute-api hostname and on `connect.<domain>`; see
 * `connect-routes.ts` for why.
 */
import { createHash, randomBytes } from "node:crypto";
import { OWN_HOST_COOKIE_PREFIX, parseCookieHeader } from "@starkeep/app-client/session-cookies";
import {
  CONNECT_AUTHORIZE_APPROVE_ROUTE,
  CONNECT_CALLBACK_ROUTE,
  CONNECTIONS_ROUTE,
  escapeMarkup,
} from "@starkeep/protocol-primitives";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { within } from "./account-apps.js";
import {
  openRefreshToken,
  sealRefreshToken,
  secretsEqual,
  type DelegationSigningKey,
} from "./delegation-tokens.js";
import {
  AUTHORIZATION_TTL_MS,
  deleteAuthorization,
  deleteExpiredAuthorizations,
  findAuthorization,
  insertAuthorization,
  newDelegationId,
  type AuthorizationRow,
  type ConnectableApp,
} from "./delegation-store.js";
import { pageCookieDeletions } from "./sign-in-address.js";
import { verifyUserToken, type PoolConfig } from "./verify-user-token.js";
import type { ClientDeps } from "./oauth-clients.js";
import { holdsCommonData, type Decider, type OwnScope } from "./request-scope.js";

/**
 * A page cookie's full name. The prefix makes a browser refuse a cookie of
 * that name that another host sets for the parent domain. The pages read no
 * cookie without the prefix.
 */
export const pageCookieName = (name: string) => OWN_HOST_COOKIE_PREFIX + name;

const PENDING_COOKIE = pageCookieName("sk_connect");
const PENDING_MAX_AGE_S = 600;
const CSRF_COOKIE = pageCookieName("sk_connect_csrf");
/** Ties a consent form to the browser that signed in. */
const AUTHORIZATION_COOKIE = pageCookieName("sk_oauth_authz");
const CLEANUP_INTERVAL_MS = 60_000;

/** The expiries a user may pick for a delegation, in days. */
export const EXPIRY_DAYS = [7, 30, 90, 365] as const;
export const DEFAULT_EXPIRY_DAYS = 90;

export interface ConnectDeps extends Decider {
  /** The connectors client, or null when the deployment predates it. */
  pool: PoolConfig | null;
  /** The managed login page's host name from AWS, which the cloud itself calls. */
  cognitoDomain: string | undefined;
  /**
   * On a cloud with its own domain, the host that a sign-in opens now, and
   * every host that one may open from a form (`sign-in-address.ts`). Absent
   * elsewhere, where both are `cognitoDomain`.
   */
  signInPage?: { host: string; hosts: readonly string[] };
  /** The hostname the request arrived on: the execute-api hostname, or `connect.<domain>`. */
  host: string;
  /** The execute-api hostname, also when the request arrived on `connect.<domain>`. */
  gatewayHost: string;
  signingKey(): Promise<DelegationSigningKey | null>;
  /** A database client as the platform's standing identity, untagged. */
  db(): Promise<DatabaseClient>;
  /** The installed apps that serve outside clients. */
  connectableApps(): Promise<ConnectableApp[]>;
  /** The deployment's browser-facing host names: the resources' hosts. */
  viewerHosts(): Promise<string[]>;
  /** The deployment's canonical browser-facing host, where apps answer. */
  publicHost(): Promise<string>;
  /** Drop a revoked delegation or job enrollment from this container's row caches. */
  forgetDelegation(id: string): void;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** Test seam for the client metadata document fetch. */
  clients?: ClientDeps;
}

export interface ConnectRequest {
  method: string;
  rawPath: string;
  query: Record<string, string | undefined>;
  /** Lower-cased header names. */
  headers: Record<string, string | undefined>;
  cookieHeader: string | undefined;
  body: string;
}

export interface ConnectResponse {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
}

// ---------------------------------------------------------------------------
// Cookies, headers and pages
// ---------------------------------------------------------------------------

/** One `Set-Cookie`. A `__Host-` cookie needs `Path=/` and `Secure`. */
export function cookie(name: string, value: string, maxAge: number): string {
  return (
    `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax` +
    (maxAge === 0 ? "; Expires=Thu, 01 Jan 1970 00:00:00 GMT" : "")
  );
}

/**
 * The pages' security headers. `formTargets` are origins a form on the page
 * may reach beyond the page itself and the managed login page: an OAuth
 * consent adds the client's redirect origin, because some browsers apply
 * `form-action` to the redirect that follows the approval.
 */
export function securityHeaders(
  signInHosts: readonly string[],
  formTargets: readonly string[] = [],
): Record<string, string> {
  const targets = ["'self'", ...signInHosts.map((host) => `https://${host}`), ...formTargets].join(
    " ",
  );
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      `default-src 'none'; style-src 'unsafe-inline'; form-action ${targets}; ` +
      `frame-ancestors 'none'; base-uri 'none'`,
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
}

/** What a page needs to name the sign-in page's hosts. */
type PageDeps = Pick<ConnectDeps, "cognitoDomain" | "signInPage">;

const STYLE =
  "body{font-family:system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;" +
  "line-height:1.5}label{display:block;margin:.75rem 0 .25rem}input,select{font:inherit}" +
  "code,textarea{font-family:ui-monospace,monospace}textarea{width:100%;height:8rem}" +
  "table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.25rem .5rem;" +
  "border-bottom:1px solid #ccc}.warn{color:#8a4b00}dt{font-weight:600}dd{margin:0 0 .5rem}" +
  "td form{display:inline-block;margin:.25rem 0}";

/** Characters that change the writing direction of the text after them. */
const DIRECTION_MARKS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * One page. `title` is plain text and `body` is markup. Names that an app or a
 * program chose stand in the page's own sentences, so the page drops the
 * characters with which a name could turn those sentences around.
 */
export function html(
  deps: PageDeps,
  status: number,
  title: string,
  body: string,
  cookies: string[] = [],
  formTargets: readonly string[] = [],
): ConnectResponse {
  return {
    statusCode: status,
    headers: securityHeaders(
      deps.signInPage?.hosts ?? (deps.cognitoDomain ? [deps.cognitoDomain] : []),
      formTargets,
    ),
    cookies,
    body:
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeMarkup(title)}</title>` +
      `<meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<style>${STYLE}</style></head><body><h1>${escapeMarkup(title)}</h1>` +
      `${body.replace(DIRECTION_MARKS, "")}</body></html>`,
  };
}

export function message(
  deps: PageDeps,
  status: number,
  text: string,
  cookies: string[] = [],
): ConnectResponse {
  return html(
    deps,
    status,
    "Starkeep",
    `<p>${escapeMarkup(text)}</p><p><a href="${CONNECTIONS_ROUTE}">Your connections</a></p>`,
    cookies,
  );
}

export function redirect(location: string, cookies: string[] = [], status = 302): ConnectResponse {
  return {
    statusCode: status,
    headers: { Location: location, "Cache-Control": "no-store" },
    cookies,
    body: "",
  };
}

/**
 * Whether a POST came from this origin. `Sec-Fetch-Site` answers directly in
 * current browsers; an older browser that does not send it must send an
 * `Origin` naming this host.
 */
export function sameOriginPost(headers: Record<string, string | undefined>, host: string): boolean {
  const site = headers["sec-fetch-site"];
  if (site !== undefined) return site === "same-origin";
  return headers["origin"] === `https://${host}`;
}

export function csrfFor(req: ConnectRequest): { token: string; cookies: string[] } {
  const existing = parseCookieHeader(req.cookieHeader)[CSRF_COOKIE];
  if (existing && /^[A-Za-z0-9_-]{32,}$/.test(existing)) return { token: existing, cookies: [] };
  const token = randomBytes(24).toString("base64url");
  return { token, cookies: [cookie(CSRF_COOKIE, token, 60 * 60 * 24)] };
}

export function csrfOk(req: ConnectRequest, form: URLSearchParams): boolean {
  const expected = parseCookieHeader(req.cookieHeader)[CSRF_COOKIE];
  const got = form.get("csrf");
  return !!expected && !!got && secretsEqual(expected, got);
}

// ---------------------------------------------------------------------------
// Sign-in round trip
// ---------------------------------------------------------------------------

/**
 * What a sign-in carries through managed login in the pending cookie. Each
 * flow adds its own fields under its own `kind`; `state` and `verifier`
 * belong to the managed login request itself.
 */
export interface PendingBase {
  kind: string;
  state: string;
  verifier: string;
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function callbackUrl(deps: ConnectDeps): string {
  return `https://${deps.host}${CONNECT_CALLBACK_ROUTE}`;
}

/** The query parameter that counts the answers before this one. */
export const CLEARED = "cleared";

function pendingCookie(pending: PendingBase & { cleared?: number }): string {
  return cookie(
    PENDING_COOKIE,
    Buffer.from(JSON.stringify(pending)).toString("base64url"),
    PENDING_MAX_AGE_S,
  );
}

/**
 * Send the browser to the sign-in page, and delete the cookies that pages
 * beside `auth.<domain>` set for it. When one answer cannot carry every
 * deletion, the browser first passes through the callback, the one page that
 * reads the sign-in in flight ({@link continueSignIn}).
 */
export function startSignIn(
  deps: ConnectDeps,
  pending: PendingBase,
  cookies: string[] = [],
): ConnectResponse {
  return sendToSignIn(deps, pending, 0, cookies);
}

/**
 * The next answer of a sign-in whose deletions need several. The pending
 * cookie counts them too, so a link with a made-up count skips no deletion, and
 * a browser that keeps no cookie gets a page and no loop. Null when the request
 * is not the next step. The caller has checked `state`.
 */
export function continueSignIn(req: ConnectRequest, deps: ConnectDeps): ConnectResponse | null {
  const pending = readPendingJson(req) as (PendingBase & { cleared?: unknown }) | null;
  const sent = Number(req.query[CLEARED]);
  if (!pending || !(sent > 0) || pending.cleared !== sent) return null;
  return sendToSignIn(deps, pending, sent);
}

function sendToSignIn(
  deps: ConnectDeps,
  pending: PendingBase,
  sent: number,
  cookies: string[] = [],
): ConnectResponse {
  const answers = pageCookieDeletions(deps.signInPage?.host ?? null, deps.host);
  const deletions = answers[sent] ?? [];
  if (sent < answers.length - 1) {
    const cleared = sent + 1;
    const next = new URLSearchParams({ state: pending.state, [CLEARED]: String(cleared) });
    return redirect(`${CONNECT_CALLBACK_ROUTE}?${next}`, [
      ...cookies,
      pendingCookie({ ...pending, cleared }),
      ...deletions,
    ]);
  }
  const authorize = new URL(
    `https://${deps.signInPage?.host ?? deps.cognitoDomain}/oauth2/authorize`,
  );
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: deps.pool!.userPoolClientId,
    redirect_uri: callbackUrl(deps),
    scope: "openid email",
    state: pending.state,
    code_challenge: pkceChallenge(pending.verifier),
    code_challenge_method: "S256",
  }).toString();
  const own = sent === 0 ? [pendingCookie(pending)] : [];
  return redirect(authorize.toString(), [...cookies, ...own, ...deletions]);
}

export function newPendingIds(): { state: string; verifier: string } {
  return {
    state: randomBytes(16).toString("base64url"),
    verifier: randomBytes(32).toString("base64url"),
  };
}

/** The pending cookie's JSON, or null when it is absent or malformed. */
export function readPendingJson(req: ConnectRequest): Record<string, unknown> | null {
  const raw = parseCookieHeader(req.cookieHeader)[PENDING_COOKIE];
  if (!raw) return null;
  try {
    const p = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (typeof p !== "object" || p === null) return null;
    const pending = p as Record<string, unknown>;
    if (typeof pending.state !== "string" || typeof pending.verifier !== "string") return null;
    return pending;
  } catch {
    return null;
  }
}

export const clearPending = () => cookie(PENDING_COOKIE, "", 0);

export interface Tokens {
  idToken: string;
  refreshToken: string;
  userId: string;
  email: string | undefined;
  groups: readonly string[];
}

export async function exchangeCode(
  deps: ConnectDeps,
  code: string,
  verifier: string,
): Promise<Tokens | null> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const res = await doFetch(`https://${deps.cognitoDomain}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: deps.pool!.userPoolClientId,
      code,
      redirect_uri: callbackUrl(deps),
      code_verifier: verifier,
    }).toString(),
  });
  const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    console.warn(`[connect] the token exchange answered ${res.status}`);
    return null;
  }
  const idToken = typeof answer.id_token === "string" ? answer.id_token : null;
  const refreshToken = typeof answer.refresh_token === "string" ? answer.refresh_token : null;
  if (!idToken || !refreshToken) return null;
  const claims = await verifyUserToken(idToken, deps.pool!);
  if (!claims) return null;
  return {
    idToken,
    refreshToken,
    userId: claims.sub,
    email: claims.email,
    groups: claims.groups,
  };
}

/**
 * How long an answer waits for Cognito to end a refresh token. The gateway
 * gives up on a request after 30 seconds, and the person then sees no page.
 */
export const REVOKE_WAIT_MS = 3_000;

/** End one refresh token at Cognito. A failure, or no answer in time, is logged and not fatal. */
export async function revokeAtCognito(
  deps: Pick<ConnectDeps, "cognitoDomain" | "pool" | "fetch">,
  refreshToken: string,
): Promise<void> {
  try {
    const sent = (deps.fetch ?? globalThis.fetch)(`https://${deps.cognitoDomain}/oauth2/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: refreshToken,
        client_id: deps.pool!.userPoolClientId,
      }).toString(),
    });
    const res = await within(sent, REVOKE_WAIT_MS);
    if (!res.ok) console.warn(`[connect] revoking a refresh token answered ${res.status}`);
  } catch (err) {
    console.warn("[connect] revoking a refresh token failed:", err);
  }
}

// ---------------------------------------------------------------------------
// The sign-in that waits for the person's answer
// ---------------------------------------------------------------------------

/** The scope of a token's or a job's row whose account holds common data. */
const COMMON_DATA_SCOPE = "common-data";

let lastCleanupMs = 0;

/** Test seam. */
export function resetAuthorizationCleanup(): void {
  lastCleanupMs = 0;
}

/**
 * Delete expired authorization rows, at most once a minute per container,
 * and revoke the Cognito refresh token of each one no code exchange claimed.
 * Best effort: a failure is logged and the request goes on.
 */
async function cleanUpExpired(deps: ConnectDeps, now: number): Promise<void> {
  if (now - lastCleanupMs < CLEANUP_INTERVAL_MS) return;
  lastCleanupMs = now;
  try {
    const rows = await deleteExpiredAuthorizations(await deps.db(), now);
    // All at once, because the visitor's page waits for them.
    const unclaimed = rows.filter((r) => r.used_at_ms === null);
    await Promise.all(unclaimed.map((row) => endSignIn(deps, row)));
  } catch (err) {
    console.warn("[oauth] cleaning up expired authorizations failed:", err);
  }
}

/** Send the browser to the managed login. The consent form follows the sign-in. */
export async function startConsent<T extends PendingBase>(
  deps: ConnectDeps,
  request: Omit<T, "state" | "verifier">,
): Promise<ConnectResponse> {
  await cleanUpExpired(deps, (deps.now ?? Date.now)());
  return startSignIn(deps, { ...request, ...newPendingIds() } as T);
}

/** End the sign-in that a deleted row kept, at Cognito. */
async function endSignIn(deps: ConnectDeps, row: AuthorizationRow): Promise<void> {
  const key = await deps.signingKey();
  const refresh = key && openRefreshToken(key.refreshKey, row.id, row.cognito_refresh_ciphertext);
  if (refresh) await revokeAtCognito(deps, refresh);
}

/** Delete a request that the person did not approve, and end its sign-in. */
export async function dropSignIn(deps: ConnectDeps, id: string): Promise<void> {
  const deleted = await deleteAuthorization(await deps.db(), id);
  if (deleted) await endSignIn(deps, deleted);
}

/** What a consent form asks for. A token and a job name only the route of their form. */
export type HeldRequest = Pick<AuthorizationRow, "app_id" | "resource"> & Partial<AuthorizationRow>;

/**
 * Keep a sign-in until the person answers the consent form, for ten minutes.
 * The return from the managed login proves only that some browser signed in,
 * so nothing is granted before the person approves on a page that names the
 * account. Without a row, the sign-in ends at Cognito and `page` says why.
 *
 * With an empty `app_id` the person picks the app on the form, and
 * {@link admitHeld} decides about it.
 */
export async function holdSignIn(
  deps: ConnectDeps,
  tokens: Tokens,
  request: HeldRequest,
): Promise<
  { ok: true; row: AuthorizationRow; cookies: string[] } | { ok: false; page: ConnectResponse }
> {
  const refuse = async (status: number, text: string) => {
    await revokeAtCognito(deps, tokens.refreshToken);
    return { ok: false as const, page: message(deps, status, text, [clearPending()]) };
  };
  if (request.app_id) {
    const admission = await deps.admit({
      personId: tokens.userId,
      commonData: holdsCommonData(tokens.groups),
      asks: "app",
      app: request.app_id,
    });
    if (!admission.ok) return await refuse(admission.status, admission.message);
  }
  const key = await deps.signingKey();
  if (!key) return await refuse(503, "Outside access is not set up on this cloud yet.");
  const now = (deps.now ?? Date.now)();
  const id = newDelegationId();
  const row: AuthorizationRow = {
    client_id: "",
    client_name: "",
    redirect_uri: "",
    state: null,
    code_challenge: "",
    requested_scope: holdsCommonData(tokens.groups) ? COMMON_DATA_SCOPE : "",
    ...request,
    id,
    user_id: tokens.userId,
    user_email: tokens.email ?? "",
    mode: null,
    days: null,
    cognito_refresh_ciphertext: sealRefreshToken(key.refreshKey, id, tokens.refreshToken),
    code_hash: null,
    code_expires_at_ms: null,
    created_at_ms: now,
    expires_at_ms: now + AUTHORIZATION_TTL_MS,
    used_at_ms: null,
  };
  await insertAuthorization(await deps.db(), row);
  return {
    ok: true,
    row,
    cookies: [clearPending(), cookie(AUTHORIZATION_COOKIE, id, AUTHORIZATION_TTL_MS / 1000)],
  };
}

/** The account that a page acts for, as an entry of the page's list. */
export const signedInAs = (account: string) =>
  `<dt>Signed in as</dt><dd>${escapeMarkup(account)}</dd>`;

/** The account of a consent form. */
export const accountOf = (row: AuthorizationRow) => row.user_email || row.user_id;

/** The one route that takes the answer to a row's consent form. */
const formRoute = (row: AuthorizationRow) =>
  row.client_id ? CONNECT_AUTHORIZE_APPROVE_ROUTE : row.resource;

/** The start of a consent form: the CSRF token and the sign-in that the form answers. */
export function heldForm(row: AuthorizationRow, csrf: string): string {
  return (
    `<form method="post" action="${formRoute(row)}">` +
    `<input type="hidden" name="csrf" value="${escapeMarkup(csrf)}">` +
    `<input type="hidden" name="authorization" value="${escapeMarkup(row.id)}">`
  );
}

/** A posted consent form that passed every check, with the sign-in that it answers. */
export interface HeldSignIn {
  form: URLSearchParams;
  row: AuthorizationRow;
  db: DatabaseClient;
  /** The cookie that ends the form in this browser. */
  clear: string;
  /** The page for a form whose row another post took first. */
  answered: ConnectResponse;
}

/**
 * The sign-in that a posted consent form answers. The account comes from the
 * row, never from a cookie, so it is the one that the page named.
 */
export async function heldSignIn(
  req: ConnectRequest,
  deps: ConnectDeps,
  again = "Open the consent page again.",
): Promise<{ ok: true; held: HeldSignIn } | { ok: false; page: ConnectResponse }> {
  const refuse = (status: number, text: string, cookies?: string[]) => ({
    ok: false as const,
    page: message(deps, status, text, cookies),
  });
  if (!sameOriginPost(req.headers, deps.host)) {
    return refuse(403, "This request did not come from the consent page.");
  }
  const form = new URLSearchParams(req.body);
  const bound = parseCookieHeader(req.cookieHeader)[AUTHORIZATION_COOKIE];
  if (!csrfOk(req, form) || !bound) return refuse(403, `This form has expired. ${again}`);
  if (!secretsEqual(form.get("authorization") ?? "", bound)) {
    return refuse(400, `This consent page was replaced by a newer one in this browser. ${again}`);
  }
  const clear = cookie(AUTHORIZATION_COOKIE, "", 0);
  const answered = refuse(400, `This consent has expired or was already answered. ${again}`, [
    clear,
  ]);
  const db = await deps.db();
  const row = await findAuthorization(db, bound);
  if (!row || row.expires_at_ms <= (deps.now ?? Date.now)() || row.code_hash !== null) {
    return answered;
  }
  if (req.rawPath !== formRoute(row)) return answered;
  return { ok: true, held: { form, row, db, clear, answered: answered.page } };
}

/**
 * Decide about the row's account and the app that the person approves. A
 * refusal ends the sign-in. The row outlives a check that failed, so the
 * person can approve again.
 */
export async function admitHeld(
  deps: ConnectDeps,
  { row, clear }: HeldSignIn,
  app: string,
): Promise<{ ok: true; scope: OwnScope } | { ok: false; page: ConnectResponse }> {
  // A program's request keeps the program's own scope. Its callback read the
  // groups, and the first request with the program's token reads them again.
  const commonData = row.client_id ? "unchecked" : row.requested_scope === COMMON_DATA_SCOPE;
  const admission = await deps.admit(
    { personId: row.user_id, commonData, asks: "app", app },
    { confirmRefusal: true },
  );
  if (admission.ok) return admission;
  const refused = admission.reason !== "unavailable";
  if (refused) await dropSignIn(deps, row.id);
  return {
    ok: false,
    page: message(deps, admission.status, admission.message, refused ? [clear] : []),
  };
}
