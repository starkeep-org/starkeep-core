/**
 * The shell service worker's routing rule (STA-95): which requests the worker
 * answers from its cache and which it leaves to the network.
 *
 * The worker answers only what it can answer correctly with no network: the
 * app's root shell for a client-route navigation, and the files the build
 * listed for the precache. Everything else passes to the network untouched, so
 * the edge sees a real navigation (`Sec-Fetch-Dest: document`) and its
 * signed-out redirect still works there. A worker's own re-fetch of a
 * navigation reaches the edge as `Sec-Fetch-Dest: empty` in all three engines.
 * The app's `/sign-in` page is the one exception: the worker answers it, from
 * the network, so that on a retired origin the moving page can answer it
 * instead (F12). The edge passes `/sign-in` whatever the destination, and
 * forwards a moved app's sign-in from the page's `/auth/start` link.
 *
 * Pure, so it runs in a unit test without a service worker.
 */
import { coveredByAny } from "../path-match.js";

/**
 * `shell`: the cached root shell. `precache`: the cached file. `sign-in`: the
 * network, or the moving page on a retired origin. `pass`: no `respondWith`.
 */
export type ShellDecision = "shell" | "precache" | "sign-in" | "pass";

/**
 * The platform's own paths, which reach the network whatever the app's client
 * routes say: the sign-in page and its routes, the session routes, the sync
 * exchange, the platform's reserved prefix (the address route among it) and
 * the runtime config. An app that declares `/*` as a client route still signs
 * in through the network.
 */
export const PLATFORM_NETWORK_PATHS: readonly string[] = [
  "/sign-in",
  "/auth/*",
  "/api/session/*",
  "/sync/*",
  "/_starkeep/*",
  "/starkeep-runtime-config",
  "/shell-worker.js",
];

export interface ShellRoutes {
  /** The worker's scope, as `registration.scope` gives it: an absolute URL ending in `/`. */
  scope: string;
  /** The app's client routes, in the `publicPaths` spelling (`createWebAppHandler`'s `shellPaths`). */
  shellPaths: readonly string[];
  /** The app's static paths, in the same spelling (`createWebAppHandler`'s `staticPaths`). */
  staticPaths: readonly string[];
  /** App-relative paths of the precached files (`/_immutable/a.js`); the root shell is `/`. */
  precache: ReadonlySet<string>;
}

/**
 * The path under the scope, with a leading `/`, or `null` for a URL outside
 * the scope or on another origin.
 */
export function appPath(scope: string, url: string): string | null {
  const scopeUrl = new URL(scope);
  const target = new URL(url);
  if (target.origin !== scopeUrl.origin) return null;
  const base = scopeUrl.pathname.endsWith("/") ? scopeUrl.pathname : `${scopeUrl.pathname}/`;
  if (target.pathname === base.slice(0, -1)) return "/";
  if (!target.pathname.startsWith(base)) return null;
  return `/${target.pathname.slice(base.length)}`;
}

/**
 * Decide how the worker answers a request.
 *
 * The order follows the server's static responder: a precached file wins over
 * a client route at the same path (CLOUD-RUN-056's `/about.html`), and a static
 * path the build did not list passes, as the server would answer it from disk.
 */
export function decide(
  routes: ShellRoutes,
  request: { url: string; method: string; mode: string },
): ShellDecision {
  if (request.method !== "GET") return "pass";
  const path = appPath(routes.scope, request.url);
  if (path === null) return "pass";
  const navigation = request.mode === "navigate";
  if (path !== "/" && routes.precache.has(path)) return "precache";
  if (!navigation) return "pass";
  // The app's sign-in page is where a page goes when the session ended: on a
  // retired origin the moving page answers it instead (F12).
  if (path === "/sign-in") return "sign-in";
  if (coveredByAny([...PLATFORM_NETWORK_PATHS], path)) return "pass";
  if (path !== "/" && coveredByAny([...routes.staticPaths], path)) return "pass";
  if (path === "/" || coveredByAny([...routes.shellPaths], path)) return "shell";
  return "pass";
}
