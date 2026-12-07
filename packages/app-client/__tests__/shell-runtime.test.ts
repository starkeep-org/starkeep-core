/**
 * The shell service worker's routing rule and its install, activate and fetch
 * steps (STA-95), against a fake Cache Storage.
 */
import { describe, expect, it, vi } from "vitest";
import { decide, type ShellRoutes } from "../src/shell/decide.js";
import {
  activateShell,
  cacheName,
  installShell,
  respond,
  shellRoutes,
  startShellWorker,
  type ShellConfig,
  type ShellEnv,
} from "../src/shell/runtime.js";

const SCOPE = "https://cloud.test/apps/fixture/";

/** A Cache Storage in memory, keeping insertion order as the spec does. */
class FakeCaches {
  stores = new Map<string, Map<string, Response>>();
  failOn: string | null = null;
  fetched: string[] = [];

  keys = async () => [...this.stores.keys()];
  delete = async (name: string) => this.stores.delete(name);
  has = async (name: string) => this.stores.has(name);
  open = async (name: string) => {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    const store = this.stores.get(name)!;
    return {
      match: async (url: string) => store.get(url)?.clone(),
      addAll: async (requests: Request[]) => {
        const answers: [string, Response][] = [];
        for (const request of requests) {
          this.fetched.push(`${request.url} ${request.cache}`);
          if (this.failOn && request.url.endsWith(this.failOn)) throw new TypeError("network");
          answers.push([request.url, new Response(`body of ${request.url}`)]);
        }
        for (const [url, response] of answers) store.set(url, response);
      },
    };
  };
  put(name: string, url: string, body: string): void {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    this.stores.get(name)!.set(url, new Response(body));
  }
}

function setup(buildId = "b2") {
  const caches = new FakeCaches();
  const network = vi.fn(async (request: Request) => new Response(`network ${request.url}`));
  const env: ShellEnv = {
    caches: caches as unknown as CacheStorage,
    fetch: network,
    scope: SCOPE,
  };
  const config: ShellConfig = {
    appId: "fixture",
    appName: "Fixture",
    buildId,
    precache: ["/", "/_immutable/app-1.js", "/_static/site.css", "/about.html"],
    shellPaths: ["/", "/notes/*"],
    staticPaths: ["/_immutable/*", "/_static/*", "/about.html", "/maps/*"],
  };
  return { caches, network, env, config };
}

const routes: ShellRoutes = {
  scope: SCOPE,
  shellPaths: ["/*"],
  staticPaths: ["/_immutable/*", "/about.html", "/debug.map"],
  precache: new Set(["/", "/_immutable/app-1.js", "/about.html"]),
};
const nav = (path: string) => ({ url: `${SCOPE}${path}`, method: "GET", mode: "navigate" });
const sub = (path: string) => ({ url: `${SCOPE}${path}`, method: "GET", mode: "cors" });

describe("decide", () => {
  it("answers the scope root and a client route with the shell", () => {
    expect(decide(routes, nav(""))).toBe("shell");
    expect(decide(routes, { ...nav(""), url: "https://cloud.test/apps/fixture" })).toBe("shell");
    expect(decide(routes, nav("notes/1?tab=2"))).toBe("shell");
  });

  it("answers a precached file from the cache, for a navigation and a subresource", () => {
    expect(decide(routes, sub("_immutable/app-1.js"))).toBe("precache");
    expect(decide(routes, sub("_immutable/app-1.js?v=1"))).toBe("precache");
    // CLOUD-RUN-056: a real file over a client route at the same path wins.
    expect(decide(routes, nav("about.html"))).toBe("precache");
  });

  it("passes a static file the build did not list, as the server answers it from disk", () => {
    expect(decide(routes, nav("debug.map"))).toBe("pass");
    expect(decide(routes, sub("_immutable/other.js"))).toBe("pass");
  });

  it("passes the platform's paths even under a catch-all client route", () => {
    for (const path of [
      "sign-in",
      "auth/start?app=fixture",
      "auth/complete",
      "api/session/probe",
      "sync/exchange",
      "_starkeep/address",
      "starkeep-runtime-config",
      "shell-worker.js",
    ]) {
      expect(decide(routes, nav(path)), path).toBe("pass");
    }
  });

  it("passes data calls, other methods, other origins and paths outside the scope", () => {
    expect(decide(routes, sub("api/rows/notes"))).toBe("pass");
    expect(decide(routes, sub(""))).toBe("pass");
    expect(decide(routes, { ...nav(""), method: "POST" })).toBe("pass");
    expect(decide(routes, { ...nav(""), url: "https://other.test/apps/fixture/" })).toBe("pass");
    expect(decide(routes, { ...nav(""), url: "https://cloud.test/apps/fixture2/" })).toBe("pass");
    expect(decide(routes, { ...nav(""), url: "https://cloud.test/apps/other/" })).toBe("pass");
  });

  it("passes a navigation the app's client routes do not cover", () => {
    const narrow = { ...routes, shellPaths: ["/", "/notes/*"] };
    expect(decide(narrow, nav("notes/1"))).toBe("shell");
    expect(decide(narrow, nav("reports"))).toBe("pass");
  });
});

