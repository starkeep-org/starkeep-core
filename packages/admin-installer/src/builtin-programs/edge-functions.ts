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
// - An own address is `<appId>.<domain>` for an app that the address map's
//   `OWN` lists. Any other one-label subdomain, and every deeper one, answers
//   404 (CLOUD-RUN-078's "chess" row).
// - The map's first line lists every installed web app (`edge-address-map.ts`):
//   `OWN` the apps on their own address, built only from a recorded address
//   under this domain, and `SHARED` the apps on the shared address. On
//   `<appId>.<domain>`, an app in `SHARED` forwards a navigation to the app's
//   pages to the same path and query on the main domain, so a bookmark from
//   before a move back to the shared address still opens (APP-LIFE-292).
//   Every other request there answers 404.
// - Every other host is a main address: the custom domain and the
//   cloudfront.net name.
//
// ## Addresses that are too long or hold a step up
//
// The edge answers 404 to an address of more than `ADDRESS_LENGTH_LIMIT`
// characters and to one that holds a step up (`..`), on every way to the gateway
// and before any other rule. `STEP_UP_SOURCE` holds both. The build files share a
// function with the pages of public links, so they follow the rule too.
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
// gains new cookies for the app. The edge decodes the app id before the map
// lookup, so `/apps/d%69ce/` cannot slip past it to the origin's decoded route.
//
// The cloudfront.net name forwards the same way (ACCESS-246), so an own-address
// app's browser data stays on one address and old bookmarks keep working.
//
// ## Moved apps
//
// A browser keeps an offline-ready app's copy on the address the member used,
// so a move between addresses leaves waiting changes on the old origin (F4).
// The registry records each move's time beside the app's address, and the
// map's `MOVED` carries the moves of the last 30 days (`edge-address-map.ts`);
// a first install records none.
// `edge-retired-address.ts` holds the source of two rules:
//
// - `GET /apps/<appId>/_starkeep/address` answers on every host, before any
//   host rule, with `{ address, drainUntil, map }` and `no-store`. The address is
//   the app's own address, the requesting main host for a shared-address app,
//   or the main domain on an old own address whose entry is `shared`. Another
//   app's own address answers 404. `drainUntil` is the move's time plus 30
//   days, or null, so only the edge holds the window. The shell worker asks
//   the route to learn that its origin is retired.
// - For 30 days after a move, the drain's two requests keep the member's
//   cookies: `POST /apps/<appId>/sync/exchange` with
//   `X-Starkeep-Browser-Key-Id`, and `POST /apps/<appId>/api/session/browser-key`,
//   where an expired token renews. On a main address, an own-address app's
//   two requests skip ACCESS-248's cookie removal; navigations still get the
//   301. On an old own address whose entry is `shared`, `back()` passes the
//   two requests with host mode `own`, so the authorizer and the app read the
//   `__Host-` cookies.
//
// - The same window passes a sign-in on the old address (APP-LIFE-315), so a member
//   whose session there ended can still move the changes: on a main address,
//   `/auth/start?app=<appId>&drain=1` skips the forward to the own address;
//   on an old own address, `back()` passes `/auth/start` and `/auth/complete`
//   with host mode `own`. The session that sign-in sets on the old address
//   works only on the drain's two requests.
//
// For those 30 days any script on the old origin can sync the moved app's
// channels as the member, as it could before the move. The key route adds no
// power, since a script on that origin can already sign with the stored key.
//
// ## Headers the origin trusts
//
// The default behavior's function overwrites three headers on every request,
// so a viewer cannot supply its own values. The origin trusts each one only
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
//
// ## Protected cookies
//
// The names of the session cookies on an own address start with `__Host-`. Only
// this function sees each name as the browser sent it, its UTF-8 bytes read as
// Latin-1; the origin gets some names in a changed form. On every own address, a
// former one included, `scrub` removes:
//
// - each cookie with anything in front of `__Host-` in its name, or with
//   anything but visible ASCII behind it; and
// - a `__Host-` cookie that arrives twice, as nothing says which is genuine.
//
// The rules then hold for every reader behind the edge, also for an app whose
// own copy of them is older.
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
// ## The address map
//
// The map is the code's first line, so the installer replaces it in the live
// functions without touching the rules, and the rules stay at the platform's
// release. The functions read no CloudFront KeyValueStore: every call to a
// store's API bills, and the edge's own reads would be free, but the
// installer's writes would not (STA-409). An app id holds no comma
// (`CLOUD_APP_ID_RE` in iam.ts), and `listed` refuses one from a request, so a
// lookup never matches part of an id.
//
// Both functions answer the map's version, a hash that names no app, so the
// installer learns when the nearest edge serves a new map: the router in the
// `map` field of its address route, and the build-file function on
// `MAP_VERSION_PATHS.assets`. Both paths use the id `_starkeep`, which no app
// can have. Both answers come from a viewer-request function, which runs
// before the cache, and carry `no-store`.
//
// ## Names
//
// Teardown deletes the functions by name. The names MUST stay in step with
// scripts/teardown-cloud-data-server.sh.

