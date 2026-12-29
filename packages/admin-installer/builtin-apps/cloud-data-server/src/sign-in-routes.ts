/**
 * The platform's sign-in pages for cloud apps.
 *
 * A cloud app is untrusted code, so it must never receive a password: a
 * password an app held would sign in to every other app and, for an admin, to
 * the deployment itself. These routes send the browser to Cognito's managed
 * login page instead, and set the app's session cookies when the browser comes
 * back. App code receives tokens, as `HttpOnly` cookies, and never a password.
 *
 * On the shared address:
 *
 * - `GET /auth/start?app=<appId>&return=<path>` makes a PKCE verifier and a
 *   `state`, keeps both in a short-lived cookie at `/auth`, and redirects to
 *   the managed login page.
 * - `GET /auth/callback` checks `state`, exchanges the code with the verifier,
 *   refuses an account that may not use the app, sets the app's `sk_session`
 *   and `sk_token` at `/apps/<appId>`, and returns the browser to the app.
 * - `GET /auth/sign-out?app=<appId>` clears the app's cookies and ends the
 *   managed login session, without which the next "Sign in" would skip the
 *   password.
 * - `GET /auth/signed-out` is where Cognito returns the browser after that,
 *   and sends it back to the app.
 *
 * On an app's own address (STA-95), Cognito still returns to the main host's
 * callback, because the cloud-apps client registers only the main hosts:
 * registering every own address would cap a deployment near 49 such apps and
 * give every app install a Cognito permission.
 *
 * - `/auth/start` seals the verifier, the app, its host, the return path and
 *   a nonce into `state` (`sign-in-seal.ts`), and keeps the nonce in a
 *   `__Host-sk_sign_in` cookie on the app's host.
 * - `/auth/callback` on the main host opens `state`, exchanges the code, keeps
 *   the session for 60 seconds under a single-use code
 *   (`sign-in-handoffs.ts`), and sends the browser to the app's host.
 * - `GET /auth/complete?code=<code>` on the app's host takes the session,
 *   checks it against the nonce cookie, and sets `__Host-sk_session` and
 *   `__Host-sk_token`. The nonce is what stops a handoff code that another
 *   person's sign-in produced from signing this browser in.
 * - `/auth/sign-out` on the app's host clears the app's cookies and sends the
 *   browser through the main host's `/auth/sign-out` with a sealed return.
 *   Cognito drops `state` on a logout that names `logout_uri` and matches the
 *   address exactly, so the main host keeps the sealed return in its
 *   `sk_sign_out` cookie, and `/auth/signed-out` opens it and returns the
 *   browser to the app's host.
 *
 * The shared-address routes live on the shared origin, outside every app's
 * `/apps/<appId>` path, so no app's routes shadow them. Every app there shares
 * the origin, so a malicious app's script can act inside another app's path
 * with that app's cookies, and these routes add no reach beyond that.
 *
 * Every failure answers a page that says what went wrong, never a 500: on the
 * sign-in path a 500 reads as an outage when a refusal is what happened.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  OWN_HOST_COOKIE_PREFIX,
  SESSION_MAX_AGE_S,
  appMountPath,
  clearCookies,
  cookiePath,
  parseCookieHeader,
  sessionCookie,
  setCookie,
  tokenCookie,
} from "@starkeep/app-client/session-cookies";
import {
  AUTH_CALLBACK_ROUTE,
  AUTH_COMPLETE_ROUTE,
  AUTH_SIGNED_OUT_ROUTE,
  AUTH_SIGN_OUT_ROUTE,
  AUTH_START_ROUTE,
  escapeMarkup,
} from "@starkeep/protocol-primitives";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { ACCOUNT_APPS_WAIT_MS } from "./account-apps.js";
import { holdsCommonData, type Decider } from "./request-scope.js";
import { revokeAtCognito } from "./connect-pages.js";
import { DatabaseNotReached } from "./database-connection.js";
import { secretsEqual, type DelegationSigningKey } from "./delegation-tokens.js";
import {
  HANDOFF_TTL_MS,
  deleteExpiredHandoffs,
  handoffIdOf,
  insertHandoff,
  newHandoffCode,
  takeHandoff,
} from "./sign-in-handoffs.js";
import { pageCookieDeletions } from "./sign-in-address.js";
import { openValue, sealValue, signInSealKey } from "./sign-in-seal.js";
import { userPoolConfig, verifyUserToken } from "./verify-user-token.js";

/** The sign-in attempt in flight, from `/auth/start` to `/auth/callback`. */
const PENDING_COOKIE = "sk_sign_in";
/**
 * On an app's own address, the nonce of the sign-in in flight, from
 * `/auth/start` to `/auth/complete`. A `__Host-` cookie, so no sibling host
 * can plant one.
 */
