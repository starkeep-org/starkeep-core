/**
 * The consent and connections pages, where a user grants an outside client
 * access to one app's data and ends that access.
 *
 * - `GET /connect?app=<appId>&client=<name>` keeps the link's parameters, a
 *   PKCE verifier and a `state` in a short-lived cookie and sends the browser
 *   to the managed login page.
 * - `GET /connect/callback` exchanges the code. For a token, a job and an
 *   OAuth request it stores the sign-in in a `delegation.authorizations` row
 *   and shows a form that names the account. For the connections list, it
 *   sets a short session cookie and returns to the list. It grants nothing,
 *   because the cookie alone does not prove what the person wants.
 * - `POST /connect/approve` answers the token's form: a name for the client,
 *   the app, a mode (`read` by default) and an expiry (90 days by default). It
 *   refuses an account that may not use the app, creates the delegation with
 *   the row's sealed refresh token, and shows the token once.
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
 * The pages answer only on the gateway's execute-api hostname and on
 * `connect.<domain>` (`connect-address.ts`). The broker refuses any request
 * that carries the CloudFront origin header before it calls in here, so no app
 * script shares the pages' origin. The pages still set
 * `frame-ancestors 'none'`, and every POST requires a same-origin
 * `Sec-Fetch-Site` (or a matching `Origin`) and a CSRF token.
 *
 * Every failure answers a page that says what went wrong, never a 500.
 */
import { parseCookieHeader } from "@starkeep/app-client/session-cookies";
import {
  CONNECT_APPROVE_ROUTE,
  CONNECT_ROUTE,
  CONNECTIONS_ROUTE,
  DELEGATION_MODES,
  connectionRevokePath,
  escapeMarkup,
  findConsentRoute,
  type ConsentRouteName,
  type DelegationMode,
} from "@starkeep/protocol-primitives";
import {
  CLEARED,
  continueSignIn,
  accountOf,
  admitHeld,
  clearPending,
  cookie,
  csrfFor,
  csrfOk,
  DEFAULT_EXPIRY_DAYS,
  dropSignIn,
  exchangeCode,
  EXPIRY_DAYS,
  heldForm,
  heldSignIn,
  holdSignIn,
  html,
  message,
  newPendingIds,
  pageCookieName,
  readPendingJson,
  redirect,
  revokeAtCognito,
  sameOriginPost,
  signedInAs,
  startConsent,
  startSignIn,
  type ConnectDeps,
  type ConnectRequest,
  type ConnectResponse,
  type PendingBase,
  type Tokens,
} from "./connect-pages.js";
import { delegationJwks, openRefreshToken, signDelegationToken } from "./delegation-tokens.js";
import {
  deleteAuthorization,
  insertDelegation,
  isLive,
  listDelegations,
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
  startJob,
  jobsSection,
  readPendingJob,
  type PendingJob,
} from "./job-consent.js";
import { ACCOUNT_APPS_WAIT_MS } from "./account-apps.js";
import { holdsCommonData, type OwnCaller } from "./request-scope.js";
import { verifyUserToken } from "./verify-user-token.js";

const SESSION_COOKIE = pageCookieName("sk_connections");
/** The connections list's own session: one ID token's life. */
const SESSION_MAX_AGE_S = 15 * 60;

export { DEFAULT_EXPIRY_DAYS, EXPIRY_DAYS };
export const DEFAULT_MODE: DelegationMode = "read";

const APP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_CLIENT_NAME = 64;

export type { ConnectDeps, ConnectRequest, ConnectResponse } from "./connect-pages.js";
export { sameOriginPost } from "./connect-pages.js";

export function isConnectRoute(method: string, rawPath: string): boolean {
  return findConsentRoute(method, rawPath) !== null;
}

// ---------------------------------------------------------------------------
// The pending sign-in
// ---------------------------------------------------------------------------

/** The link's parameters, which only fill in the form. */
interface PendingConsent extends PendingBase {
  kind: "consent";
  app: string;
  client: string;
}

