// The CloudFront viewer-request functions on the platform distribution, as
// code builders (STA-95).
//
// Each builder returns the exact source the program deploys, so the unit tests
// evaluate the deployed string rather than a hand-copied duplicate. The
// sources carry no comments: CloudFront caps a function at 10 KB, and comments
// count. The reasoning lives here instead.
//
// AN OPTIMIZATION AND A BROWSER RULE, NOT AN AUTHENTICATION BOUNDARY.
// CloudFront authenticates no one, and the API Gateway origin stays directly
// reachable. What these functions add is which pages a browser can load on
// which host. A browser enforces origin isolation by host, so the host an
// app's script runs on decides which storage and which cookies that script
// reaches. That makes the host binding below a real defense for browser
// visitors: a page that never loads on an app's own address cannot read the
// app's storage there, however the attacker reaches the gateway.
//
// ## Hosts
//
// A deployment with a custom domain `<domain>` answers on `<domain>`, on
// `*.<domain>` through the wildcard alias, and on its own cloudfront.net name.
// `ownAddressDomain` is `<domain>` once the certificate covers the wildcard,
// and the empty string before, in which case no host is an own address.
//
// - An own address is `<appId>.<domain>` for an app whose KeyValueStore entry
//   `app:<appId>` holds exactly that host. Any other one-label subdomain, and
//   every deeper one, answers 404 (CLOUD-RUN-078's "chess" row). An entry that
//   names another host, as after a domain change, counts as no entry.
// - The installer writes `app:<appId>` for every installed web app
//   (`own-address-sync.ts`): the host for an app on its own address, and
//   `shared` for one on the shared address. On `<appId>.<domain>`, an entry
//   `shared` forwards a navigation to the app's pages to the same path and
//   query on the main domain, so a bookmark from before a move back to the
//   shared address still opens (APP-LIFE-292). Every other request there
//   answers 404.
// - Every other host is a main address: the custom domain and the
//   cloudfront.net name.
//
// A deployment without a custom domain gives an app its own CloudFront
// distribution instead (STA-95 PR 6). Its store entry `app:<appId>` names the
// distribution's `d<id>.cloudfront.net` host, and `host:<that host>` names the
// app. The own distribution runs `ownAddressRouterFunctionCode`; the platform
// distribution treats such an entry as an own address for the forward and
// the cookie rule below, whether or not a domain is configured, so an app
// that keeps its distribution while a new domain awaits DNS stays on it.
//
// ## Rules on an own address
//
// The address serves the app's `/apps/<appId>/*` and the platform's
// `/auth/*`. A browser copy syncs Drive's channel under the app's own mount,
// where its session cookie lives, so Drive's path needs no rule here.
// Everything else answers 404, so a link to
// `dice.<domain>/apps/photos/` never runs Photos' script in Dice's origin.
// Its build files behave the same way through the asset function.
//
// ## Rules on a main address
//
// A navigation to an app that has an own address gets a 301 to the same path
// and query on the own address (ACCESS-235), so the app's script never runs on
// the shared origin, where it would reach every shared-origin app's storage.
// Requests that are not navigations pass: phones, devices and MCP clients send
// bearer tokens to the main address's data paths, and they keep working.
// A navigation is any request whose `Sec-Fetch-Mode` is `navigate` or whose
// `Sec-Fetch-Dest` loads a document, which covers frames as well as tabs.
//
// The passed requests lose every cookie (ACCESS-248). A member may hold
// shared-mode `sk_token` and `sk_session` at `Path=/apps/<appId>` on the main
// host, from before the app moved. Any shared-address app's script runs on
// that host, so its `fetch(..., { credentials: "include" })` would carry them,
// and the authorizer and the app would act on them. Only a bearer token
// reaches an own-address app through a main address. For the same reason,
// `/auth/start?app=<appId>` for such an app gets a 301 to the own address,
// where the sign-in sets `__Host-` cookies (#251), so the main host never
// gains new cookies for the app. The edge decodes the app id before the store
// lookup, so `/apps/d%69ce/` cannot slip past it to the origin's decoded route.
//
// The cloudfront.net name forwards the same way (ACCESS-246), so an own-address
// app's browser data stays on one address and old bookmarks keep working.
//
// ## Headers the origin trusts
//
// The default behavior's function, and the own-address router, overwrite four
// headers on every request they pass, so a viewer cannot supply its own values. The origin trusts each one only
// on a request that carries CloudFront's origin secret.
//
// - `x-starkeep-viewer-host`: the Host the viewer asked for, which the origin
//   never sees, because the origin request policy forwards every header but
//   Host. The broker keeps a sign-in on the name it began on.
// - `x-starkeep-host-mode`: `own` on an app's own address, `shared` elsewhere.
//   The app's session code and the session authorizer pick the cookie names
//   from it. MUST match HOST_MODE_HEADER in app-client's auth/cookies.ts.
// - `x-starkeep-fetch-context`: the viewer's `Sec-Fetch-Site`, `Sec-Fetch-Mode`
//   and method. The session authorizer decides from the real headers, and
//   lists this one among its identity sources so its cached decision keys on
//   them. A missing identity source makes the gateway refuse a request
//   outright, and many callers send no `Sec-Fetch-*` header, which is why the
//   edge copies them into a header it always sets.
// - `x-starkeep-own-app`: the app whose own address the request came through,
//   and absent elsewhere. The data server names the app of a sign-in on an own
//   cloudfront.net name from it, since the host does not carry the app id.
//
// ## The signed-out redirect
//
// A sessionless document load of an app page gets a 302 to the app's sign-in
// page, which saves a Lambda invocation per crawler and bookmark against an
// account concurrency limit of ten. The exclusions are correctness
// requirements:
//
// - The app root is canonicalized to `/apps/<appId>`: the manifest's public
//   "/" becomes the route key `ANY /apps/<appId>`, API Gateway v2 refuses the
//   trailing-slash key, and `/apps/<appId>/` would otherwise fall through to
//   the session-gated `{proxy+}` route and answer 403. Only the root is
//   rewritten, so an app's own trailing-slash redirects never loop.
// - The reserved data plane (`data`, `files`, `sync`, `app-data`, `health`)
//   passes: a device sends a token there and holds no cookie.
// - `/starkeep-runtime-config` passes, because sign-in needs it to render.
// - `/p/` passes: a public-share visitor holds a link, never a session.
// - Only `Sec-Fetch-Dest: document` redirects. An expired XHR needs the
//   origin's 401, not an HTML page.
// - The function reads `request.cookies`, because CloudFront Functions do not
//   surface the Cookie header in `headers`.
// - It looks for the token cookie (`sk_token`, or `__Host-sk_token` on an own
//   address), the credential the gateway authorizer verifies. The session
//   cookie outlives it by weeks, and passing on the session cookie alone puts
//   a browser into the authorizer's bare 403 an hour after its last load. The
//   sign-in page reaches the refresh route instead.
//
// ## Names
//
// Teardown deletes the functions and the KeyValueStore by name. The names
// MUST stay in step with scripts/teardown-cloud-data-server.sh.