const OWN_PENDING_COOKIE = `${OWN_HOST_COOKIE_PREFIX}sk_sign_in`;
/** Marks a `state` or a sign-out return the broker sealed for an own address. */
const SEALED_PREFIX = "o1.";
const STATE_PURPOSE = "sign-in-state";
const SIGN_OUT_PURPOSE = "sign-out-return";
const handoffPurpose = (id: string) => `sign-in-handoff:${id}`;
/** At most one sweep of expired handoffs per minute per container. */
const CLEANUP_INTERVAL_MS = 60_000;
let lastCleanupMs = 0;
/** The app a sign-out returns to, from `/auth/sign-out` to `/auth/signed-out`. */
const SIGN_OUT_COOKIE = "sk_sign_out";
const AUTH_COOKIE_PATH = "/auth";
/** Long enough to type a password and set a new one; short enough to go stale. */
const PENDING_MAX_AGE_S = 600;

const APP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** Apps with no browser surface, which therefore have no session to start. */
const NO_SESSION_APPS: ReadonlySet<string> = new Set(["starkeep-drive", "cloud-data-server"]);

/** An app's own address: the app and its host, `<appId>.<domain>`. */
export interface OwnAddress {
  appId: string;
  host: string;
}

export interface SignInRouteDeps extends Pick<Decider, "admit"> {
  /**
   * The browser-facing base the request arrived on, when that is a main
   * address: the custom domain or the CloudFront domain. The callback and the
   * logout return go to this base, so a shared-address sign-in finishes on
   * the host whose cookies it set.
   */
  publicBaseUrl(): Promise<string>;
  /**
   * The canonical main base, where a sign-in on an own address returns from
   * the managed login page. Always one of the cloud-apps client's callbacks.
   */
  mainBaseUrl(): Promise<string>;
  /**
   * The own address the request arrived on, null on a main address, and
   * `"unknown"` when the edge marked the host as an own address that the
   * broker cannot confirm, as before the signing config names the domain.
   */
  ownAddress(): Promise<OwnAddress | null | "unknown">;
  /** Whether `appId` names an installed app. */
  isInstalled(appId: string): Promise<boolean>;
  /** The key the sealed values derive from. Null turns own-address sign-in off. */
  signingKey(): Promise<DelegationSigningKey | null>;
  /** The platform database, which holds the handoffs. */
  db(): Promise<DatabaseClient>;
  /** The live `auth.<domain>`, or null while sign-ins open AWS's address. */
  signInHost?(): Promise<string | null>;
  /** Cognito's token endpoint is reached through this. */
  fetch?: typeof globalThis.fetch;
  /** Test seam. */
  now?: () => number;
}

export interface SignInRequest {
  method: string;
  rawPath: string;
  query: Record<string, string | undefined>;
  cookieHeader: string | undefined;
}

export interface SignInResponse {
  statusCode: number;
  headers: Record<string, string>;
  /** HTTP API payload v2 sends each entry as its own `Set-Cookie`. */
  cookies?: string[];
  body: string;
}

interface PendingSignIn {
  state: string;
  verifier: string;
  app: string;
  return: string;
}

const SIGN_IN_ROUTES: ReadonlySet<string> = new Set([
  AUTH_START_ROUTE,
  AUTH_CALLBACK_ROUTE,
  AUTH_COMPLETE_ROUTE,
  AUTH_SIGN_OUT_ROUTE,
  AUTH_SIGNED_OUT_ROUTE,
]);

export function isSignInRoute(method: string, rawPath: string): boolean {
  return method === "GET" && SIGN_IN_ROUTES.has(rawPath);
}

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

/** The PKCE challenge for a verifier: SHA-256, base64url, no padding. */
export function pkceChallenge(verifier: string): string {
  return base64Url(createHash("sha256").update(verifier).digest());
}

function redirect(location: string, cookies: string[] = []): SignInResponse {
  return {
    statusCode: 302,
    // Per-browser answers that depend on cookies: never a shared cache entry.
    // No referrer, so a handoff code in this address or the last one never
    // reaches the next page.
    headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    cookies,
    body: "",
  };
}

