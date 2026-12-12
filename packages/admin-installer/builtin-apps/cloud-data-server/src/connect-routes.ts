/**
 * The consent and connections pages, where a user grants an outside client
 * access to one app's data and ends that access.
 *
 * - `GET /connect?app=<appId>&client=<name>` signs the user in, as the
 *   connections list does, and shows the consent form: one of the apps the
 *   account may use, a name for the client, a mode (`read` by default) and an
 *   expiry (90 days by default).
 * - `POST /connect/approve` keeps the form, a PKCE verifier and a `state` in
 *   a short-lived cookie and sends the browser to the managed login page.
 * - `GET /connect/callback` exchanges the code. For a consent, it creates the
 *   delegation, seals the fresh refresh token into the row, and shows the
 *   token once. For the form and the connections list, it sets a short session
 *   cookie and returns there. For an OAuth request, it shows the OAuth consent
 *   page (`oauth-authorize.ts`).
 * - `GET /connect/authorize` and `POST /connect/authorize/approve` serve an
 *   OAuth client's authorization request; see `oauth-authorize.ts`.
 * - `GET /connections` lists the user's delegations, and
 *   `POST /connections/<id>/revoke` ends one. The same page lists the user's
 *   background jobs.
 * - `GET /connect/job` and `POST /connect/job/approve` turn on one app's
 *   scheduled job for the user, and `POST /connections/jobs/<id>/schedule`
 *   and `/revoke` change or end it; see `job-consent.ts`.
 * - `GET /connect/jwks.json` publishes the public key.
 *
 * Every consent runs its own sign-in, so each delegation keeps its own
 * Cognito refresh token, and revoking one at Cognito ends no other. Managed
 * login signs a user in without a password when a session exists.
 *
 * The pages answer only on the gateway's execute-api hostname. The broker
 * refuses any request that carries the CloudFront origin header before it
 * calls in here, so no app script shares the pages' origin. The pages still
 * set `frame-ancestors 'none'`, and every POST requires a same-origin
 * `Sec-Fetch-Site` (or a matching `Origin`) and a CSRF token.
 *
 * Every failure answers a page that says what went wrong, never a 500.
 */
import {
  CONNECT_APPROVE_ROUTE,
  CONNECT_AUTHORIZE_APPROVE_ROUTE,
  CONNECT_AUTHORIZE_ROUTE,
  CONNECT_CALLBACK_ROUTE,
  CONNECT_JWKS_ROUTE,
  CONNECT_ROUTE,
  CONNECT_TOKEN_ROUTE,
  CONNECTIONS_ROUTE,
  CONNECT_JOB_APPROVE_ROUTE,
  CONNECT_JOB_ROUTE,
  DELEGATION_MODES,
  connectionRevokePath,
  escapeMarkup,
  parseConnectionRevokePath,
  parseJobActionPath,
  type DelegationMode,
} from "@starkeep/protocol-primitives";
import {
  clearPending,
  cookie,
  csrfFor,
  csrfOk,
  DEFAULT_EXPIRY_DAYS,
  exchangeCode,
  EXPIRY_DAYS,
  html,
  message,
  newPendingIds,
  readCookies,
  readPendingJson,
  redirect,
  refuseSignIn,
  revokeAtCognito,
  sameOriginPost,
  startSignIn,
  type ConnectDeps,
  type ConnectRequest,
  type ConnectResponse,
  type PendingBase,
  type Tokens,
} from "./connect-pages.js";
import {
  delegationJwks,
  openRefreshToken,
  sealRefreshToken,
  signDelegationToken,
} from "./delegation-tokens.js";
import {
  insertDelegation,
  isLive,
  listDelegations,
  newDelegationId,
  endRefreshTokens,
  revokeDelegation,
  type DelegationRow,
} from "./delegation-store.js";
import {
  authorize,
  approveAuthorization,
  oauthCallback,
  readPendingOAuth,
  type PendingOAuth,
} from "./oauth-authorize.js";
import { handleTokenRequest } from "./oauth-token.js";
import {
  approveJob,
  jobAction,
  jobCallback,
  jobConsentPage,
  jobsSection,
  readPendingJob,
  type PendingJob,
} from "./job-consent.js";
import { AccountAppsUnavailable } from "./account-apps.js";
import { verifyUserToken } from "./verify-user-token.js";