import { OWN_HOST_COOKIE_PREFIX, tokenCookieName } from "@starkeep/app-client/session-cookies";
import { COMMON_DATA_URL_PREFIX } from "@starkeep/protocol-primitives";
import { ADDRESS_ROUTE, retiredAddressSource } from "./edge-retired-address";
import { SITE_PATHS_FUNCTION_CODE } from "./site-paths-function";

/** MUST match HOST_MODE_HEADER in packages/app-client/src/auth/cookies.ts. */
export const HOST_MODE_HEADER = "x-starkeep-host-mode";
/** MUST match VIEWER_HOST_HEADER in the cloud-data-server's origin-header.ts. */
export const VIEWER_HOST_HEADER = "x-starkeep-viewer-host";
/** The session authorizer's cache key for the viewer's `Sec-Fetch-*` headers. */
export const FETCH_CONTEXT_HEADER = "x-starkeep-fetch-context";

/**
 * The edge's address map (`edge-address-map.ts`): the apps on their own
 * address under the function's domain, the installed web apps on the shared
 * address, and the time of each move in the last 30 days.
 */
export interface AddressMap {
  own: readonly string[];
  shared: readonly string[];
  moved: Readonly<Record<string, number>>;
}

/** How the first line of a function that carries the map starts. */
export const ADDRESS_MAP_MARKER = "var OWN=";

const APP_ID = /^[a-z0-9][a-z0-9._-]*$/;

function idList(ids: readonly string[]): string {
  for (const id of ids) if (!APP_ID.test(id)) throw new Error(`Not an app id: ${id}`);
  return JSON.stringify(`,${ids.map((id) => `${id},`).join("")}`);
}

/** The map as the first line of a function's code. */
export function addressMapLine(map: AddressMap): string {
  const moved: Record<string, number> = {};
  for (const [id, at] of Object.entries(map.moved)) {
    if (!APP_ID.test(id) || !Number.isInteger(at)) throw new Error(`Not a move: ${id}`);
    moved[id] = at;
  }
  return `${ADDRESS_MAP_MARKER}${idList(map.own)},SHARED=${idList(map.shared)},MOVED=${JSON.stringify(moved)};`;
}

/**
 * Where the installer reads the map's version from the nearest edge, on the
 * cloudfront.net name: the router's address route for an id no app can
 * have, and a path of the build-file behaviors (STA-409, assumption 9).
 */
export const MAP_VERSION_PATHS = {
  router: `/apps/_starkeep${ADDRESS_ROUTE}`,
  assets: "/apps/_starkeep/_immutable/address-map",
} as const;

/**
 * The map's version, as the edge's `mapV()` computes it from `OWN`, `SHARED`
 * and `MOVED`: a 32-bit djb2 hash in hex. It tells one map from the next and
 * names no app.
 */
export function addressMapVersion(map: AddressMap): string {
  return addressMapVersionOfLine("the map", addressMapLine(map));
}

/** The version of the map that a function's first line `line` carries. */
export function addressMapVersionOfLine(functionName: string, line: string): string {
  const m = /^var OWN=("[^"]*"),SHARED=("[^"]*"),MOVED=(\{[^}]*\});$/.exec(line);
  if (!m) throw new Error(`${functionName} holds no address map in its first line.`);
  const values = `${JSON.parse(m[1]!) as string}|${JSON.parse(m[2]!) as string}|${m[3]!}`;
  let h = 5381;
  for (let i = 0; i < values.length; i++) h = (h * 33 + values.charCodeAt(i)) % 4294967296;
  return h.toString(16);
}

/** The own address of `appId` on a deployment whose domain is `domain`. */
export function ownAddressOf(appId: string, domain: string): string {
  return `${appId}.${domain}`;
}

/** Where a function's host checks need the domain. */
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
 * The most characters that an address may have at the edge, counted in the path
 * as sent, without the query. An address of exactly this length passes.
 *
 * CloudFront stops answering with a function that works too hard, and then
 * ordinary requests get 503 too. Measured on a deployed cloud in December 2026,
 * in 120 waves of ten long addresses and one ordinary request: with addresses of
 * 8,119 characters and the rule below alone, 31 of 120 ordinary requests got
 * 503. With this limit none of 720 did, in six such runs with ten or twenty long
 * addresses to a wave. The longest link that Drive builds has 1,843 characters,
 * and a limit of 1,000 would refuse it.
 */