/** A plain page saying what went wrong, with a way on when there is one. */
function page(
  status: number,
  message: string,
  backTo?: string,
  cookies: string[] = [],
  label = "Back",
): SignInResponse {
  const back = backTo ? `<p><a href="${escapeMarkup(backTo)}">${label}</a></p>` : "";
  return {
    statusCode: status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    cookies,
    body:
      `<!doctype html><html><head><meta charset="utf-8"><title>Starkeep</title>` +
      `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
      `<body><p>${escapeMarkup(message)}</p>${back}</body></html>`,
  };
}

/**
 * Whether `path` is a same-origin address under the app's own mount. Anything
 * else would make `/auth/callback` an open redirect, or hand one app's
 * sign-in to another app's page.
 */
export function isReturnPathFor(appId: string, path: string): boolean {
  const mount = cookiePath(appId);
  if (path !== mount && !path.startsWith(`${mount}/`) && !path.startsWith(`${mount}?`)) {
    return false;
  }
  // A backslash or a second slash can turn a path into another host in some
  // browsers, and a dot segment can climb out of the mount.
  if (/[\\\s]/.test(path) || path.includes("//")) return false;
  const pathname = path.split(/[?#]/, 1)[0]!;
  return !pathname.split("/").some((segment) => {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    return decoded === "." || decoded === ".." || decoded.includes("/");
  });
}

function readPending(cookieHeader: string | undefined): PendingSignIn | null {
  const raw = parseCookieHeader(cookieHeader)[PENDING_COOKIE];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const { state, verifier, app } = parsed;
    const ret = parsed.return;
    if (
      typeof state !== "string" ||
      typeof verifier !== "string" ||
      typeof app !== "string" ||
      typeof ret !== "string"
    ) {
      return null;
    }
    return { state, verifier, app, return: ret };
  } catch {
    return null;
  }
}

const clearPending = () => setCookie(PENDING_COOKIE, "", { path: AUTH_COOKIE_PATH, maxAge: 0 });
const clearOwnPending = () => setCookie(OWN_PENDING_COOKIE, "", { path: "/", maxAge: 0 });

const EXPIRED = "This sign-in has expired or was started elsewhere. Start it again.";
const MISMATCHED = "This sign-in does not match the one this browser started.";
const NOT_SET_UP = "Sign-in is not set up on this cloud yet.";
const OTHER_APP = "This sign-in link names an app that this address does not serve.";

interface SignInSettings {
  /** The sign-in page's host name from AWS, which the cloud itself calls. */
  domain: string;
  clientId: string;
  callbackUrl: string;
  signedOutUrl: string;
}

/** What every route needs from the deployment for `base`, or null when sign-in is off. */
function settingsFor(base: string): SignInSettings | null {
  const domain = process.env.STARKEEP_COGNITO_DOMAIN;
  const pool = userPoolConfig();
  if (!domain || !pool) return null;
  const trimmed = base.replace(/\/+$/, "");
  return {
    domain,
    clientId: pool.userPoolClientId,
    callbackUrl: `${trimmed}${AUTH_CALLBACK_ROUTE}`,
    signedOutUrl: `${trimmed}${AUTH_SIGNED_OUT_ROUTE}`,
  };
}

/** The settings for the main address the request arrived on. */
async function settings(deps: SignInRouteDeps): Promise<SignInSettings | null> {
  return settingsFor(await deps.publicBaseUrl());
}

function nowMs(deps: SignInRouteDeps): number {
  return (deps.now ?? Date.now)();
}

async function sealKeyOf(deps: SignInRouteDeps): Promise<Buffer | null> {
  const key = await deps.signingKey();
  return key ? signInSealKey(key) : null;
}

/** The named string fields of an opened value, or null when any is missing. */
function stringFields<K extends string>(
  value: Record<string, unknown> | null,
  keys: readonly K[],
): Record<K, string> | null {
  if (!value) return null;
  const out = {} as Record<K, string>;
  for (const k of keys) {
    const v = value[k];
    if (typeof v !== "string") return null;
    out[k] = v;
  }
  return out;
}

/** The host of the sign-in page that a browser opens (`sign-in-address.ts`). */
async function pageHost(cfg: SignInSettings, deps: SignInRouteDeps): Promise<string> {
  return (await deps.signInHost?.()) ?? cfg.domain;
}

async function authorizeUrl(
  cfg: SignInSettings,
  state: string,
  verifier: string,
  deps: SignInRouteDeps,
): Promise<string> {
  const authorize = new URL(`https://${await pageHost(cfg, deps)}/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: cfg.callbackUrl,
    scope: "openid email",
    state,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
  }).toString();
  return authorize.toString();
}

