/**
 * The shell service worker's runtime (STA-95): install, activate and fetch.
 *
 * `writeShellWorker` (`@starkeep/app-client/web`) writes the app's
 * `shell-worker.js` as one classic script: the build's constants
 * (`self.__starkeepShell`), then this runtime, built as an IIFE into
 * `dist/shell/runtime.js` by `entry.ts`. A classic script, because module
 * service workers arrived late in Firefox and Safari.
 *
 * Rules:
 *   - Install copies every listed file into `starkeep-shell:<appId>:<buildId>`,
 *     then skips waiting. A failed copy fails the install as a whole and
 *     deletes the half-filled cache, so the previous worker stays active.
 *   - Activate deletes every cache of this app but the current and the
 *     previous build, then claims the open pages. The previous build stays so
 *     an open page of that build still finds its lazy chunks. The `<appId>`
 *     prefix keeps one app's worker from deleting another app's caches on the
 *     shared origin.
 *   - Fetch answers `decide`'s `shell` and `precache` from the caches, newest
 *     build first, and leaves `pass` to the network without `respondWith`.
 *   - The worker never stores a network answer at run time, so a 403 or a
 *     redirect never replaces the shell.
 *   - After each navigation it answers, the worker asks the edge's address
 *     route in the background (F4). An address other than the worker's own
 *     origin retires the origin: the worker records the new address in
 *     `starkeep-retired:<appId>` and posts `starkeep-moved` to its pages,
 *     which reload (`registerShellWorker`). A page that loads meanwhile asks
 *     with `starkeep-moved?`, and hears `starkeep-moved` while the edge
 *     answers.
 *   - On a navigation in the retired state, the worker asks the route first,
 *     for two seconds. With no answer it serves the cached shell, so the old
 *     copy keeps working offline (APP-LIFE-313). With an answer it serves the
 *     moving page, which moves the waiting changes and the browser to the new
 *     address (`moving.ts`, APP-LIFE-293).
 */
import { decide, type ShellRoutes } from "./decide.js";

/** The constants `writeShellWorker` prepends to the runtime. */
export interface ShellConfig {
  appId: string;
  appName: string;
  buildId: string;
  /** App-relative paths of the files to keep; `/` is the root shell. */
  precache: string[];
  shellPaths: string[];
  staticPaths: string[];
  /** App-relative path of the moving page's script, inside the precache. */
  movingScript: string;
}

/** The parts of the worker's global scope the runtime uses. */
export interface ShellEnv {
  caches: CacheStorage;
  fetch: (request: Request) => Promise<Response>;
  scope: string;
  /**
   * Tell the open pages that the origin is retired, once the page that
   * `navigating` names, the navigation's new page, has replaced the page its
   * tab showed.
   */
  notifyMoved?: (navigating?: string) => Promise<void>;
  /** The address check still running after an earlier navigation, if any. */
  checking?: () => Promise<void>;
  /**
   * Path and query of the last page the worker answered. The worker keeps it
   * in memory, so a restarted worker knows none.
   */
  opened?: string;
}

/** Where the app lives now, as the edge's address route answers. */
export interface AppAddress {
  /** The origin, as `https://<host>`. */
  address: string;
  /** Seconds since the epoch when the old address's drain ends, or null. */
  drainUntil: number | null;
}

/** How long a navigation in the retired state waits for the address route. */
export const RETIRED_ASK_MS = 2_000;

/** How long the move's message waits for the navigation's new page. */
export const NEW_PAGE_WAIT_MS = 10_000;

export const CACHE_PREFIX = "starkeep-shell:";

export function cacheName(appId: string, buildId: string): string {
  return `${CACHE_PREFIX}${appId}:${buildId}`;
}

/** This app's caches, in creation order (`CacheStorage.keys()` keeps insertion order). */
async function appCaches(env: ShellEnv, appId: string): Promise<string[]> {
  const prefix = `${CACHE_PREFIX}${appId}:`;
  return (await env.caches.keys()).filter((name) => name.startsWith(prefix));
}

function absolute(env: ShellEnv, path: string): string {
  return new URL(path.replace(/^\/+/, ""), env.scope).href;
}

/**
 * Copy the listed files into this build's cache. `no-cache` revalidates each
 * file with the server, so a stale HTTP-cache copy of the shell never enters
 * the precache.
 */
export async function installShell(env: ShellEnv, config: ShellConfig): Promise<void> {
  const name = cacheName(config.appId, config.buildId);
  const cache = await env.caches.open(name);
  try {
    await cache.addAll(
      config.precache.map((path) => new Request(absolute(env, path), { cache: "no-cache" })),
    );
  } catch (err) {
    await env.caches.delete(name);
    throw err;
  }
}

