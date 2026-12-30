/**
 * An OAuth client's authorization request: the authorization endpoint, the
 * consent page and the approval.
 *
 * 1. `GET /connect/authorize` checks the client and its redirect URI first.
 *    A failure there renders an error page and never redirects, because the
 *    redirect URI is not yet known to belong to the client. Every later
 *    failure redirects to the client with `error`, `state` and `iss`. A valid
 *    request rides the pending cookie through managed login.
 * 2. The callback (`connect-routes.ts`) checks the request again, stores it
 *    with the sealed Cognito refresh token in a `delegation.authorizations`
 *    row, and shows the consent page. Signing in first lets the page name the
 *    signed-in account.
 * 3. `POST /connect/authorize/approve` stores the hash of a one-minute code
 *    and redirects to the client with it. A denial deletes the row, revokes
 *    the refresh token, and redirects with `error=access_denied`.
 *
 * The client exchanges the code at the token endpoint (`oauth-token.ts`).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  CONNECTIONS_ROUTE,
  DELEGATION_MODES,
  escapeMarkup,
  OAUTH_SCOPES,
  type DelegationMode,
} from "@starkeep/protocol-primitives";
import { FORWARDED_ISSUER } from "./connect-address.js";
import {
  accountOf,
  admitHeld,
  clearPending,
  csrfFor,
  DEFAULT_EXPIRY_DAYS,
  dropSignIn,
  EXPIRY_DAYS,
  heldForm,
  heldSignIn,
  holdSignIn,
  html,
  message,
  redirect,
  revokeAtCognito,
  signedInAs,
  startConsent,
  type ConnectDeps,
  type ConnectRequest,
  type ConnectResponse,
  type PendingBase,
  type Tokens,
} from "./connect-pages.js";
import {
  approveAuthorizationRow,
  type AuthorizationRow,
  type ConnectableApp,
} from "./delegation-store.js";
import {
  isLoopbackRedirect,
  loadClient,
  redirectOrigin,
  redirectUriMatches,
  type OAuthClient,
} from "./oauth-clients.js";
import { declaresPath, parseResource } from "./oauth-metadata.js";

/** How long an authorization code lives. */
export const CODE_TTL_MS = 60_000;
const MAX_PARAM = 1024;

/** The request parameters the authorization endpoint reads. */
const PARAMS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "code_challenge",
  "code_challenge_method",
  "resource",
  "scope",
  "state",
  FORWARDED_ISSUER.name,
] as const;

type AuthorizeParams = Partial<Record<(typeof PARAMS)[number], string>>;

/** The pending cookie's OAuth kind: the client's raw request, checked again at the callback. */
export interface PendingOAuth extends PendingBase {
  kind: "oauth";
  params: AuthorizeParams;
}

/** A request that passed every check. */
interface ValidRequest {
  client: OAuthClient;
  redirectUri: string;
  state: string | undefined;
  codeChallenge: string;
  requestedScope: string;
  requestedMode: DelegationMode;
  app: ConnectableApp;
  resource: string;
}

type Checked =
  | { kind: "ok"; request: ValidRequest }
  /** Shown to the user: the client or its redirect URI did not check out. */
  | { kind: "page"; status: number; text: string }
  /** Sent back to the client. */
  | { kind: "redirect"; location: string };