interface PendingList extends PendingBase {
  kind: "list";
}

type Pending = PendingConsent | PendingList | PendingOAuth | PendingJob;

function readPending(req: ConnectRequest): Pending | null {
  const p = readPendingJson(req);
  if (!p) return null;
  const ids = { state: p.state as string, verifier: p.verifier as string };
  if (p.kind === "list") return { kind: "list", ...ids };
  if (p.kind === "oauth") return readPendingOAuth(p, ids);
  if (p.kind === "job") return readPendingJob(p, ids);
  if (p.kind !== "consent") return null;
  return { kind: "consent", ...ids, app: String(p.app ?? ""), client: String(p.client ?? "") };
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

/** `GET /connect`. */
async function startToken(req: ConnectRequest, deps: ConnectDeps): Promise<ConnectResponse> {
  const apps = await deps.connectableApps();
  if (apps.length === 0) {
    return message(deps, 200, "No installed app serves outside clients yet.");
  }
  return await startConsent<PendingConsent>(deps, {
    kind: "consent",
    app: apps.find((a) => a.appId === req.query.app)?.appId ?? "",
    client: (req.query.client ?? "").slice(0, MAX_CLIENT_NAME),
  });
}

/** The callback's token kind: the form, for the account that signed in. */
async function tokenCallback(
  req: ConnectRequest,
  deps: ConnectDeps,
  pending: PendingConsent,
  tokens: Tokens,
): Promise<ConnectResponse> {
  // The person picks the app on the form, so the form's answer names it.
  const held = await holdSignIn(deps, tokens, { app_id: "", resource: CONNECT_APPROVE_ROUTE });
  if (!held.ok) return held.page;
  const apps = await deps.connectableApps();
  const { token, cookies } = csrfFor(req);
  const options = apps
    .map(
      (a) =>
        `<option value="${escapeMarkup(a.appId)}"${a.appId === pending.app ? " selected" : ""}>` +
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
    `<dl>${signedInAs(accountOf(held.row))}</dl>` +
    heldForm(held.row, token) +
    `<label for="client">Name of the program</label>` +
    `<input id="client" name="client" required maxlength="${MAX_CLIENT_NAME}" ` +
    `value="${escapeMarkup(pending.client)}" placeholder="Claude Code on my laptop">` +
    `<label for="app">App</label><select id="app" name="app">${options}</select>` +
    `<fieldset><legend>Access</legend>` +
    `<label><input type="radio" name="mode" value="read" checked> Read, and add labels</label>` +
    `<label><input type="radio" name="mode" value="readwrite"> Read and write. The program ` +
    `may also move items to the Trash.</label></fieldset>` +
    `<label for="days">Expires after</label><select id="days" name="days">${expiry}</select>` +
    `<p><button type="submit">Create the token</button></p></form>`;
  return html(deps, 200, "Connect an outside program", body, [...held.cookies, ...cookies]);
}

/** `POST /connect/approve`: write the delegation and show its token. */
async function approve(req: ConnectRequest, deps: ConnectDeps): Promise<ConnectResponse> {
  const posted = await heldSignIn(req, deps);
  if (!posted.ok) return posted.page;
  const { form, row, db, clear, answered } = posted.held;
  const checked = checkConsentForm(Object.fromEntries(form));
  if (!checked.ok) return message(deps, 400, checked.message);
  const { app, mode, days, client } = checked.value;
  // Read again here, because uninstall's delete of the app's delegations must
  // not be undone by a row created after it.
  if (!(await deps.connectableApps()).some((a) => a.appId === app)) {
    await dropSignIn(deps, row.id);
    return message(deps, 404, `No app called ${app} serves outside clients here.`, [clear]);
  }
  const admission = await admitHeld(deps, posted.held, app);
  if (!admission.ok) return admission.page;
  const key = await deps.signingKey();
  if (!key) return message(deps, 503, "Outside access is not set up on this cloud yet.");
  // Only one post of the form takes the row, so one sign-in gives one token.
  if (!(await deleteAuthorization(db, row.id))) return answered;
  const now = (deps.now ?? Date.now)();
  const grant: DelegationRow = {
    // The refresh token is sealed under this id.
    id: row.id,
    user_id: row.user_id,
    app_id: app,
    channel: "app",
    mode,
    client_name: client,
    cognito_refresh_ciphertext: row.cognito_refresh_ciphertext,
    created_at_ms: now,
    expires_at_ms: now + days * 24 * 60 * 60 * 1000,
    revoked_at_ms: null,
    last_used_at_ms: null,
    last_write_at_ms: null,
    client_id: null,
    redirect_host: null,
  };
  await insertDelegation(db, grant);
  const token = signDelegationToken(key, admission.scope, {
    delegationId: grant.id,
    mode,
    channel: grant.channel,
    expiresAtMs: grant.expires_at_ms,
    nowMs: now,
  });
  const body =
    `<p>${escapeMarkup(client)} may now ${mode === "read" ? "read" : "read and write"} ` +
    `your ${escapeMarkup(app)} data until ${escapeMarkup(new Date(grant.expires_at_ms).toDateString())}.</p>` +
    `<p class="warn">Copy the token now. This page shows it once, and anyone holding it ` +
    `reaches the same data.</p>` +
    `<textarea readonly>${escapeMarkup(token)}</textarea>` +
    `<p>Give the program this header on every request to the app's endpoint:</p>` +
    `<p><code>Authorization: Bearer &lt;token&gt;</code></p>` +
    `<p><a href="${CONNECTIONS_ROUTE}">Your connections</a></p>`;
  return html(deps, 200, "Token created", body, [clear]);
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
    // On the way to the sign-in page, a newer consent page has replaced this
    // one, and its sign-in goes on.
    const over = req.query[CLEARED] ? [] : [clearPending()];
    return message(deps, 400, "This sign-in does not match the one this browser started.", over);
  }
  if (req.query[CLEARED]) {
    return (
      continueSignIn(req, deps) ??
      message(deps, 400, "This sign-in link is out of order. Start again.", [clearPending()])
    );
  }
  if (req.query.error) {
    // The address of the return may come from anybody, so its words stay off the page.
    console.warn("[connect] the managed login answered:", {
      error: req.query.error,
      description: req.query.error_description,
    });
    return message(deps, 400, "Sign-in did not finish. Start again.", [clearPending()]);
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

  if (pending.kind === "list") {
    // The list names no app and opens for every account, so everybody can end an
    // access. It needs only the ID token, so the refresh token ends at once.
    await revokeAtCognito(deps, tokens.refreshToken);
    return redirect(CONNECTIONS_ROUTE, [
      clearPending(),
      cookie(SESSION_COOKIE, tokens.idToken, SESSION_MAX_AGE_S),
    ]);
  }

  if (pending.kind === "oauth") return await oauthCallback(req, deps, pending, tokens);
  if (pending.kind === "job") return await jobCallback(req, deps, pending, tokens);
  return await tokenCallback(req, deps, pending, tokens);
}

// ---------------------------------------------------------------------------
// The connections list
// ---------------------------------------------------------------------------

/**
 * The person of the list's session, or null without a live session. The page
 * asks for no app and no common data, so it opens for every account.
 */
async function sessionPerson(
  req: ConnectRequest,
  deps: ConnectDeps,
): Promise<(Omit<OwnCaller, "app"> & { account: string }) | null> {
  const idToken = parseCookieHeader(req.cookieHeader)[SESSION_COOKIE];
  if (!idToken) return null;
  const claims = await verifyUserToken(idToken, deps.pool!);
  if (!claims) return null;
  return {
    personId: claims.sub,
    account: claims.email ?? claims.sub,
    commonData: holdsCommonData(claims.groups),
    asks: "app",
  };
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

/**
 * Which of `appIds` the account may not use. One read answers every app. A
 * check that fails, or takes too long, names none: the page must still list
 * each token with its Revoke, and the data server refuses the token anyway.
 */
async function refusedApps(
  deps: ConnectDeps,
  person: Omit<OwnCaller, "app">,
  appIds: Iterable<string>,
): Promise<ReadonlySet<string>> {
  const refused = new Set<string>();
  for (const app of new Set(appIds)) {
    const decision = await deps.decide({ ...person, app }, { waitMs: ACCOUNT_APPS_WAIT_MS });
    if (decision.ok) continue;
    if (decision.reason === "unavailable") break;
    refused.add(app);
  }
  return refused;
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
  const person = await sessionPerson(req, deps);
  if (!person) return startSignIn(deps, { kind: "list", ...newPendingIds() });
  const rows = await listDelegations(await deps.db(), person.personId);
  const now = (deps.now ?? Date.now)();
  // A token of a refused app stays, because it works again when the cloud
  // operator gives the app back, and the user may still want to end it.
  const refused = await refusedApps(
    deps,
    person,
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
    `<dl>${signedInAs(person.account)}</dl>` +
    `${list}<p><a href="${CONNECT_ROUTE}">Connect another program</a></p>` +
    (await jobsSection(deps, person.personId, token));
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
  const person = await sessionPerson(req, deps);
  if (!person) return redirect(CONNECTIONS_ROUTE);
  const now = (deps.now ?? Date.now)();
  const db = await deps.db();
  const row = await revokeDelegation(db, person.personId, id, now);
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
  action: Parameters<typeof jobAction>[3],
): Promise<ConnectResponse> {
  if (!sameOriginPost(req.headers, deps.host)) {
    return message(deps, 403, "This request did not come from the connections page.");
  }
  if (!csrfOk(req, new URLSearchParams(req.body))) {
    return message(deps, 403, "This form has expired. Open your connections again.");
  }
  const person = await sessionPerson(req, deps);
  if (!person) return redirect(CONNECTIONS_ROUTE);
  return await jobAction(req, deps, person.personId, action);
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

async function publicKeys(_req: ConnectRequest, deps: ConnectDeps): Promise<ConnectResponse> {
  const key = await deps.signingKey();
  if (!key) return { statusCode: 503, headers: { "Content-Type": "application/json" }, body: "{}" };
  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" },
    body: JSON.stringify(delegationJwks(key)),
  };
}

/** What answers each route. `id` is the one the path names, or empty. */
const HANDLERS: Record<
  ConsentRouteName,
  (req: ConnectRequest, deps: ConnectDeps, id: string) => Promise<ConnectResponse>
> = {
  connect: startToken,
  "connect-approve": approve,
  "connect-callback": callback,
  "connect-jwks": publicKeys,
  "connect-job": startJob,
  "connect-job-approve": approveJob,
  "connect-authorize": authorize,
  "connect-authorize-approve": approveAuthorization,
  "connect-token": handleTokenRequest,
  connections: connectionsPage,
  "connections-revoke": revoke,
  "connections-job-schedule": (req, deps, enrollmentId) =>
    jobActionRoute(req, deps, { enrollmentId, action: "schedule" }),
  "connections-job-revoke": (req, deps, enrollmentId) =>
    jobActionRoute(req, deps, { enrollmentId, action: "revoke" }),
};

/** Answer one consent or connections route. Call only when {@link isConnectRoute} holds. */
export async function handleConnectRoute(
  req: ConnectRequest,
  deps: ConnectDeps,
): Promise<ConnectResponse> {
  try {
    const found = findConsentRoute(req.method, req.rawPath);
    if (!found) return message(deps, 404, "Not found.");
    if (found.route.browserPage && (!deps.pool || !deps.cognitoDomain)) {
      return message(deps, 503, "Outside access is not set up on this cloud yet.");
    }
    return await HANDLERS[found.route.name](req, deps, found.id ?? "");
  } catch (err) {
    console.error("[connect] unexpected failure:", err);
    return message(deps, 503, "This page is unavailable right now. Try again.");
  }
}