const SESSION_COOKIE = "sk_connections";
/** The session of the consent form and the connections list: one ID token's life. */
const SESSION_MAX_AGE_S = 15 * 60;
/** One cookie for each page that reads the session, so no other path receives it. */
const sessionCookies = (idToken: string) =>
  [CONNECT_ROUTE, CONNECTIONS_ROUTE].map((path) =>
    cookie(SESSION_COOKIE, idToken, path, SESSION_MAX_AGE_S),
  );

export { DEFAULT_EXPIRY_DAYS, EXPIRY_DAYS };
export const DEFAULT_MODE: DelegationMode = "read";

const APP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_CLIENT_NAME = 64;

export type { ConnectDeps, ConnectRequest, ConnectResponse } from "./connect-pages.js";
export { sameOriginPost } from "./connect-pages.js";

export function isConnectRoute(method: string, rawPath: string): boolean {
  if (method === "GET") {
    return [
      CONNECT_ROUTE,
      CONNECT_AUTHORIZE_ROUTE,
      CONNECT_CALLBACK_ROUTE,
      CONNECT_JWKS_ROUTE,
      CONNECT_JOB_ROUTE,
      CONNECTIONS_ROUTE,
    ].includes(rawPath);
  }
  if (method === "POST") {
    return (
      rawPath === CONNECT_APPROVE_ROUTE ||
      rawPath === CONNECT_AUTHORIZE_APPROVE_ROUTE ||
      rawPath === CONNECT_TOKEN_ROUTE ||
      rawPath === CONNECT_JOB_APPROVE_ROUTE ||
      parseConnectionRevokePath(rawPath) !== null ||
      parseJobActionPath(rawPath) !== null
    );
  }
  return false;
}

// ---------------------------------------------------------------------------
// The pending sign-in
// ---------------------------------------------------------------------------

interface PendingConsent extends PendingBase {
  kind: "consent";
  app: string;
  mode: DelegationMode;
  days: number;
  client: string;
}

/** A sign-in for the connections list, or for the consent form that `connect` describes. */
interface PendingList extends PendingBase {
  kind: "list";
  connect?: ConnectQuery;
}

/** What a link to the consent form fills in. */
interface ConnectQuery {
  app?: string;
  client?: string;
}

function connectQuery(source: { app?: unknown; client?: unknown }): ConnectQuery {
  const { app, client } = source;
  return {
    ...(typeof app === "string" && APP_ID_PATTERN.test(app) ? { app } : {}),
    ...(typeof client === "string" && client !== ""
      ? { client: client.slice(0, MAX_CLIENT_NAME) }
      : {}),
  };
}

type Pending = PendingConsent | PendingList | PendingOAuth | PendingJob;

function readPending(req: ConnectRequest): Pending | null {
  const p = readPendingJson(req);
  if (!p) return null;
  const ids = { state: p.state as string, verifier: p.verifier as string };
  if (p.kind === "list") {
    const connect = p.connect;
    if (typeof connect !== "object" || connect === null) return { kind: "list", ...ids };
    return { kind: "list", ...ids, connect: connectQuery(connect) };
  }
  if (p.kind === "oauth") return readPendingOAuth(p, ids);
  if (p.kind === "job") return readPendingJob(p, ids);
  if (p.kind !== "consent") return null;
  const form = checkConsentForm({ app: p.app, mode: p.mode, days: p.days, client: p.client });
  return form.ok ? { kind: "consent", ...ids, ...form.value } : null;
}

// ---------------------------------------------------------------------------
// The consent form
// ---------------------------------------------------------------------------

interface ConsentForm {
  app: string;
  mode: DelegationMode;
  days: number;
  client: string;
}

export function checkConsentForm(
  raw: Record<string, unknown>,
): { ok: true; value: ConsentForm } | { ok: false; message: string } {
  const app = raw.app;
  if (typeof app !== "string" || !APP_ID_PATTERN.test(app)) {
    return { ok: false, message: "Pick an app." };
  }
  const mode = raw.mode;
  if (!DELEGATION_MODES.includes(mode as DelegationMode)) {
    return { ok: false, message: "Pick read or read and write." };
  }
  const days = Number(raw.days);
  if (!(EXPIRY_DAYS as readonly number[]).includes(days)) {
    return { ok: false, message: "Pick an expiry." };
  }
  const client = typeof raw.client === "string" ? raw.client.trim() : "";
  if (!client || client.length > MAX_CLIENT_NAME || /[\u0000-\u001f\u007f]/.test(client)) {
    return { ok: false, message: `Name the client in 1 to ${MAX_CLIENT_NAME} characters.` };
  }
  return { ok: true, value: { app, mode: mode as DelegationMode, days, client } };
}

