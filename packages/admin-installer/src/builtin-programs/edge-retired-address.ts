// The edge's rules for an app that moved between addresses (STA-95, F4), as
// source text that `edge-functions.ts` adds to its store prelude. See the
// "Moved apps" section of that module's comment for the reasoning.
//
// The text uses the prelude's `kvs`, `DOMAIN`, `ownAddress`, `ownApp`,
// `sharedApp`, `header` and `notFound`, and carries no comments, because
// CloudFront caps a function at 10 KB.

/** The KeyValueStore key that holds the time `appId` last moved, in seconds since the epoch. */
export function movedKey(appId: string): string {
  return `moved:${appId}`;
}

/** How long after a move the old address's copy may still send its changes: 30 days. */
export const DRAIN_WINDOW_SECONDS = 30 * 24 * 60 * 60;

/** The path of the address route under an app's mount. */
export const ADDRESS_ROUTE = "/_starkeep/address";

/**
 * Five functions:
 *
 * - `drainUntil(appId)`: the end of the window after the app's last move, or
 *   null with no move or a store read that throws.
 * - `draining(appId)`: whether the window is open now.
 * - `signsInToDrain(request, appId)`: whether `request` is a sign-in route an
 *   old own address passes inside the window (F12).
 * - `drains(request, appId, rest)`: whether `request`, to `rest` under the
 *   app's mount, is one of the drain's two requests inside the window. A
 *   store read that throws grants nothing.
 * - `addressOf(host, appId)`: the address route's answer on `host`, or 404 on
 *   another app's own address.
 */
export function retiredAddressSource(): string {
  return `async function drainUntil(appId) {
  var t;
  try {
    t = await kvs.get("moved:" + appId);
  } catch (e) {
    return null;
  }
  t = parseInt(t, 10);
  return t > 0 ? t + ${DRAIN_WINDOW_SECONDS} : null;
}
async function draining(appId) {
  var until = await drainUntil(appId);
  return until !== null && Date.now() / 1000 < until;
}
async function drains(request, appId, rest) {
  if (request.method !== "POST") return false;
  if (rest !== "/api/session/browser-key" && (rest !== "/sync/exchange" || !header(request, "x-starkeep-browser-key-id"))) return false;
  return draining(appId);
}
async function signsInToDrain(request, appId) {
  var uri = request.uri;
  return request.method === "GET" && (uri === "/auth/start" || uri === "/auth/complete") && draining(appId);
}
async function addressOf(host, appId) {
  try {
    appId = decodeURIComponent(appId);
  } catch (e) {
    return notFound();
  }
  var own = await ownApp(host);
  var at;
  if (own === undefined) at = (await ownAddress(appId)) || host;
  else if (own === appId) at = host;
  else if (own === null && (await sharedApp(host)) === appId) at = DOMAIN;
  else return notFound();
  var until = await drainUntil(appId);
  return {
    statusCode: 200,
    statusDescription: "OK",
    headers: { "content-type": { value: "application/json" }, "cache-control": { value: "no-store" } },
    body: { encoding: "text", data: JSON.stringify({ address: "https://" + at, drainUntil: until }) },
  };
}
`;
}