async function start(req: SignInRequest, deps: SignInRouteDeps): Promise<SignInResponse> {
  const appId = req.query.app ?? "";
  const returnPath = req.query.return ?? `${cookiePath(appId)}/`;
  if (!APP_ID_PATTERN.test(appId) || NO_SESSION_APPS.has(appId)) {
    return page(400, "This sign-in link names no app.");
  }
  if (!isReturnPathFor(appId, returnPath)) {
    return page(400, "This sign-in link returns somewhere outside the app.");
  }
  const own = await deps.ownAddress();
  if (own === "unknown") return page(503, NOT_SET_UP);
  if (own && own.appId !== appId) return page(400, OTHER_APP);
  if (!(await deps.isInstalled(appId))) {
    return page(404, `No app called ${appId} is installed on this cloud.`);
  }
  if (own) return startOnOwnAddress(appId, returnPath, own, deps);

  const cfg = await settings(deps);
  if (!cfg) return page(503, NOT_SET_UP);
  const pending: PendingSignIn = {
    state: base64Url(randomBytes(16)),
    verifier: base64Url(randomBytes(32)),
    app: appId,
    return: returnPath,
  };
  return redirect(await authorizeUrl(cfg, pending.state, pending.verifier, deps), [
    setCookie(PENDING_COOKIE, base64Url(Buffer.from(JSON.stringify(pending))), {
      path: AUTH_COOKIE_PATH,
      maxAge: PENDING_MAX_AGE_S,
    }),
  ]);
}

/**
 * Start a sign-in on an app's own address. The managed login page returns to
 * the main host, which holds no cookie of this sign-in, so the verifier and
 * the rest ride sealed in `state`. The nonce stays behind in a cookie on the
 * app's host, for `/auth/complete` to match.
 */
async function startOnOwnAddress(
  appId: string,
  returnPath: string,
  own: OwnAddress,
  deps: SignInRouteDeps,
): Promise<SignInResponse> {
  const cfg = settingsFor(await deps.mainBaseUrl());
  const key = await sealKeyOf(deps);
  if (!cfg || !key) return page(503, NOT_SET_UP);
  const verifier = base64Url(randomBytes(32));
  const nonce = base64Url(randomBytes(16));
  const state =
    SEALED_PREFIX +
    sealValue(
      key,
      STATE_PURPOSE,
      {
        app: appId,
        host: own.host,
        return: returnPath,
        verifier,
        nonce,
        callback: cfg.callbackUrl,
      },
      nowMs(deps) + PENDING_MAX_AGE_S * 1000,
    );
  return redirect(await authorizeUrl(cfg, state, verifier, deps), [
    setCookie(OWN_PENDING_COOKIE, nonce, { path: "/", maxAge: PENDING_MAX_AGE_S }),
  ]);
}