import { SITE_PATHS_FUNCTION_CODE } from "./site-paths-function";

/** MUST match HOST_MODE_HEADER in packages/app-client/src/auth/cookies.ts. */
export const HOST_MODE_HEADER = "x-starkeep-host-mode";
/** MUST match VIEWER_HOST_HEADER in the cloud-data-server's api-handler.ts. */
export const VIEWER_HOST_HEADER = "x-starkeep-viewer-host";
/** The session authorizer's cache key for the viewer's `Sec-Fetch-*` headers. */
export const FETCH_CONTEXT_HEADER = "x-starkeep-fetch-context";
/**
 * The app whose own address the request came through, empty elsewhere. MUST
 * match OWN_APP_HEADER in the cloud-data-server's api-handler.ts.
 */
export const OWN_APP_HEADER = "x-starkeep-own-app";

/**
 * The store value for an installed web app on the shared address. Its name
 * under the domain then forwards a navigation to the app's pages on the main
 * address, so a bookmark from before a move back still opens (APP-LIFE-292).
 */
export const SHARED_ADDRESS_VALUE = "shared";

/** The KeyValueStore key that names `appId`'s own address. */
export function ownAddressKey(appId: string): string {
  return `app:${appId}`;
}

const OWN_DISTRIBUTION_KEY_PREFIX = "host:";