/** Delete this app's caches but the current build's and the one created just before it. */
export async function activateShell(env: ShellEnv, config: ShellConfig): Promise<void> {
  const current = cacheName(config.appId, config.buildId);
  const names = await appCaches(env, config.appId);
  const others = names.filter((name) => name !== current);
  const previous = others[others.length - 1];
  await Promise.all(
    others.filter((name) => name !== previous).map((name) => env.caches.delete(name)),
  );
}

export function shellRoutes(env: ShellEnv, config: ShellConfig): ShellRoutes {
  return {
    scope: env.scope,
    shellPaths: config.shellPaths,
    staticPaths: config.staticPaths,
    precache: new Set(config.precache),
  };
}

/** Look a URL up in this app's caches, the current build first. */
async function lookup(env: ShellEnv, config: ShellConfig, url: string): Promise<Response | null> {
  const current = cacheName(config.appId, config.buildId);
  const names = await appCaches(env, config.appId);
  const order = [current, ...names.filter((name) => name !== current).reverse()];
  for (const name of order) {
    if (!names.includes(name)) continue;
    const hit = await (await env.caches.open(name)).match(url);
    if (hit) return hit;
  }
  return null;
}

const retiredCache = (appId: string) => `starkeep-retired:${appId}`;
const retiredKey = (env: ShellEnv) => absolute(env, "/_starkeep/retired");