interface TokenAnswer {
  id_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

interface Exchanged {
  userId: string;
  /** The groups of the verified ID token. */
  groups: readonly string[];
  idToken: string;
  refreshToken: string;
  expiresIn: number;
}

/**
 * Exchange the managed login page's code with the verifier, and check the ID
 * token as every data-plane call checks it. A page on any failure;
 * `failCookies` go with the refusals that end the attempt.
 */
async function exchangeCode(
  cfg: Pick<SignInSettings, "domain" | "clientId" | "callbackUrl">,
  code: string,
  verifier: string,
  deps: SignInRouteDeps,
  backTo: string,
  failCookies: string[],
): Promise<Exchanged | SignInResponse> {
  const pool = userPoolConfig();
  if (!pool) return page(503, NOT_SET_UP);
  const doFetch = deps.fetch ?? globalThis.fetch;
  let answer: TokenAnswer;
  try {
    const res = await doFetch(`https://${cfg.domain}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: cfg.clientId,
        code,
        redirect_uri: cfg.callbackUrl,
        code_verifier: verifier,
      }).toString(),
    });
    answer = (await res.json().catch(() => ({}))) as TokenAnswer;
    if (!res.ok) {
      console.warn(`[sign-in] the token exchange answered ${res.status}`);
      return page(400, "Sign-in could not be completed. Start it again.", backTo, failCookies);
    }
  } catch (err) {
    console.error("[sign-in] the token exchange failed:", err);
    return page(502, "The sign-in service did not answer. Try again.", backTo);
  }
  const idToken = typeof answer.id_token === "string" ? answer.id_token : null;
  const refreshToken = typeof answer.refresh_token === "string" ? answer.refresh_token : null;
  const expiresIn = typeof answer.expires_in === "number" ? answer.expires_in : 3600;
  // Checked as every data-plane call checks it: the cloud-apps client, this
  // pool, an ID token, not expired.
  const claims = idToken && refreshToken ? await verifyUserToken(idToken, pool) : null;
  if (!idToken || !refreshToken || !claims) {
    return page(400, "Sign-in returned an unusable session. Start it again.", backTo, failCookies);
  }
  return { userId: claims.sub, groups: claims.groups, idToken, refreshToken, expiresIn };
}

/**
 * The page for an account that may not use the app, or null. It ends the
 * sign-in at Cognito, so no refresh token outlives a session that never began.
 *
 * A check that fails, or takes too long, refuses nobody: the sign-in must not
 * depend on the database for accounts that nobody limited. The session gives a
 * refused account no data, because the data server repeats the check on every
 * request that carries it, and serves nothing while the check fails.
 *
 * `appBase` is the origin of the app's own address, or empty on the shared
 * address. A refused account's way on is the sign-out, which ends the managed
 * login session: the app's own page would sign the same account in again
 * without a question, and bring it back here.
 */
async function refuseAccount(
  tokens: Exchanged,
  appId: string,
  appBase: string,
  cfg: Pick<SignInSettings, "domain">,
  deps: SignInRouteDeps,
  cookies: string[],
): Promise<SignInResponse | null> {
  const admission = await deps.admit(
    {
      personId: tokens.userId,
      commonData: holdsCommonData(tokens.groups),
      asks: "app",
      app: appId,
    },
    { waitMs: ACCOUNT_APPS_WAIT_MS },
  );
  if (admission.ok) return null;
  if (admission.reason !== "app-not-allowed") {
    console.warn(`[sign-in] signed in to ${appId} without a check of the account's apps`);
    return null;
  }
  await revokeAtCognito(
    { cognitoDomain: cfg.domain, pool: userPoolConfig(), ...(deps.fetch && { fetch: deps.fetch }) },
    tokens.refreshToken,
  );
  return page(
    admission.status,
    admission.message,
    `${appBase}${AUTH_SIGN_OUT_ROUTE}?${new URLSearchParams({ app: appId })}`,
    cookies,
    "Sign out",
  );
}

async function callback(req: SignInRequest, deps: SignInRouteDeps): Promise<SignInResponse> {
  const state = req.query.state;
  if (state?.startsWith(SEALED_PREFIX)) {
    return callbackForOwnAddress(state.slice(SEALED_PREFIX.length), req, deps);
  }
  const pending = readPending(req.cookieHeader);
  if (!pending) return page(400, EXPIRED);
  const backTo = `${cookiePath(pending.app)}/`;
  if (!state || state !== pending.state) {
    return page(400, MISMATCHED, backTo, [clearPending()]);
  }
  if (req.query.error) {
    return page(
      400,
      `Sign-in did not finish: ${req.query.error_description ?? req.query.error}`,
      backTo,
      [clearPending()],
    );
  }
  const code = req.query.code;
  if (!code) return page(400, "Sign-in returned no code.", backTo, [clearPending()]);
  // The cookie came from this browser, which any app on the origin can write
  // to, so its claims are checked again rather than trusted.
  if (!APP_ID_PATTERN.test(pending.app) || !isReturnPathFor(pending.app, pending.return)) {
    return page(400, "This sign-in names no app.", undefined, [clearPending()]);
  }
  const cfg = await settings(deps);
  if (!cfg) return page(503, NOT_SET_UP);
  const tokens = await exchangeCode(cfg, code, pending.verifier, deps, backTo, [clearPending()]);
  if ("statusCode" in tokens) return tokens;
  const refused = await refuseAccount(tokens, pending.app, "", cfg, deps, [clearPending()]);
  if (refused) return refused;
  return redirect(pending.return, [
    clearPending(),
    sessionCookie(pending.app, tokens.refreshToken, SESSION_MAX_AGE_S),
    tokenCookie(pending.app, tokens.idToken, tokens.expiresIn),
  ]);
}

const STATE_FIELDS = ["app", "host", "return", "verifier", "nonce", "callback"] as const;

/**
 * The main host's half of a sign-in on an own address: open `state`, exchange
 * the code, and hand the session to the app's host under a single-use code.
 * The sealed `state` names the host, so the browser goes nowhere the broker
 * did not choose at `/auth/start`.
 */
async function callbackForOwnAddress(
  sealed: string,
  req: SignInRequest,
  deps: SignInRouteDeps,
): Promise<SignInResponse> {
  const key = await sealKeyOf(deps);
  const pending = key
    ? stringFields(openValue(key, STATE_PURPOSE, sealed, nowMs(deps)), STATE_FIELDS)
    : null;
  if (!key || !pending) return page(400, EXPIRED);
  const backTo = `https://${pending.host}${appMountPath(pending.app)}/`;
  if (req.query.error) {
    return page(
      400,
      `Sign-in did not finish: ${req.query.error_description ?? req.query.error}`,
      backTo,
    );
  }
  const code = req.query.code;
  if (!code) return page(400, "Sign-in returned no code.", backTo);
  const pool = userPoolConfig();
  const domain = process.env.STARKEEP_COGNITO_DOMAIN;
  if (!pool || !domain) return page(503, NOT_SET_UP);
  const tokens = await exchangeCode(
    { domain, clientId: pool.userPoolClientId, callbackUrl: pending.callback },
    code,
    pending.verifier,
    deps,
    backTo,
    [],
  );
  if ("statusCode" in tokens) return tokens;
  // Before the handoff row exists, so `/auth/complete` needs no check.
  const refused = await refuseAccount(
    tokens,
    pending.app,
    `https://${pending.host}`,
    { domain },
    deps,
    [],
  );
  if (refused) return refused;

  let db: DatabaseClient;
  try {
    db = await deps.db();
  } catch (err) {
    // The one-time code is spent, so a reload of this address cannot succeed:
    // the way on is a new sign-in, never the 503 that invites a repeat.
    if (!(err instanceof DatabaseNotReached)) throw err;
    console.error("[sign-in] the handoff reached no database:", err);
    return page(500, "The cloud isn't answering. Start the sign-in again.", backTo);
  }
  const now = nowMs(deps);
  await sweepExpiredHandoffs(db, now);
  const handoff = newHandoffCode();
  const expiresAt = now + HANDOFF_TTL_MS;
  await insertHandoff(db, {
    id: handoff.id,
    payload_ciphertext: sealValue(
      key,
      handoffPurpose(handoff.id),
      {
        app: pending.app,
        host: pending.host,
        return: pending.return,
        nonce: pending.nonce,
        idToken: tokens.idToken,
        refreshToken: tokens.refreshToken,
        idTokenExpiresAt: now + tokens.expiresIn * 1000,
      },
      expiresAt,
    ),
    created_at_ms: now,
    expires_at_ms: expiresAt,
  });
  const complete = `https://${pending.host}${AUTH_COMPLETE_ROUTE}?${new URLSearchParams({ code: handoff.code })}`;
  return redirect(complete);
}

/** Delete expired handoffs, at most once a minute per container. A failure only waits. */
async function sweepExpiredHandoffs(db: DatabaseClient, now: number): Promise<void> {
  if (now - lastCleanupMs < CLEANUP_INTERVAL_MS) return;
  lastCleanupMs = now;
  try {
    await deleteExpiredHandoffs(db, now);
  } catch (err) {
    console.warn("[sign-in] deleting expired handoffs failed:", err);
  }
}

/** Test seam. */
export function __resetHandoffSweepForTests(): void {
  lastCleanupMs = 0;
}

const HANDOFF_FIELDS = ["app", "host", "return", "nonce", "idToken", "refreshToken"] as const;

/**
 * The app host's half: take the handoff the code names, check it against this
 * browser's nonce, and set the app's cookies on this host. The take deletes
 * the row before any check, so a code works once whatever the outcome.
 */
async function complete(req: SignInRequest, deps: SignInRouteDeps): Promise<SignInResponse> {
  const own = await deps.ownAddress();
  if (own === "unknown") return page(503, NOT_SET_UP);
  if (!own) return page(400, "This sign-in link names no app.");
  const backTo = `${appMountPath(own.appId)}/`;
  const code = req.query.code;
  if (!code) return page(400, EXPIRED, backTo, [clearOwnPending()]);
  const key = await sealKeyOf(deps);
  if (!key) return page(503, NOT_SET_UP);

  const id = handoffIdOf(code);
  const row = await takeHandoff(await deps.db(), id);
  const now = nowMs(deps);
  const opened =
    row && row.expires_at_ms > now
      ? openValue(key, handoffPurpose(id), row.payload_ciphertext, now)
      : null;
  const session = stringFields(opened, HANDOFF_FIELDS);
  const tokenExpiresAt = opened?.idTokenExpiresAt;
  if (!session || typeof tokenExpiresAt !== "number") {
    return page(400, EXPIRED, backTo, [clearOwnPending()]);
  }
  if (session.app !== own.appId || session.host !== own.host) {
    return page(400, MISMATCHED, backTo, [clearOwnPending()]);
  }
  const nonce = parseCookieHeader(req.cookieHeader)[OWN_PENDING_COOKIE];
  if (!nonce) return page(400, EXPIRED, backTo, [clearOwnPending()]);
  if (!secretsEqual(nonce, session.nonce)) {
    return page(400, MISMATCHED, backTo, [clearOwnPending()]);
  }
  return redirect(session.return, [
    clearOwnPending(),
    sessionCookie(own.appId, session.refreshToken, SESSION_MAX_AGE_S, "own"),
    tokenCookie(
      own.appId,
      session.idToken,
      Math.max(0, Math.floor((tokenExpiresAt - now) / 1000)),
      "own",
    ),
  ]);
}

async function signOut(req: SignInRequest, deps: SignInRouteDeps): Promise<SignInResponse> {
  const own = await deps.ownAddress();
  if (own === "unknown") return page(503, NOT_SET_UP);
  const sealedReturn = req.query.return;
  if (!own && sealedReturn !== undefined) return signOutReturningToOwnAddress(sealedReturn, deps);

  const appId = req.query.app ?? "";
  if (!APP_ID_PATTERN.test(appId) || NO_SESSION_APPS.has(appId)) {
    return page(400, "This sign-out link names no app.");
  }
  if (own) return signOutOnOwnAddress(appId, own, deps);

  const cookies = [
    ...clearCookies(appId),
    setCookie(SIGN_OUT_COOKIE, appId, { path: AUTH_COOKIE_PATH, maxAge: PENDING_MAX_AGE_S }),
  ];
  const cfg = await settings(deps);
  // With no sign-in page to end, clearing the app's cookies is the whole job.
  if (!cfg) return redirect(`${cookiePath(appId)}/`, clearCookies(appId));
  return redirect(await logoutUrl(cfg, deps), cookies);
}

async function logoutUrl(cfg: SignInSettings, deps: SignInRouteDeps): Promise<string> {
  const logout = new URL(`https://${await pageHost(cfg, deps)}/logout`);
  logout.search = new URLSearchParams({
    client_id: cfg.clientId,
    logout_uri: cfg.signedOutUrl,
  }).toString();
  return logout.toString();
}

/**
 * Sign out on an app's own address: clear the app's cookies here, then pass
 * through the main host's `/auth/sign-out`, because the managed login page's
 * logout returns only to a registered main-host address.
 */
async function signOutOnOwnAddress(
  appId: string,
  own: OwnAddress,
  deps: SignInRouteDeps,
): Promise<SignInResponse> {
  if (appId !== own.appId) return page(400, "This sign-out link names no app.");
  const cleared = [...clearCookies(appId, "own"), clearOwnPending()];
  const main = await deps.mainBaseUrl();
  const key = await sealKeyOf(deps);
  // With no sign-in page to end, clearing the app's cookies is the whole job.
  if (!settingsFor(main) || !key) return redirect(`${appMountPath(appId)}/`, cleared);
  const sealed =
    SEALED_PREFIX +
    sealValue(
      key,
      SIGN_OUT_PURPOSE,
      { app: appId, host: own.host },
      nowMs(deps) + PENDING_MAX_AGE_S * 1000,
    );
  const hop = `${main.replace(/\/+$/, "")}${AUTH_SIGN_OUT_ROUTE}?${new URLSearchParams({ return: sealed })}`;
  return redirect(hop, cleared);
}

const SIGN_OUT_FIELDS = ["app", "host"] as const;

function openSignOutReturn(
  key: Buffer,
  sealed: string,
  now: number,
): { app: string; host: string } | null {
  if (!sealed.startsWith(SEALED_PREFIX)) return null;
  return stringFields(
    openValue(key, SIGN_OUT_PURPOSE, sealed.slice(SEALED_PREFIX.length), now),
    SIGN_OUT_FIELDS,
  );
}

/**
 * The main host's half of a sign-out on an own address. Cognito drops every
 * parameter but the registered `logout_uri` on the way back, so the sealed
 * return waits in the main host's `sk_sign_out` cookie, as an app id does on
 * the shared address.
 */
async function signOutReturningToOwnAddress(
  sealed: string,
  deps: SignInRouteDeps,
): Promise<SignInResponse> {
  const key = await sealKeyOf(deps);
  const back = key ? openSignOutReturn(key, sealed, nowMs(deps)) : null;
  if (!back) return page(400, "This sign-out link names no app.");
  const cfg = await settings(deps);
  if (!cfg) return redirect(`https://${back.host}${appMountPath(back.app)}/`);
  return redirect(await logoutUrl(cfg, deps), [
    setCookie(SIGN_OUT_COOKIE, sealed, { path: AUTH_COOKIE_PATH, maxAge: PENDING_MAX_AGE_S }),
  ]);
}

async function signedOut(req: SignInRequest, deps: SignInRouteDeps): Promise<SignInResponse> {
  const remembered = parseCookieHeader(req.cookieHeader)[SIGN_OUT_COOKIE] ?? "";
  const clear = setCookie(SIGN_OUT_COOKIE, "", { path: AUTH_COOKIE_PATH, maxAge: 0 });
  if (remembered.startsWith(SEALED_PREFIX)) {
    const key = await sealKeyOf(deps);
    const back = key ? openSignOutReturn(key, remembered, nowMs(deps)) : null;
    if (!back) return page(200, "You are signed out.", undefined, [clear]);
    return redirect(`https://${back.host}${appMountPath(back.app)}/`, [clear]);
  }
  if (!APP_ID_PATTERN.test(remembered) || NO_SESSION_APPS.has(remembered)) {
    return page(200, "You are signed out.", undefined, [clear]);
  }
  return redirect(`${cookiePath(remembered)}/`, [clear]);
}

/** The query parameter that counts the answers before this one. */
const CLEARED = "cleared";
/** Shows that this browser received the first `answers` answers of the deletion. */
const clearedCookie = (answers: number) => `${OWN_HOST_COOKIE_PREFIX}sk_cleared_${answers}`;
/**
 * Whether the browser sent that cookie, also beside a copy with another value.
 * An app's page on this host can set a lasting copy with `Partitioned`, and
 * `parseCookieHeader` would then read neither.
 */
const hasCleared = (cookieHeader: string | undefined, answers: number) =>
  (cookieHeader ?? "").split(/;[ \t]*/).includes(`${clearedCookie(answers)}=1`);
const CLEARED_MAX_AGE_S = 60;

/**
 * Answer the start of a sign-in or a sign-out, and delete the cookies that
 * pages beside `auth.<domain>` set for the sign-in page. When one answer cannot
 * carry every deletion, the route first redirects to itself with the others.
 * The last answer is `answer`'s own, a refusal too, so the next try starts
 * clean.
 *
 * Each redirect leaves a cookie that the next request must show. A link with a
 * made-up count therefore skips no deletion, and a browser that keeps no cookie
 * gets a page and no loop.
 */
async function withPageCookieDeletions(
  req: SignInRequest,
  deps: SignInRouteDeps,
  answer: (req: SignInRequest, deps: SignInRouteDeps) => Promise<SignInResponse>,
): Promise<SignInResponse> {
  const signInPage = await deps.signInHost?.();
  if (!signInPage) return answer(req, deps);
  const own = await deps.ownAddress();
  const host = own && own !== "unknown" ? own.host : new URL(await deps.publicBaseUrl()).hostname;
  const answers = pageCookieDeletions(signInPage, host);
  const { [CLEARED]: count, ...query } = req.query;
  const link = (more: Record<string, string>) =>
    `${req.rawPath}?${new URLSearchParams({ ...(query as Record<string, string>), ...more })}`;

  const sent = answers.length > 1 && count !== undefined ? Number(count) : 0;
  if (sent !== 0) {
    if (!answers[sent] || !hasCleared(req.cookieHeader, sent)) {
      return page(
        400,
        "This browser did not keep a cookie of the cloud.",
        link({}),
        [],
        "Try again",
      );
    }
  }
  if (sent < answers.length - 1) {
    const next = sent + 1;
    return redirect(link({ [CLEARED]: String(next) }), [
      setCookie(clearedCookie(next), "1", { path: "/", maxAge: CLEARED_MAX_AGE_S }),
      ...answers[sent]!,
    ]);
  }
  const last = await answer(req, deps);
  return { ...last, cookies: [...(last.cookies ?? []), ...(answers[sent] ?? [])] };
}

/** Answer one of the sign-in routes. Call only when {@link isSignInRoute} holds. */
export async function handleSignInRoute(
  req: SignInRequest,
  deps: SignInRouteDeps,
): Promise<SignInResponse> {
  try {
    switch (req.rawPath) {
      case AUTH_START_ROUTE:
        return await withPageCookieDeletions(req, deps, start);
      case AUTH_CALLBACK_ROUTE:
        return await callback(req, deps);
      case AUTH_COMPLETE_ROUTE:
        return await complete(req, deps);
      case AUTH_SIGN_OUT_ROUTE:
        // An app's own address opens no page of AWS here. It passes on to the
        // main host, whose answers carry the deletions.
        if (await deps.ownAddress()) return await signOut(req, deps);
        return await withPageCookieDeletions(req, deps, signOut);
      default:
        return await signedOut(req, deps);
    }
  } catch (err) {
    console.error("[sign-in] unexpected failure:", err);
    return page(503, "Sign-in is unavailable right now. Try again.");
  }
}