function pickParams(source: Record<string, unknown>): AuthorizeParams {
  const out: AuthorizeParams = {};
  for (const name of PARAMS) {
    const value = source[name];
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

export function readPendingOAuth(
  p: Record<string, unknown>,
  ids: { state: string; verifier: string },
): PendingOAuth | null {
  if (typeof p.params !== "object" || p.params === null) return null;
  return { kind: "oauth", ...ids, params: pickParams(p.params as Record<string, unknown>) };
}

/**
 * The issuer whose metadata the client read: the host that it opened. `mark`
 * is the value of {@link FORWARDED_ISSUER}, which says that the client opened
 * the gateway's link. Any other value counts as none.
 */
function issuerOf(deps: ConnectDeps, mark: string | null | undefined): string {
  return `https://${mark === FORWARDED_ISSUER.value ? deps.gatewayHost : deps.host}`;
}

/** The client's redirect URI with an OAuth response's parameters added. */
export function clientRedirect(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(name, value);
  }
  return url.toString();
}

function errorRedirect(
  issuer: string,
  redirectUri: string,
  state: string | undefined,
  error: string,
  description: string,
): Checked {
  return {
    kind: "redirect",
    location: clientRedirect(redirectUri, {
      error,
      error_description: description,
      state,
      iss: issuer,
    }),
  };
}

async function checkRequest(params: AuthorizeParams, deps: ConnectDeps): Promise<Checked> {
  // The client and its redirect URI first: until both check out, a redirect
  // could carry the user anywhere.
  const loaded = await loadClient(params.client_id, deps.clients);
  if (!loaded.ok) return { kind: "page", status: 400, text: loaded.message };
  const client = loaded.client;
  const redirectUri = params.redirect_uri;
  if (!redirectUri || redirectUri.length > MAX_PARAM) {
    return { kind: "page", status: 400, text: "The request names no redirect_uri." };
  }
  if (!redirectUriMatches(client.redirectUris, redirectUri)) {
    return {
      kind: "page",
      status: 400,
      text: "The redirect_uri is not one the client's metadata document lists.",
    };
  }

  const state = params.state && params.state.length <= MAX_PARAM ? params.state : undefined;
  const fail = (error: string, description: string) =>
    errorRedirect(
      issuerOf(deps, params[FORWARDED_ISSUER.name]),
      redirectUri,
      state,
      error,
      description,
    );
  if (params.state && state === undefined) return fail("invalid_request", "state is too long");
  if (params.response_type !== "code") {
    return fail("unsupported_response_type", "Only response_type=code is supported");
  }
  if (params.code_challenge_method !== "S256") {
    return fail("invalid_request", "code_challenge_method must be S256");
  }
  const codeChallenge = params.code_challenge ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return fail("invalid_request", "code_challenge must be a base64url SHA-256 digest");
  }
  const scopes = (params.scope ?? "").split(" ").filter(Boolean);
  if (!scopes.every((s) => (OAUTH_SCOPES as readonly string[]).includes(s))) {
    return fail("invalid_scope", `Supported scopes: ${OAUTH_SCOPES.join(", ")}`);
  }
  const requestedMode: DelegationMode = scopes.includes("readwrite") ? "readwrite" : "read";

  const named = parseResource(params.resource, await deps.viewerHosts());
  if (!named) return fail("invalid_target", "resource must name an app's MCP endpoint here");
  const app = (await deps.connectableApps()).find((a) => a.appId === named.appId);
  if (!app || !declaresPath(app.delegatedPaths, named.subPath)) {
    return fail("invalid_target", "No app here serves outside clients at that resource");
  }
  return {
    kind: "ok",
    request: {
      client,
      redirectUri,
      state,
      codeChallenge,
      requestedScope: scopes.join(" "),
      requestedMode,
      app,
      resource: named.resource,
    },
  };
}

// ---------------------------------------------------------------------------
// The authorization endpoint
// ---------------------------------------------------------------------------

/** `GET /connect/authorize`. */
export async function authorize(req: ConnectRequest, deps: ConnectDeps): Promise<ConnectResponse> {
  const params = pickParams(req.query);
  const checked = await checkRequest(params, deps);
  if (checked.kind === "page") return message(deps, checked.status, checked.text);
  if (checked.kind === "redirect") return redirect(checked.location);
  return await startConsent<PendingOAuth>(deps, { kind: "oauth", params });
}

// ---------------------------------------------------------------------------
// The callback and the consent page
// ---------------------------------------------------------------------------

function hostOf(uri: string): string {
  return new URL(uri).host;
}