/** Which of `appIds` the account may not use. One read answers every app. */
async function refusedApps(
  deps: ConnectDeps,
  userId: string,
  appIds: Iterable<string>,
): Promise<ReadonlySet<string>> {
  const refused = new Set<string>();
  for (const appId of new Set(appIds)) {
    if ((await deps.mayUseApp(userId, appId)) === "refused") refused.add(appId);
  }
  return refused;
}

async function consentPage(req: ConnectRequest, deps: ConnectDeps): Promise<ConnectResponse> {
  const { app: wanted, client = "" } = connectQuery(req.query);
  // The form offers only the apps this account may use, so it signs in first.
  const userId = await sessionUser(req, deps);
  if (!userId) {
    const pending: PendingList = {
      kind: "list",
      ...newPendingIds(),
      connect: connectQuery(req.query),
    };
    return startSignIn(deps, pending);
  }
  const installed = await deps.connectableApps();
  if (installed.length === 0) {
    return message(deps, 200, "No installed app serves outside clients yet.");
  }
  // A link that names a refused app says so. A form that offered the other
  // apps instead would hand the program an app that nobody asked for.
  if (wanted !== undefined && installed.some((a) => a.appId === wanted)) {
    const refusal = await deps.refuseApp(userId, wanted);
    if (refusal) return message(deps, refusal.status, refusal.message);
  }
  const refused = await refusedApps(
    deps,
    userId,
    installed.map((a) => a.appId),
  );
  const apps = installed.filter((a) => !refused.has(a.appId));
  if (apps.length === 0) {
    return message(deps, 403, "This account cannot use any app that serves outside clients.");
  }
  const { token, cookies } = csrfFor(req);
  const options = apps
    .map(
      (a) =>
        `<option value="${escapeMarkup(a.appId)}"${a.appId === wanted ? " selected" : ""}>` +
        `${escapeMarkup(a.name)}</option>`,
    )
    .join("");
  const expiry = EXPIRY_DAYS.map(
    (d) => `<option value="${d}"${d === DEFAULT_EXPIRY_DAYS ? " selected" : ""}>${d} days</option>`,
  ).join("");
  const body =
    `<p>Give an outside program, such as an AI assistant or a script, access to one app's ` +
    `data. The program gets a token that works until it expires or you revoke it on ` +
    `<a href="${CONNECTIONS_ROUTE}">your connections</a>.</p>` +
    `<form method="post" action="${CONNECT_APPROVE_ROUTE}">` +
    `<input type="hidden" name="csrf" value="${escapeMarkup(token)}">` +
    `<label for="client">Name of the program</label>` +
    `<input id="client" name="client" required maxlength="${MAX_CLIENT_NAME}" ` +
    `value="${escapeMarkup(client)}" placeholder="Claude Code on my laptop">` +
    `<label for="app">App</label><select id="app" name="app">${options}</select>` +
    `<fieldset><legend>Access</legend>` +
    `<label><input type="radio" name="mode" value="read" checked> Read, and add labels</label>` +
    `<label><input type="radio" name="mode" value="readwrite"> Read and write. The program ` +
    `may also move items to the Trash.</label></fieldset>` +
    `<label for="days">Expires after</label><select id="days" name="days">${expiry}</select>` +
    `<p><button type="submit">Sign in and create the token</button></p></form>`;
  return html(deps, 200, "Connect an outside program", body, cookies);
}

async function approve(req: ConnectRequest, deps: ConnectDeps): Promise<ConnectResponse> {
  if (!sameOriginPost(req.headers, deps.host)) {
    return message(deps, 403, "This request did not come from the consent page.");
  }
  const form = new URLSearchParams(req.body);
  if (!csrfOk(req, form)) {
    return message(deps, 403, "This form has expired. Open the consent page again.");
  }
  const checked = checkConsentForm(Object.fromEntries(form));
  if (!checked.ok) return message(deps, 400, checked.message);
  const apps = await deps.connectableApps();
  if (!apps.some((a) => a.appId === checked.value.app)) {
    return message(deps, 404, `No app called ${checked.value.app} serves outside clients here.`);
  }
  return startSignIn(deps, { kind: "consent", ...newPendingIds(), ...checked.value });
}