describe("install", () => {
  it("copies every listed file into the build's cache, revalidating each with the server", async () => {
    const { caches, env, config } = setup();
    await installShell(env, config);
    expect([...caches.stores.keys()]).toEqual([cacheName("fixture", "b2")]);
    expect(caches.fetched).toEqual([
      `${SCOPE} no-cache`,
      `${SCOPE}_immutable/app-1.js no-cache`,
      `${SCOPE}_static/site.css no-cache`,
      `${SCOPE}about.html no-cache`,
    ]);
  });

  it("fails as a whole when one file fails, deletes its cache and leaves the previous build's cache", async () => {
    const { caches, env, config } = setup();
    caches.put(cacheName("fixture", "b1"), SCOPE, "old shell");
    caches.failOn = "site.css";
    await expect(installShell(env, config)).rejects.toThrow("network");
    expect([...caches.stores.keys()]).toEqual([cacheName("fixture", "b1")]);
  });
});

describe("activate", () => {
  it("keeps the current and the previous build of this app, and never touches another app's caches", async () => {
    const { caches, env, config } = setup("b3");
    for (const name of [
      cacheName("fixture", "b1"),
      cacheName("other", "x1"),
      cacheName("fixture", "b2"),
      "app-owned-cache",
      cacheName("fixture", "b3"),
    ]) {
      caches.put(name, SCOPE, name);
    }
    await activateShell(env, config);
    expect([...caches.stores.keys()]).toEqual([
      cacheName("other", "x1"),
      cacheName("fixture", "b2"),
      "app-owned-cache",
      cacheName("fixture", "b3"),
    ]);
  });

  it("keeps a first build's cache alone", async () => {
    const { caches, env, config } = setup("b1");
    caches.put(cacheName("fixture", "b1"), SCOPE, "shell");
    await activateShell(env, config);
    expect([...caches.stores.keys()]).toEqual([cacheName("fixture", "b1")]);
  });
});

describe("fetch", () => {
  const request = (path: string, mode: RequestMode = "cors") =>
    ({ url: `${SCOPE}${path}`, method: "GET", mode }) as Request;

  it("answers a client-route navigation with the cached root shell, without the network", async () => {
    const { caches, network, env, config } = setup();
    caches.put(cacheName("fixture", "b2"), SCOPE, "shell b2");
    const answer = respond(env, config, shellRoutes(env, config), request("notes/7", "navigate"));
    expect(await (await answer!).text()).toBe("shell b2");
    expect(network).not.toHaveBeenCalled();
  });

  it("finds a lazy chunk of the previous build for a page that build opened", async () => {
    const { caches, env, config } = setup();
    caches.put(cacheName("fixture", "b1"), `${SCOPE}_immutable/app-1.js`, "chunk b1");
    caches.put(cacheName("fixture", "b2"), SCOPE, "shell b2");
    const answer = respond(env, config, shellRoutes(env, config), request("_immutable/app-1.js"));
    expect(await (await answer!).text()).toBe("chunk b1");
  });

  it("falls back to the network on a miss and stores nothing", async () => {
    const { caches, network, env, config } = setup();
    const answer = respond(env, config, shellRoutes(env, config), request("_static/site.css"));
    expect(await (await answer!).text()).toBe(`network ${SCOPE}_static/site.css`);
    expect(network).toHaveBeenCalledTimes(1);
    expect(caches.stores.size).toBe(0);
  });

  it("leaves a data call to the network without answering it", () => {
    const { env, config } = setup();
    expect(respond(env, config, shellRoutes(env, config), request("api/rows/notes"))).toBeNull();
    expect(
      respond(env, config, shellRoutes(env, config), request("sign-in", "navigate")),
    ).toBeNull();
  });
});

describe("startShellWorker", () => {
  it("installs then skips waiting, activates then claims the pages, and answers only what it decides to", async () => {
    const { caches, env, config } = setup();
    const listeners = new Map<string, (event: Event) => void>();
    const skipWaiting = vi.fn(async () => {});
    const claim = vi.fn(async () => {});
    startShellWorker(
      {
        caches: env.caches,
        fetch: env.fetch,
        registration: { scope: SCOPE },
        clients: { claim },
        skipWaiting,
        addEventListener: (type, listener) => listeners.set(type, listener),
      },
      config,
    );
    const waited: Promise<unknown>[] = [];
    const extendable = () => ({ waitUntil: (p: Promise<unknown>) => waited.push(p) }) as never;

    listeners.get("install")!(extendable());
    await Promise.all(waited);
    expect(skipWaiting).toHaveBeenCalledTimes(1);
    expect(caches.stores.has(cacheName("fixture", "b2"))).toBe(true);

    listeners.get("activate")!(extendable());
    await Promise.all(waited);
    expect(claim).toHaveBeenCalledTimes(1);

    const answered: Promise<Response>[] = [];
    const fetchEvent = (path: string, mode: string) =>
      ({
        request: { url: `${SCOPE}${path}`, method: "GET", mode },
        respondWith: (r: Promise<Response>) => answered.push(r),
      }) as never;
    listeners.get("fetch")!(fetchEvent("", "navigate"));
    listeners.get("fetch")!(fetchEvent("api/rows/notes", "cors"));
    expect(answered).toHaveLength(1);
    expect(await (await answered[0]!).text()).toBe(`body of ${SCOPE}`);
  });
});