/**
 * The KeyValueStore key that names the app an own distribution belongs to,
 * by the distribution's cloudfront.net host.
 */
export function ownDistributionKey(host: string): string {
  return `${OWN_DISTRIBUTION_KEY_PREFIX}${host}`;
}

/** True for a host that can be an app's own distribution. */
export function isCloudFrontHost(host: string): boolean {
  return /^d[a-z0-9]+\.cloudfront\.net$/.test(host);
}

/** The own address of `appId` on a deployment whose domain is `domain`. */
export function ownAddressOf(appId: string, domain: string): string {
  return `${appId}.${domain}`;
}

/** The KeyValueStore's id, the last segment of its ARN, which `cf.kvs()` takes. */
export function keyValueStoreIdOf(arn: string): string {
  return arn.split(/[/:]/).pop() ?? "";
}

/** Where a function's host checks need the domain and, if it reads one, the store. */
export interface EdgeFunctionOptions {
  /** `<domain>` once the certificate covers `*.<domain>`, else "". */
  ownAddressDomain: string;
}

function domainLiteral(domain: string): string {
  if (domain !== "" && !/^[a-z0-9.-]+$/.test(domain)) {
    throw new Error(`Not a host name: ${domain}`);
  }
  return JSON.stringify(domain);
}

/**
 * Shared helpers for the two functions that read the store. `ownApp(host)`
 * resolves a host to the app whose own address it is, `undefined` for a main
 * address, and `null` for a name under the domain that no app owns.
 */
function storePrelude(kvsId: string, opts: EdgeFunctionOptions): string {
  if (!/^[A-Za-z0-9-]+$/.test(kvsId)) throw new Error(`Not a KeyValueStore id: ${kvsId}`);
  return `import cf from 'cloudfront';
var kvs = cf.kvs(${JSON.stringify(kvsId)});
var DOMAIN = ${domainLiteral(opts.ownAddressDomain)};
var SHARED = ${JSON.stringify(SHARED_ADDRESS_VALUE)};
var CF_HOST = /^d[a-z0-9]+\\.cloudfront\\.net$/;
async function entry(key) {
  try {
    return await kvs.get(key);
  } catch (e) {
    return null;
  }
}
async function ownAddress(appId) {
  var v = await entry("app:" + appId);
  return v && ((DOMAIN && v === appId + "." + DOMAIN) || CF_HOST.test(v)) ? v : null;
}
async function ownApp(host) {
  if (!DOMAIN || host === DOMAIN || host.slice(-DOMAIN.length - 1) !== "." + DOMAIN) return undefined;
  var label = host.slice(0, host.length - DOMAIN.length - 1);
  if (label.indexOf(".") >= 0 || (await ownAddress(label)) !== host) return null;
  return label;
}
async function sharedApp(host) {
  if (!DOMAIN || host.slice(-DOMAIN.length - 1) !== "." + DOMAIN) return null;
  var label = host.slice(0, host.length - DOMAIN.length - 1);
  if (label.indexOf(".") >= 0) return null;
  return (await entry("app:" + label)) === SHARED ? label : null;
}
async function back(request, host) {
  var appId = await sharedApp(host);
  var uri = request.uri;
  if (!appId || !isNavigation(request) || (uri !== "/apps/" + appId && uri.indexOf("/apps/" + appId + "/") !== 0)) return notFound();
  return {
    statusCode: 301,
    statusDescription: "Moved Permanently",
    headers: { location: { value: "https://" + DOMAIN + uri + queryOf(request) }, "cache-control": { value: "no-store" } },
  };
}
function hostOf(request) {
  return request.headers.host ? request.headers.host.value.toLowerCase() : "";
}
function header(request, name) {
  var h = request.headers[name];
  return h ? h.value : "";
}
function isNavigation(request) {
  if (header(request, "sec-fetch-mode") === "navigate") return true;
  var dest = header(request, "sec-fetch-dest");
  return dest === "document" || dest === "iframe" || dest === "frame" || dest === "embed" || dest === "object";
}
function queryOf(request) {
  var q = request.querystring || {};
  var parts = [];
  for (var k in q) {
    var v = q[k];
    if (v.multiValue) for (var i = 0; i < v.multiValue.length; i++) parts.push(k + "=" + v.multiValue[i].value);
    else parts.push(k + "=" + v.value);
  }
  return parts.length ? "?" + parts.join("&") : "";
}
function notFound() {
  return {
    statusCode: 404,
    statusDescription: "Not Found",
    headers: { "content-type": { value: "text/plain; charset=utf-8" }, "cache-control": { value: "no-store" } },
    body: { encoding: "text", data: "Not found" },
  };
}
async function movedApp(appId) {
  try {
    appId = decodeURIComponent(appId);
  } catch (e) {
    return null;
  }
  return ownAddress(appId);
}
function movedTo(own, request) {
  return {
    statusCode: 301,
    statusDescription: "Moved Permanently",
    headers: { location: { value: "https://" + own + request.uri + queryOf(request) }, "cache-control": { value: "no-store" } },
  };
}
async function forward(request, host, appId) {
  if (!isNavigation(request)) return null;
  var own = await movedApp(appId);
  return own ? movedTo(own, request) : null;
}
`;
}