// ---------------------------------------------------------------------------
// The callback
// ---------------------------------------------------------------------------

async function callback(req: ConnectRequest, deps: ConnectDeps): Promise<ConnectResponse> {
  const pending = readPending(req);
  if (!pending) {
    return message(deps, 400, "This sign-in has expired or was started elsewhere. Start again.");
  }
  if (!req.query.state || req.query.state !== pending.state) {
    return message(deps, 400, "This sign-in does not match the one this browser started.", [
      clearPending(),
    ]);
  }
  if (req.query.error) {
    return message(
      deps,
      400,
      `Sign-in did not finish: ${req.query.error_description ?? req.query.error}`,
      [clearPending()],
    );
  }
  const code = req.query.code;
  if (!code) return message(deps, 400, "Sign-in returned no code.", [clearPending()]);

  let tokens: Tokens | null;
  try {
    tokens = await exchangeCode(deps, code, pending.verifier);
  } catch (err) {
    console.error("[connect] the token exchange failed:", err);
    return message(deps, 502, "The sign-in service did not answer. Try again.");
  }
  if (!tokens) {
    return message(deps, 400, "Sign-in could not be completed. Start again.", [clearPending()]);
  }
  if (!deps.groupsMayUseData(tokens.groups)) {
    await revokeAtCognito(deps, tokens.refreshToken);
    return message(deps, 403, "This account has no data library on this cloud.", [clearPending()]);
  }

  if (pending.kind === "list") {
    // Both pages need only the ID token, so the refresh token ends at once.
    await revokeAtCognito(deps, tokens.refreshToken);
    const query = new URLSearchParams({ ...pending.connect }).toString();
    const form = query ? `${CONNECT_ROUTE}?${query}` : CONNECT_ROUTE;
    return redirect(pending.connect ? form : CONNECTIONS_ROUTE, [
      clearPending(),
      ...sessionCookies(tokens.idToken),
    ]);
  }

  if (pending.kind === "oauth") return await oauthCallback(req, deps, pending, tokens);
  if (pending.kind === "job") return await jobCallback(deps, pending, tokens);

  // Checked again here, not only on the form: the app may have been
  // uninstalled during the sign-in, and uninstall's delete of its
  // delegations must not be undone by a row created after it.
  const apps = await deps.connectableApps();
  if (!apps.some((a) => a.appId === pending.app)) {
    await revokeAtCognito(deps, tokens.refreshToken);
    return message(deps, 404, `No app called ${pending.app} serves outside clients here.`, [
      clearPending(),
    ]);
  }

  const refused = await refuseSignIn(deps, tokens, pending.app);
  if (refused) return refused;

  const key = await deps.signingKey();
  if (!key) return message(deps, 503, "Outside access is not set up on this cloud yet.");
  const now = (deps.now ?? Date.now)();
  const id = newDelegationId();
  const row: DelegationRow = {
    id,
    user_id: tokens.userId,
    app_id: pending.app,
    channel: "app",
    mode: pending.mode,
    client_name: pending.client,
    cognito_refresh_ciphertext: sealRefreshToken(key.refreshKey, id, tokens.refreshToken),
    created_at_ms: now,
    expires_at_ms: now + pending.days * 24 * 60 * 60 * 1000,
    revoked_at_ms: null,
    last_used_at_ms: null,
    last_write_at_ms: null,
    client_id: null,
    redirect_host: null,
  };
  await insertDelegation(await deps.db(), row);
  const token = signDelegationToken(key, {
    userId: row.user_id,
    appId: row.app_id,
    delegationId: id,
    mode: row.mode,
    channel: row.channel,
    expiresAtMs: row.expires_at_ms,
    nowMs: now,
  });
  const body =
    `<p>${escapeMarkup(pending.client)} may now ${pending.mode === "read" ? "read" : "read and write"} ` +
    `your ${escapeMarkup(pending.app)} data until ${escapeMarkup(new Date(row.expires_at_ms).toDateString())}.</p>` +
    `<p class="warn">Copy the token now. This page shows it once, and anyone holding it ` +
    `reaches the same data.</p>` +
    `<textarea readonly>${escapeMarkup(token)}</textarea>` +
    `<p>Give the program this header on every request to the app's endpoint:</p>` +
    `<p><code>Authorization: Bearer &lt;token&gt;</code></p>` +
    `<p><a href="${CONNECTIONS_ROUTE}">Your connections</a></p>`;
  return html(deps, 200, "Token created", body, [clearPending()]);
}