/** The edge's answer for this app, or null without one: no network, a time limit, or no route. */
export async function askAddress(env: ShellEnv, timeoutMs: number): Promise<AppAddress | null> {
  try {
    const res = await env.fetch(
      new Request(absolute(env, "/_starkeep/address"), {
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );
    if (res.status !== 200) return null;
    const body = (await res.json()) as Partial<AppAddress>;
    if (typeof body.address !== "string") return null;
    const until = typeof body.drainUntil === "number" ? body.drainUntil : null;
    return { address: new URL(body.address).origin, drainUntil: until };
  } catch {
    return null;
  }
}

/** The address this origin retired to, or null while the app lives here. */
export async function retiredTo(env: ShellEnv, config: ShellConfig): Promise<AppAddress | null> {
  if (!(await env.caches.has(retiredCache(config.appId)))) return null;
  const hit = await (await env.caches.open(retiredCache(config.appId))).match(retiredKey(env));
  return hit ? ((await hit.json()) as AppAddress) : null;
}

async function retire(env: ShellEnv, config: ShellConfig, to: AppAddress | null): Promise<void> {
  if (!to) {
    await env.caches.delete(retiredCache(config.appId));
    return;
  }
  const cache = await env.caches.open(retiredCache(config.appId));
  await cache.put(retiredKey(env), new Response(JSON.stringify(to)));
}

/**
 * After a navigation the worker answered: ask where the app lives, and retire
 * this origin when the answer names another one. `navigating` is the
 * navigation's new page (`resultingClientId`).
 */
export async function checkMoved(
  env: ShellEnv,
  config: ShellConfig,
  navigating?: string,
): Promise<void> {
  if (await retiredTo(env, config)) return;
  const at = await askAddress(env, 10_000);
  if (!at || at.address === new URL(env.scope).origin) return;
  await retire(env, config, at);
  await env.notifyMoved?.(navigating);
}

/**
 * Whether a page of this retired origin should reload to get the moving page:
 * the edge answers now, with another origin. A page loaded with no network
 * gets the shell and must not reload, or it would reload forever.
 */
export async function stillMoved(env: ShellEnv, config: ShellConfig): Promise<boolean> {
  if (!(await retiredTo(env, config))) return false;
  const at = await askAddress(env, RETIRED_ASK_MS);
  return at !== null && at.address !== new URL(env.scope).origin;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The page that moves the waiting changes and the browser to `to`. It returns
 * to `page`, a path and query, or without one to the address it is served at.
 */
export function movingPage(
  env: ShellEnv,
  config: ShellConfig,
  to: AppAddress,
  page?: string,
): Response {
  const name = escapeHtml(config.appName);
  const data = JSON.stringify({
    appId: config.appId,
    scope: env.scope,
    address: to.address,
    drainUntil: to.drainUntil,
    page,
  }).replace(/</g, "\\u003c");
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${name}</title></head>
<body>
<main>
<h1 id="moving">Moving ${name} to its new address</h1>
<p id="problem" hidden></p>
<button id="retry" type="button" hidden></button>
</main>
<script type="application/json" id="starkeep-moving">${data}</script>
<script src="${escapeHtml(absolute(env, config.movingScript))}"></script>
</body></html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * The shell, or in the retired state the moving page when the edge answers.
 * `signIn` waits up to two seconds for the address check that the last
 * navigation started: a page that the first visit after a move loaded can
 * leave for the sign-in page before that check has recorded the move. The
 * moving page then returns to that page, which the member opened, instead of
 * the sign-in page (STA-294). Any other navigation answers at once; a page it
 * loads before the check ends reloads when the check records the move.
 */
async function navigation(
  env: ShellEnv,
  config: ShellConfig,
  shell: () => Promise<Response>,
  signIn = false,
): Promise<Response> {
  const page = signIn ? env.opened : undefined;
  if (signIn) {
    await Promise.race([
      env.checking?.().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, RETIRED_ASK_MS)),
    ]);
  }
  if (!(await retiredTo(env, config))) return shell();
  const at = await askAddress(env, RETIRED_ASK_MS);
  if (!at) return shell();
  if (at.address === new URL(env.scope).origin) {
    // The app moved back here.
    await retire(env, config, null);
    return shell();
  }
  await retire(env, config, at);
  return movingPage(env, config, at, page);
}

/**
 * The worker's answer to a request, or `null` to leave it to the network.
 * A cache miss for a listed file falls back to the network without storing
 * the answer.
 */
export function respond(
  env: ShellEnv,
  config: ShellConfig,
  routes: ShellRoutes,
  request: Request,
): Promise<Response> | null {
  const decision = decide(routes, request);
  if (decision === "pass") return null;
  if (decision === "sign-in") return navigation(env, config, () => env.fetch(request), true);
  if (decision === "shell") {
    const { pathname, search } = new URL(request.url);
    env.opened = pathname + search;
    const shell = () =>
      lookup(env, config, absolute(env, "/")).then((hit) => hit ?? env.fetch(request));
    return navigation(env, config, shell);
  }
  const url = request.url.split(/[?#]/)[0]!;
  return lookup(env, config, url).then((hit) => hit ?? env.fetch(request));
}

/** Minimal service-worker event shapes, so the package keeps the DOM library alone. */
interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface MessageEventLike extends ExtendableEventLike {
  data: unknown;
  source: { postMessage(message: unknown): void } | null;
}
interface FetchEventLike extends ExtendableEventLike {
  request: Request;
  /** The page a navigation creates; empty or missing in an engine without it. */
  resultingClientId?: string;
  respondWith(response: Promise<Response>): void;
}
export interface ShellWorkerScope {
  caches: CacheStorage;
  fetch: (request: Request) => Promise<Response>;
  registration: { scope: string };
  clients: {
    claim(): Promise<void>;
    matchAll(options: {
      type: "window";
    }): Promise<{ id: string; postMessage(message: unknown): void }[]>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

/**
 * The open pages, once the page `id` names is among them, which means its tab
 * no longer shows the page before it; or the open pages when the wait ends, as
 * after a navigation the member stopped. `matchAll` lists a page only once it
 * runs, in all three engines, while WebKit's `clients.get` answers a page that
 * is still loading.
 */
async function newPage(
  self: ShellWorkerScope,
  id: string,
): Promise<{ postMessage(message: unknown): void }[]> {
  const until = Date.now() + NEW_PAGE_WAIT_MS;
  for (;;) {
    const pages = await self.clients.matchAll({ type: "window" });
    if (pages.some((page) => page.id === id) || Date.now() >= until) return pages;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Bind the runtime to the worker's events. */
export function startShellWorker(self: ShellWorkerScope, config: ShellConfig): void {
  const env: ShellEnv = {
    caches: self.caches,
    fetch: (request) => self.fetch(request),
    scope: self.registration.scope,
    notifyMoved: async (navigating) => {
      // The tab whose navigation found the move shows the page it leaves
      // until the new page arrives. That page must not hear the message: its
      // reload would replace the navigation, and the member would land on the
      // page they left (STA-294). The new page asks itself once it listens.
      const pages = navigating
        ? await newPage(self, navigating)
        : await self.clients.matchAll({ type: "window" });
      for (const client of pages) client.postMessage({ type: "starkeep-moved" });
    },
  };
  const routes = shellRoutes(env, config);
  self.addEventListener("install", (event) => {
    (event as ExtendableEventLike).waitUntil(
      installShell(env, config).then(() => self.skipWaiting()),
    );
  });
  self.addEventListener("activate", (event) => {
    (event as ExtendableEventLike).waitUntil(
      activateShell(env, config).then(() => self.clients.claim()),
    );
  });
  self.addEventListener("fetch", (event) => {
    const fetchEvent = event as FetchEventLike;
    const answer = respond(env, config, routes, fetchEvent.request);
    if (!answer) return;
    fetchEvent.respondWith(answer);
    if (fetchEvent.request.mode === "navigate") {
      const check = checkMoved(env, config, fetchEvent.resultingClientId || undefined);
      env.checking = () => check;
      fetchEvent.waitUntil(check);
    }
  });
  // A page that loaded while the check above ran never heard its message,
  // so each page asks once it listens (`registerShellWorker`).
  self.addEventListener("message", (event) => {
    const message = event as MessageEventLike;
    if ((message.data as { type?: unknown } | null)?.type !== "starkeep-moved?") return;
    message.waitUntil(
      stillMoved(env, config).then((moved) => {
        if (moved) message.source?.postMessage({ type: "starkeep-moved" });
      }),
    );
  });
}