/**
 * What both routers do with a request they serve: the headers the origin
 * trusts, and the app-page rules (root canonicalization and the signed-out
 * redirect). See the module comment.
 */
const SERVE_RULES = `function trust(request, host, own) {
  var h = request.headers;
  h["${VIEWER_HOST_HEADER}"] = { value: host };
  h["${FETCH_CONTEXT_HEADER}"] = {
    value: (header(request, "sec-fetch-site") || "-") + " " + (header(request, "sec-fetch-mode") || "-") + " " + request.method,
  };
  h["${HOST_MODE_HEADER}"] = { value: own ? "own" : "shared" };
  if (own) h["${OWN_APP_HEADER}"] = { value: own };
  else delete h["${OWN_APP_HEADER}"];
}
function appPage(request, appId, rest, tokenName) {
  if (rest === "/" && request.uri !== "/apps/" + appId) request.uri = "/apps/" + appId;
  if (/^\\/(data|files|sync|app-data|health)(\\/|$)/.test(rest)) return request;
  if (rest === "/starkeep-runtime-config") return request;
  if (rest.indexOf("/p/") === 0) return request;
  if (header(request, "sec-fetch-dest") !== "document") return request;
  var cookies = request.cookies;
  if (cookies && cookies[tokenName] && cookies[tokenName].value) return request;
  var signIn = "/apps/" + appId + "/sign-in";
  if (request.uri === signIn) return request;
  return {
    statusCode: 302,
    statusDescription: "Found",
    headers: { location: { value: signIn }, "cache-control": { value: "no-store" } },
  };
}`;

/**
 * The default behavior's function: the headers the origin trusts, the host
 * rules, and the signed-out redirect. See the module comment.
 */
export function edgeRouterFunctionCode(kvsId: string, opts: EdgeFunctionOptions): string {
  return `${storePrelude(kvsId, opts)}
${SERVE_RULES}
async function handler(event) {
  var request = event.request;
  var host = hostOf(request);
  var uri = request.uri;
  var own = await ownApp(host);
  if (own === null) return back(request, host);
  trust(request, host, own);
  var m = uri.match(/^\\/apps\\/([^/]+)(\\/.*)?$/);
  if (own) {
    if (uri === "/auth" || uri.indexOf("/auth/") === 0) return request;
    if (!m || m[1] !== own) return notFound();
  }
  if (!own && uri === "/auth/start" && request.querystring && request.querystring.app) {
    var signInAt = await movedApp(request.querystring.app.value);
    if (signInAt) return movedTo(signInAt, request);
  }
  if (!m) return request;
  var appId = m[1];
  var movedAt = own ? null : await movedApp(appId);
  if (movedAt) {
    if (isNavigation(request)) return movedTo(movedAt, request);
    for (var c in request.cookies) delete request.cookies[c];
  }
  return appPage(request, appId, m[2] || "/", own ? "__Host-sk_token" : "sk_token");
}`;
}

