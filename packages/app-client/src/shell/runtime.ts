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
}

/** The parts of the worker's global scope the runtime uses. */
export interface ShellEnv {
  caches: CacheStorage;
  fetch: (request: Request) => Promise<Response>;
  scope: string;
}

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
  const url = decision === "shell" ? absolute(env, "/") : request.url.split(/[?#]/)[0]!;
  return lookup(env, config, url).then((hit) => hit ?? env.fetch(request));
}

/** Minimal service-worker event shapes, so the package keeps the DOM library alone. */
interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface FetchEventLike extends ExtendableEventLike {
  request: Request;
  respondWith(response: Promise<Response>): void;
}
export interface ShellWorkerScope {
  caches: CacheStorage;
  fetch: (request: Request) => Promise<Response>;
  registration: { scope: string };
  clients: { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

/** Bind the runtime to the worker's events. */
export function startShellWorker(self: ShellWorkerScope, config: ShellConfig): void {
  const env: ShellEnv = {
    caches: self.caches,
    fetch: (request) => self.fetch(request),
    scope: self.registration.scope,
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
    if (answer) fetchEvent.respondWith(answer);
  });
}