function consentPage(
  req: ConnectRequest,
  deps: ConnectDeps,
  row: AuthorizationRow,
  appName: string,
  cookies: string[],
  forwarded: boolean,
): ConnectResponse {
  const { token, cookies: csrfCookies } = csrfFor(req);
  const clientHost = hostOf(row.client_id);
  const name = row.client_name || clientHost;
  const loopback = isLoopbackRedirect(row.redirect_uri);
  const expiry = EXPIRY_DAYS.map(
    (d) => `<option value="${d}"${d === DEFAULT_EXPIRY_DAYS ? " selected" : ""}>${d} days</option>`,
  ).join("");
  const readwrite = row.requested_scope.split(" ").includes("readwrite");
  const body =
    `<p><strong>${escapeMarkup(name)}</strong> asks for access to your ` +
    `${escapeMarkup(appName)} data.</p>` +
    `<dl>` +
    `<dt>Program</dt><dd>${escapeMarkup(name)}. The program chose this name; ` +
    `Starkeep has not checked it.</dd>` +
    `<dt>Identified by</dt><dd><code>${escapeMarkup(clientHost)}</code></dd>` +
    `<dt>Sends your access to</dt><dd><code>${escapeMarkup(hostOf(row.redirect_uri))}</code>` +
    `${loopback ? " (this computer)" : ""}</dd>` +
    `<dt>App</dt><dd>${escapeMarkup(appName)}</dd>` +
    signedInAs(accountOf(row)) +
    `</dl>` +
    (loopback
      ? `<p class="warn">This program receives its access on your own computer. Any program ` +
        `running there can claim this name. Allow it only if you just started the connection ` +
        `from a program you trust.</p>`
      : "") +
    heldForm(row, token) +
    (forwarded
      ? `<input type="hidden" name="${FORWARDED_ISSUER.name}" value="${FORWARDED_ISSUER.value}">`
      : "") +
    `<fieldset><legend>Access</legend>` +
    `<label><input type="radio" name="mode" value="read"${readwrite ? "" : " checked"}> ` +
    `Read, and add labels</label>` +
    `<label><input type="radio" name="mode" value="readwrite"${readwrite ? " checked" : ""}> ` +
    `Read and write. The program may also move items to the Trash.</label></fieldset>` +
    `<label for="days">Expires after</label><select id="days" name="days">${expiry}</select>` +
    `<p><button type="submit" name="decision" value="approve">Allow</button> ` +
    `<button type="submit" name="decision" value="deny">Deny</button></p></form>` +
    `<p>You can end this access at any time on <a href="${CONNECTIONS_ROUTE}">your ` +
    `connections</a>.</p>`;
  return html(
    deps,
    200,
    "Connect an outside program",
    body,
    [...cookies, ...csrfCookies],
    [redirectOrigin(row.redirect_uri)],
  );
}

/**
 * The callback's OAuth kind, after the sign-in. Checks the request again,
 * because the app may have gone and the client's document may have changed
 * during the sign-in, then stores the request and shows the consent page.
 */
export async function oauthCallback(
  req: ConnectRequest,
  deps: ConnectDeps,
  pending: PendingOAuth,
  tokens: Tokens,
): Promise<ConnectResponse> {
  const checked = await checkRequest(pending.params, deps);
  if (checked.kind !== "ok") {
    await revokeAtCognito(deps, tokens.refreshToken);
    if (checked.kind === "page") {
      return message(deps, checked.status, checked.text, [clearPending()]);
    }
    return redirect(checked.location, [clearPending()]);
  }
  const r = checked.request;
  const held = await holdSignIn(deps, tokens, {
    app_id: r.app.appId,
    resource: r.resource,
    client_id: r.client.clientId,
    client_name: r.client.clientName ?? "",
    redirect_uri: r.redirectUri,
    state: r.state ?? null,
    code_challenge: r.codeChallenge,
    requested_scope: r.requestedScope,
  });
  if (!held.ok) return held.page;
  const forwarded = pending.params[FORWARDED_ISSUER.name] === FORWARDED_ISSUER.value;
  return consentPage(req, deps, held.row, r.app.name, held.cookies, forwarded);
}

// ---------------------------------------------------------------------------
// The approval
// ---------------------------------------------------------------------------

/** The SHA-256 of an authorization code, as the row stores it. */
export function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("base64url");
}

/** `POST /connect/authorize/approve`. */
export async function approveAuthorization(
  req: ConnectRequest,
  deps: ConnectDeps,
): Promise<ConnectResponse> {
  const posted = await heldSignIn(req, deps, "Start the connection again from your program.");
  if (!posted.ok) return posted.page;
  const { form, row, db, clear, answered } = posted.held;
  const issuer = issuerOf(deps, form.get(FORWARDED_ISSUER.name));
  const state = row.state ?? undefined;

  if (form.get("decision") !== "approve") {
    await dropSignIn(deps, row.id);
    return redirect(
      clientRedirect(row.redirect_uri, {
        error: "access_denied",
        error_description: "The user denied the request",
        state,
        iss: issuer,
      }),
      [clear],
      303,
    );
  }

  const mode = form.get("mode") as DelegationMode;
  const days = Number(form.get("days"));
  if (!DELEGATION_MODES.includes(mode) || !(EXPIRY_DAYS as readonly number[]).includes(days)) {
    return message(deps, 400, "Pick an access level and an expiry.");
  }
  const admission = await admitHeld(deps, posted.held, row.app_id);
  if (!admission.ok) return admission.page;
  const now = (deps.now ?? Date.now)();
  const code = randomBytes(32).toString("base64url");
  const approved = await approveAuthorizationRow(
    db,
    row.id,
    { mode, days, codeHash: hashCode(code), codeExpiresAtMs: now + CODE_TTL_MS },
    now,
  );
  if (!approved) return answered;
  return redirect(clientRedirect(row.redirect_uri, { code, state, iss: issuer }), [clear], 303);
}