/** Where the own-address router forwards a retired distribution's navigations. */
export interface OwnAddressRouterOptions extends EdgeFunctionOptions {
  /** The deployment's canonical host: the custom domain, or its cloudfront.net name. */
  mainHost: string;
}

/**
 * The function on every behavior of every app's own distribution (STA-95 PR
 * 6). The distribution names its app through the store key
 * `host:<distribution domain name>`; a distribution the store does not name
 * answers 404, so the function fails closed.
 *
 * - While `app:<appId>` names this distribution, the distribution serves the
 *   app's `/apps/<appId>/*` and the platform's `/auth/*`, with the headers the
 *   origin trusts and the signed-out redirect, as on an own address under a
 *   domain. Build files pass without the redirect. Everything else answers 404
 *   (CLOUD-RUN-081): the distribution has no `shared/*`, `/public-shares/*` or
 *   `/sites/*` behavior, so those paths reach this function too.
 * - Otherwise the distribution is retired (APP-LIFE-303, APP-LIFE-305): a
 *   navigation to the app's pages gets a 301 to the same path and query on
 *   the app's current host, or on `mainHost` for an app on the shared address.
 *   Everything else answers 404.
 *
 * The host comes from `event.context.distributionDomainName`, which CloudFront
 * sets, never from the viewer's Host header.
 */
export function ownAddressRouterFunctionCode(
  kvsId: string,
  opts: OwnAddressRouterOptions,
): string {
  if (opts.mainHost === "") throw new Error("An own-address router needs the main host");
  return `${storePrelude(kvsId, opts)}
${SERVE_RULES}
var MAIN = ${domainLiteral(opts.mainHost)};
async function handler(event) {
  var request = event.request;
  var host = event.context.distributionDomainName;
  var appId = await entry("${OWN_DISTRIBUTION_KEY_PREFIX}" + host);
  if (!appId) return notFound();
  var uri = request.uri;
  var m = uri.match(/^\\/apps\\/([^/]+)(\\/.*)?$/);
  var mine = m && m[1] === appId;
  var at = await entry("app:" + appId);
  if (at !== host) {
    var to = at === SHARED ? MAIN : at;
    if (!mine || !to || !isNavigation(request) || !/^[a-z0-9.-]+$/.test(to)) return notFound();
    return movedTo(to, request);
  }
  trust(request, host, appId);
  if (uri === "/auth" || uri.indexOf("/auth/") === 0) return request;
  if (!mine) return notFound();
  var rest = m[2] || "/";
  if (/^\\/(_immutable|_static)\\//.test(rest)) return request;
  return appPage(request, appId, rest, "__Host-sk_token");
}`;
}

/**
 * The function on the build-file behaviors (`/apps/*\/_immutable/*` and
 * `/apps/*\/_static/*`). On an own address it serves only that app's files
 * (CLOUD-RUN-079); on a main address it forwards a navigation to an own-address
 * app, since `_static` may hold HTML. It reads no cookie, so the behaviors keep
 * their cache: CloudFront runs a viewer-request function before the cache.
 */
export function appAssetHostFunctionCode(kvsId: string, opts: EdgeFunctionOptions): string {
  return `${storePrelude(kvsId, opts)}
async function handler(event) {
  var request = event.request;
  var host = hostOf(request);
  var m = request.uri.match(/^\\/apps\\/([^/]+)\\//);
  var own = await ownApp(host);
  if (own === null) return back(request, host);
  if (own) return m && m[1] === own ? request : notFound();
  if (m) {
    var moved = await forward(request, host, m[1]);
    if (moved) return moved;
  }
  return request;
}`;
}