export const ADDRESS_LENGTH_LIMIT = 2000;

/**
 * `stepsUp(uri)`: whether the edge refuses an address because it is longer than
 * `ADDRESS_LENGTH_LIMIT` or holds a step up, a segment `..`. Each function on a
 * behavior that leads to the gateway asks it before anything else reads the
 * address. `cloudfront-distribution.test.ts` checks each such behavior.
 *
 * The rule covers every spelling. It undoes the percent encoding once, takes a
 * backslash for a slash, ignores control characters and spaces beside the dots,
 * and ends the path at an encoded `?` or `#`. It also refuses a character that
 * is still encoded then and could become part of a step up: a dot, a slash, a
 * backslash, `?`, `#`, `%`, a hex digit or a control character. So it refuses a
 * few names without a step up too (ACCESS-1174), and it never needs a second
 * round. Letters beyond ASCII and spaces may stay encoded.
 *
 * CloudFront limits a function in ways that Node does not show. Measured with
 * CloudFront's test tool in December 2026:
 * - Steps: a loop over the characters stopped at an address of 438 characters
 *   ("Instruction limit exceeded").
 * - Steps of an expression: one that replaced each encoded byte stopped at the
 *   120 bytes of 40 Japanese letters ("Regex execute instruction limit
 *   exceeded").
 * - Depth of an expression: a repeated group stopped at 2,690 spaces ("Regex
 *   match recursion limit exceeded").
 * - Work: up to six decodings took the full 100 of 100 for some addresses of
 *   8 KB, and 29 of 96 ordinary requests sent beside those failed.
 * A scan costs little. So the rule has no loop, and no expression that
 * replaces. A function that CloudFront stops answers 503, so nothing passes that
 * way.
 *
 * The rule needs four things from the runtime's `unescape`, and the cloud test
 * checks them (ACCESS-1170):
 * - It decodes each encoded ASCII character, except one behind an incomplete
 *   UTF-8 letter, which it may drop.
 * - It leaves U+FFFD where it drops one. The rule then reads the address as sent.
 * - It leaves a `%` that encodes nothing as it is, and never throws.
 * - It may turn `+` into a space, so each `+` becomes a `-` first.
 */
const STEP_UP_SOURCE = String.raw`function stepsUp(s) {
  if (s.length > ${ADDRESS_LENGTH_LIMIT}) return true;
  if (/%/.test(s)) {
    var sent = s;
    s = require("querystring").unescape(s.replaceAll("+", "-"));
    if (/%(?:\d?[\0-\x1f]|[01].|2[35ef]|3[\df]|[46][1-6]|5c)/i.test(s)) return true;
    if (/\ufffd/.test(s) && /%[c-f].(?:%[89ab].)?(?:%[89ab].)?%(?:[013].|2[35ef]|[46][1-6]|5c)/i.test(sent)) return true;
    s = s.replaceAll("%20", " ");
  }
  return /[\/\\][\0- ]*\.[\0- ]*\.[\0- ]*(?:[\/\\?#]|$)/.test(s);
}`;

/**
 * Shared helpers for the two functions that read the address map, which is
 * their first line. `ownApp(host)` resolves a host to the app whose own
 * address it is, `undefined` for a main address, and `null` for a name under
 * the domain that no app owns.
 */