// ---------------------------------------------------------------------------
// The connections list
// ---------------------------------------------------------------------------

async function sessionUser(req: ConnectRequest, deps: ConnectDeps): Promise<string | null> {
  const idToken = readCookies(req.cookieHeader)[SESSION_COOKIE];
  if (!idToken) return null;
  const claims = await verifyUserToken(idToken, deps.pool!);
  if (!claims || !deps.groupsMayUseData(claims.groups)) return null;
  return claims.sub;
}

/**
 * The program's name. An OAuth client chose its own name, so the row also
 * shows the host its metadata document lives on and the host its access went
 * to, which the client cannot choose freely.
 */
function describeClient(row: DelegationRow): string {
  const name = escapeMarkup(row.client_name);
  if (!row.client_id) return name;
  let clientHost: string;
  try {
    clientHost = new URL(row.client_id).host;
  } catch {
    clientHost = row.client_id;
  }
  return (
    `${name}<br><small>Identified by <code>${escapeMarkup(clientHost)}</code>` +
    (row.redirect_host ? `, sent to <code>${escapeMarkup(row.redirect_host)}</code>` : "") +
    `</small>`
  );
}

function describeRow(row: DelegationRow, now: number, refused: ReadonlySet<string>): string {
  const status =
    row.revoked_at_ms !== null
      ? "Revoked"
      : row.expires_at_ms <= now
        ? "Expired"
        : refused.has(row.app_id)
          ? "No access"
          : "Active";
  const used =
    row.last_used_at_ms === null ? "Never" : new Date(row.last_used_at_ms).toDateString();
  return (
    `<td>${describeClient(row)}</td><td>${escapeMarkup(row.app_id)}</td>` +
    `<td>${row.mode === "read" ? "Read" : "Read and write"}</td>` +
    `<td>${escapeMarkup(new Date(row.expires_at_ms).toDateString())}</td>` +
    `<td>${escapeMarkup(used)}</td><td>${status}</td>`
  );
}

async function connectionsPage(req: ConnectRequest, deps: ConnectDeps): Promise<ConnectResponse> {
  const userId = await sessionUser(req, deps);
  if (!userId) return startSignIn(deps, { kind: "list", ...newPendingIds() });
  const rows = await listDelegations(await deps.db(), userId);
  const now = (deps.now ?? Date.now)();
  // A token of a refused app stays, because it works again when the cloud
  // operator gives the app back, and the user may still want to end it.
  const refused = await refusedApps(
    deps,
    userId,
    rows.filter((r) => isLive(r, now)).map((r) => r.app_id),
  );
  const { token, cookies } = csrfFor(req);
  const list =
    rows.length === 0
      ? "<p>No outside program has access to your data.</p>"
      : `<table><tr><th>Program</th><th>App</th><th>Access</th><th>Expires</th>` +
        `<th>Last used</th><th>Status</th><th></th></tr>` +
        rows
          .map(
            (row) =>
              `<tr>${describeRow(row, now, refused)}<td>` +
              (isLive(row, now)
                ? `<form method="post" action="${escapeMarkup(connectionRevokePath(row.id))}">` +
                  `<input type="hidden" name="csrf" value="${escapeMarkup(token)}">` +
                  `<button type="submit">Revoke</button></form>`
                : "") +
              `</td></tr>`,
          )
          .join("") +
        `</table>`;
  const body =
    `${list}<p><a href="${CONNECT_ROUTE}">Connect another program</a></p>` +
    (await jobsSection(deps, userId, token));
  return html(deps, 200, "Your connections", body, cookies);
}