/**
 * The refusal the main-address-only behaviors share: any host under the
 * domain, which is every own address, answers 404.
 */
function refuseOwnAddresses(opts: EdgeFunctionOptions): string {
  return `var DOMAIN = ${domainLiteral(opts.ownAddressDomain)};
function underDomain(request) {
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : "";
  return DOMAIN !== "" && host !== DOMAIN && host.slice(-DOMAIN.length - 1) === "." + DOMAIN;
}
var NOT_FOUND = {
  statusCode: 404,
  statusDescription: "Not Found",
  headers: { "content-type": { value: "text/plain; charset=utf-8" }, "cache-control": { value: "no-store" } },
  body: { encoding: "text", data: "Not found" },
};`;
}

/**
 * The `/public-shares/*` behavior's function. Public-share pages are HTML, so
 * an own address must not serve them in the app's origin (CLOUD-RUN-078).
 */
export function mainAddressOnlyFunctionCode(opts: EdgeFunctionOptions): string {
  return `${refuseOwnAddresses(opts)}
function handler(event) {
  return underDomain(event.request) ? NOT_FOUND : event.request;
}`;
}

/**
 * The `/sites/*` behavior's function (STA-38, then STA-95). A public site's
 * page must not run in an app's origin, so every own address answers 404
 * (CLOUD-RUN-078); a main address gets the site-paths rules in
 * site-paths-function.ts unchanged.
 */
export function sitePathsFunctionCode(opts: EdgeFunctionOptions): string {
  const sitePaths = SITE_PATHS_FUNCTION_CODE.replace(
    "function handler(event) {",
    "function sitePaths(event) {",
  );
  return `${refuseOwnAddresses(opts)}
${sitePaths}
function handler(event) {
  return underDomain(event.request) ? NOT_FOUND : sitePaths(event);
}`;
}

/**
 * The `shared/*` behavior's function (STA-118, then STA-95).
 *
 * Shared file URLs leave out the key's two-character shard:
 *   URL path: /shared/<userId>/<category>/<hash>
 *   S3 key:   /shared/<userId>/<category>/<hash[0:2]>/<hash>
 * Ad blockers block the path segment `/ad/`, and one hash in 256 starts with
 * `ad`, so the function puts the shard back before the request reaches S3.
 *
 * SECURITY: CloudFront checks the URL signature against the URI the viewer
 * sent, before this function runs (a tier-3 spike confirmed the order on
 * 2026-11-28; ~/projects/starkeep/plan-sta-118-ad-blocker-shard-urls-2026-11-28.md,
 * "Spike result"). The rewrite is a pure function of that path and adds only
 * the shard its hash already implies, so a signature never reaches an object
 * other than the one the signer approved. A URI that does not match exactly
 * passes through unchanged, so five-segment URLs signed earlier keep working
 * until they expire.
 *
 * The function also refuses every own address. The broker signs file URLs on
 * the main address only (SHARED-214), so a signature never validates on an own
 * address; the refusal keeps a file that renders as a page out of an app's
 * origin even if that changes.
 *
 * The pattern must accept every path that `shardlessUrlPathFromDataRecordObjectKey`
 * in protocol-primitives returns. The user segment mirrors USER_SEGMENT_PATTERN
 * and the category accepts every category id; the tests check both.
 */
export function sharedFilePathFunctionCode(opts: EdgeFunctionOptions): string {
  return `${refuseOwnAddresses(opts)}
function handler(event) {
  var request = event.request;
  if (underDomain(request)) return NOT_FOUND;
  var m = request.uri.match(/^\\/shared\\/([A-Za-z0-9_-]{1,64})\\/([a-z0-9]+)\\/([0-9a-f]{64})$/);
  if (m) {
    request.uri = "/shared/" + m[1] + "/" + m[2] + "/" + m[3].substring(0, 2) + "/" + m[3];
  }
  return request;
}`;
}