function mapPrelude(map: AddressMap, opts: EdgeFunctionOptions): string {
  return `${addressMapLine(map)}
var DOMAIN = ${domainLiteral(opts.ownAddressDomain)};
function mapV() {
  for (var s = OWN + "|" + SHARED + "|" + JSON.stringify(MOVED), h = 5381, i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) % 4294967296;
  return h.toString(16);
}
function listed(list, id) {
  return id.indexOf(",") < 0 && list.indexOf("," + id + ",") >= 0;
}
async function ownAddress(appId) {
  return DOMAIN && listed(OWN, appId) ? appId + "." + DOMAIN : null;
}
async function ownApp(host) {
  if (!DOMAIN || host === DOMAIN || host.slice(-DOMAIN.length - 1) !== "." + DOMAIN) return undefined;
  var label = host.slice(0, host.length - DOMAIN.length - 1);
  if (label.indexOf(".") >= 0 || !(await ownAddress(label))) return null;
  return label;
}
async function sharedApp(host) {
  if (!DOMAIN || host.slice(-DOMAIN.length - 1) !== "." + DOMAIN) return null;
  var label = host.slice(0, host.length - DOMAIN.length - 1);
  return label.indexOf(".") < 0 && listed(SHARED, label) ? label : null;
}
async function back(request, host) {
  var appId = await sharedApp(host);
  var uri = request.uri;
  var m = appId && uri.match(/^\\/apps\\/([^/]+)(\\/.*)$/);
  if (appId && ((m && m[1] === appId && (await drains(request, appId, m[2]))) || (await signsInToDrain(request, appId)))) {
    request.headers["${HOST_MODE_HEADER}"] = { value: "own" };
    return request;
  }
  if (!appId || !isNavigation(request) || (uri !== "/apps/" + appId && uri.indexOf("/apps/" + appId + "/") !== 0)) return notFound();
  return movedTo(DOMAIN, request);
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
function answer(status, name, value, data) {
  var res = { statusCode: status, headers: { "cache-control": { value: "no-store" } } };
  res.headers[name] = { value: value };
  if (data) res.body = { encoding: "text", data: data };
  return res;
}
function notFound() {
  return answer(404, "content-type", "text/plain; charset=utf-8", "Not found");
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
  return answer(301, "location", "https://" + own + request.uri + queryOf(request));
}
async function forward(request, host, appId) {
  if (!isNavigation(request)) return null;
  var own = await movedApp(appId);
  return own ? movedTo(own, request) : null;
}
${retiredAddressSource()}`;
}

/** Indentation counts toward CloudFront's 10 KB, and the address map needs the room. */
function withoutIndentation(code: string): string {
  return code.replace(/^ +/gm, "");
}

/**
 * The default behavior's function: the refusal of a step up, the headers the
 * origin trusts, the host rules, and the signed-out redirect. See the module
 * comment.
 */
export function edgeRouterFunctionCode(map: AddressMap, opts: EdgeFunctionOptions): string {
  return withoutIndentation(`${mapPrelude(map, opts)}
${STEP_UP_SOURCE}
function scrub(cookies) {
  for (var n in cookies) {
    var at = n.indexOf("${OWN_HOST_COOKIE_PREFIX}");
    if (at > 0 || (at === 0 && (/[^!-~]/.test(n) || cookies[n].multiValue))) delete cookies[n];
  }
}
async function handler(event) {
  var request = event.request;
  if (stepsUp(request.uri)) return notFound();
  var headers = request.headers;
  var host = hostOf(request);
  var uri = request.uri;
  headers["${VIEWER_HOST_HEADER}"] = { value: host };
  headers["${FETCH_CONTEXT_HEADER}"] = {
    value: (header(request, "sec-fetch-site") || "-") + " " + (header(request, "sec-fetch-mode") || "-") + " " + request.method,
  };
  var m = uri.match(/^\\/apps\\/([^/]+)(\\/.*)?$/);
  if (m && m[2] === "${ADDRESS_ROUTE}" && request.method === "GET") return addressOf(host, m[1]);
  var own = await ownApp(host);
  if (own !== undefined) scrub(request.cookies);
  if (own === null) return back(request, host);
  headers["${HOST_MODE_HEADER}"] = { value: own ? "own" : "shared" };
  if (own) {
    if (uri === "/auth" || uri.indexOf("/auth/") === 0) return request;
    if (!m || m[1] !== own) return notFound();
  }
  if (!own && uri === "/auth/start" && request.querystring && request.querystring.app) {
    var signInAt = await movedApp(request.querystring.app.value);
    if (signInAt && !(request.querystring.drain && (await draining(request.querystring.app.value)))) return movedTo(signInAt, request);
  }
  if (!m) return request;
  var appId = m[1];
  var rest = m[2] || "/";
  var movedAt = own ? null : await movedApp(appId);
  if (movedAt) {
    if (isNavigation(request)) return movedTo(movedAt, request);
    if (!(await drains(request, appId, rest))) for (var c in request.cookies) delete request.cookies[c];
  }
  if (rest === "/" && uri !== "/apps/" + appId) {
    uri = "/apps/" + appId;
    request.uri = uri;
  }
  if (/^\\/(data|files|sync|app-data|health)(\\/|$)/.test(rest)) return request;
  if (rest === "/starkeep-runtime-config") return request;
  if (rest.indexOf("/p/") === 0) return request;
  if (header(request, "sec-fetch-dest") !== "document") return request;
  var token = request.cookies && request.cookies[own ? "${tokenCookieName("own")}" : "${tokenCookieName()}"];
  if (token && token.value) return request;
  var signIn = "/apps/" + appId + "/sign-in";
  if (uri === signIn) return request;
  return answer(302, "location", signIn);
}`);
}