async function revoke(
  req: ConnectRequest,
  deps: ConnectDeps,
  id: string,
): Promise<ConnectResponse> {
  if (!sameOriginPost(req.headers, deps.host)) {
    return message(deps, 403, "This request did not come from the connections page.");
  }
  if (!csrfOk(req, new URLSearchParams(req.body))) {
    return message(deps, 403, "This form has expired. Open your connections again.");
  }
  const userId = await sessionUser(req, deps);
  if (!userId) return redirect(CONNECTIONS_ROUTE);
  const now = (deps.now ?? Date.now)();
  const db = await deps.db();
  const row = await revokeDelegation(db, userId, id, now);
  if (row) {
    // An OAuth client's refresh tokens end with the delegation.
    await endRefreshTokens(db, row.id, now);
    deps.forgetDelegation(row.id);
    const key = await deps.signingKey();
    const refresh = key
      ? openRefreshToken(key.refreshKey, row.id, row.cognito_refresh_ciphertext)
      : null;
    if (refresh) await revokeAtCognito(deps, refresh);
  }
  return redirect(CONNECTIONS_ROUTE);
}

async function jobActionRoute(
  req: ConnectRequest,
  deps: ConnectDeps,
  action: NonNullable<ReturnType<typeof parseJobActionPath>>,
): Promise<ConnectResponse> {
  if (!sameOriginPost(req.headers, deps.host)) {
    return message(deps, 403, "This request did not come from the connections page.");
  }
  if (!csrfOk(req, new URLSearchParams(req.body))) {
    return message(deps, 403, "This form has expired. Open your connections again.");
  }
  const userId = await sessionUser(req, deps);
  if (!userId) return redirect(CONNECTIONS_ROUTE);
  return await jobAction(req, deps, userId, action);
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** Answer one consent or connections route. Call only when {@link isConnectRoute} holds. */
export async function handleConnectRoute(
  req: ConnectRequest,
  deps: ConnectDeps,
): Promise<ConnectResponse> {
  try {
    if (req.method === "GET" && req.rawPath === CONNECT_JWKS_ROUTE) {
      const key = await deps.signingKey();
      if (!key)
        return { statusCode: 503, headers: { "Content-Type": "application/json" }, body: "{}" };
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" },
        body: JSON.stringify(delegationJwks(key)),
      };
    }
    // A client, not a browser: JSON answers, never a page.
    if (req.method === "POST" && req.rawPath === CONNECT_TOKEN_ROUTE) {
      return await handleTokenRequest(req, deps);
    }
    if (!deps.pool || !deps.cognitoDomain) {
      return message(deps, 503, "Outside access is not set up on this cloud yet.");
    }
    if (req.method === "GET" && req.rawPath === CONNECT_ROUTE) return await consentPage(req, deps);
    if (req.method === "POST" && req.rawPath === CONNECT_APPROVE_ROUTE)
      return await approve(req, deps);
    if (req.method === "GET" && req.rawPath === CONNECT_AUTHORIZE_ROUTE)
      return await authorize(req, deps);
    if (req.method === "POST" && req.rawPath === CONNECT_AUTHORIZE_APPROVE_ROUTE)
      return await approveAuthorization(req, deps);
    if (req.method === "GET" && req.rawPath === CONNECT_CALLBACK_ROUTE)
      return await callback(req, deps);
    if (req.method === "GET" && req.rawPath === CONNECTIONS_ROUTE) {
      return await connectionsPage(req, deps);
    }
    if (req.method === "GET" && req.rawPath === CONNECT_JOB_ROUTE) {
      return await jobConsentPage(req, deps);
    }
    if (req.method === "POST" && req.rawPath === CONNECT_JOB_APPROVE_ROUTE) {
      return await approveJob(req, deps);
    }
    const revokeId = req.method === "POST" ? parseConnectionRevokePath(req.rawPath) : null;
    if (revokeId) return await revoke(req, deps, revokeId);
    const jobPath = req.method === "POST" ? parseJobActionPath(req.rawPath) : null;
    if (jobPath) return await jobActionRoute(req, deps, jobPath);
    return message(deps, 404, "Not found.");
  } catch (err) {
    if (err instanceof AccountAppsUnavailable) return message(deps, 503, err.message);
    console.error("[connect] unexpected failure:", err);
    return message(deps, 503, "This page is unavailable right now. Try again.");
  }
}