/**
 * The function on the build-file behaviors (`/apps/*\/_immutable/*` and
 * `/apps/*\/_static/*`) and on the pages of public links. On an own address it
 * serves only that app's files (CLOUD-RUN-079); on a main address it forwards a
 * navigation to an own-address app, since `_static` may hold HTML. It reads no
 * cookie, so the behaviors keep their cache: CloudFront runs a viewer-request
 * function before the cache.
 *
 * A link's page has one address, so the edge keeps one copy of it: the function
 * drops the query, which chat apps extend, and answers 404 to any other
 * spelling, such as `/apps/%70hotos/p/…`. It also answers 404 to OPTIONS, which
 * the behavior must admit for its origin group.
 *
 * The function asks the step-up rule first on every address, a build file's too,
 * because the pages of public links lead to the gateway.
 *
 * `built` scans for the folder's name alone. CloudFront stopped an expression with
 * `.*` at 2,500 characters ("Regex match limit exceeded"), not far above the
 * longest address that passes.
 */
export function appAssetHostFunctionCode(map: AddressMap, opts: EdgeFunctionOptions): string {
  return withoutIndentation(`${mapPrelude(map, opts)}
${STEP_UP_SOURCE}
async function handler(event) {
  var request = event.request;
  if (stepsUp(request.uri)) return notFound();
  if (request.uri === "${MAP_VERSION_PATHS.assets}") return { statusCode: 200, headers: { "cache-control": { value: "no-store" } }, body: { encoding: "text", data: JSON.stringify({ map: mapV() }) } };
  var host = hostOf(request);
  var m = request.uri.match(/^\\/apps\\/([^/]+)\\//);
  var built = request.uri.indexOf("/apps/") === 0 && /\\/_(immutable|static)\\//.test(request.uri.slice(6));
  if (!built && (request.method === "OPTIONS" || !/^\\/apps\\/[a-z0-9][a-z0-9._-]*\\/p\\/[A-Za-z0-9_-]{22}$/.test(request.uri))) return notFound();
  var own = await ownApp(host);
  if (own === null) return back(request, host);
  if (own && !(m && m[1] === own)) return notFound();
  if (m && !own) {
    var moved = await forward(request, host, m[1]);
    if (moved) return moved;
  }
  if (!built) request.querystring = {};
  return request;
}`);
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
 *
 * The function also gives each link's preview picture one address, whatever
 * version, ending or query a visitor asks for, so the edge keeps one copy of it
 * and the cloud reads the picture once a minute. Any address but those of a
 * link's items, file and picture answers 404 here, because the cache takes
 * each other spelling, such as `%70review`, for a page of its own. The behavior
 * leads to the gateway, so the function refuses a step up too.
 */
export function mainAddressOnlyFunctionCode(opts: EdgeFunctionOptions): string {
  return `${refuseOwnAddresses(opts)}
${STEP_UP_SOURCE}
function handler(event) {
  var request = event.request;
  if (underDomain(request) || stepsUp(request.uri)) return NOT_FOUND;
  var m = request.uri.match(/^(\\/public-shares\\/[A-Za-z0-9_-]+\\/)(items|file\\/[^/]+|preview\\/[^/]+)$/);
  if (!m) return NOT_FOUND;
  if (m[2].indexOf("preview/") === 0) {
    request.uri = m[1] + "preview";
    request.querystring = {};
  }
  return request;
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
 * The `common-data/*` behavior's function (STA-118, then STA-95).
 *
 * Common data file URLs leave out the key's two-character shard:
 *   URL path: /common-data/<userId>/<category>/<hash>
 *   S3 key:   /common-data/<userId>/<category>/<hash[0:2]>/<hash>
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
export function commonDataFilePathFunctionCode(opts: EdgeFunctionOptions): string {
  return `${refuseOwnAddresses(opts)}
function handler(event) {
  var request = event.request;
  if (underDomain(request)) return NOT_FOUND;
  var m = request.uri.match(/^${COMMON_DATA_URL_PREFIX.replaceAll("/", "\\/")}([A-Za-z0-9_-]{1,64})\\/([a-z0-9]+)\\/([0-9a-f]{64})$/);
  if (m) {
    request.uri = "${COMMON_DATA_URL_PREFIX}" + m[1] + "/" + m[2] + "/" + m[3].substring(0, 2) + "/" + m[3];
  }
  return request;
}`;
}
