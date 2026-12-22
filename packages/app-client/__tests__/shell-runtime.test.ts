/**
 * The shell service worker's routing rule and its install, activate and fetch
 * steps (STA-95), against a fake Cache Storage.
 */
import { describe, expect, it, vi } from "vitest";
import { decide, type ShellRoutes } from "../src/shell/decide.js";
import {
  activateShell,
  cacheName,
  checkMoved,
  installShell,
  NEW_PAGE_WAIT_MS,
  stillMoved,
  respond,
  retiredTo,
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
      put: async (url: string, response: Response) => void store.set(url, response),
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
    movingScript: "/_immutable/starkeep-moving-0123.js",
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

  it("answers the app's sign-in page itself, so a retired origin can answer it with the moving page", () => {
    expect(decide(routes, nav("sign-in"))).toBe("sign-in");
    expect(decide(routes, sub("sign-in"))).toBe("pass");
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
  });

  it("fetches the sign-in page from the network on an origin the app did not leave", async () => {
    const { env, config } = setup();
    const answer = respond(env, config, shellRoutes(env, config), request("sign-in", "navigate"));
    expect(await (await answer!).text()).toBe(`network ${SCOPE}sign-in`);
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
        clients: { claim, matchAll: async () => [] },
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
        waitUntil: (p: Promise<unknown>) => waited.push(p),
      }) as never;
    listeners.get("fetch")!(fetchEvent("", "navigate"));
    listeners.get("fetch")!(fetchEvent("api/rows/notes", "cors"));
    expect(answered).toHaveLength(1);
    expect(await (await answered[0]!).text()).toBe(`body of ${SCOPE}`);
  });
});

// F4: an app that moved to another address while this origin kept its pages.
describe("a retired origin", () => {
  const ADDRESS = `${SCOPE}_starkeep/address`;
  const NEW = "https://dice.cloud.test";

  /** A worker whose network answers the address route with `answer`, or fails. */
  function moved(answer: unknown) {
    const { caches, env, config } = setup();
    caches.put(cacheName("fixture", "b2"), SCOPE, "shell b2");
    const asked: string[] = [];
    const notifyMoved = vi.fn(async () => {});
    const fetch = vi.fn(async (request: Request) => {
      asked.push(request.url);
      if (request.url !== ADDRESS || answer === null) throw new TypeError("offline");
      return Response.json(answer);
    });
    const e: ShellEnv = { ...env, fetch, notifyMoved };
    return { caches, env: e, config, asked, notifyMoved };
  }
  const navigate = (path = "notes/7?tab=2") =>
    ({ url: `${SCOPE}${path}`, method: "GET", mode: "navigate" }) as Request;

  it("records the new address after a navigation and tells the pages, when the edge names another origin (APP-LIFE-316)", async () => {
    const { env, config, notifyMoved } = moved({ address: NEW, drainUntil: 1_900_000_000 });
    await checkMoved(env, config);
    expect(await retiredTo(env, config)).toEqual({ address: NEW, drainUntil: 1_900_000_000 });
    expect(notifyMoved).toHaveBeenCalledTimes(1);
  });

  it("records nothing when the edge names this origin, or does not answer", async () => {
    for (const answer of [{ address: "https://cloud.test", drainUntil: null }, null]) {
      const { env, config, notifyMoved } = moved(answer);
      await checkMoved(env, config);
      expect(await retiredTo(env, config)).toBeNull();
      expect(notifyMoved).not.toHaveBeenCalled();
    }
  });

  type Page = { id: string; postMessage(message: unknown): void };
  const page = (id: string, heard: string[], name: string): Page => ({
    id,
    postMessage: () => heard.push(name),
  });

  /**
   * A worker whose edge names another origin, with `pages()` as its open
   * pages, after a navigation whose new page is `new-page`. `done` settles
   * with the check that navigation started.
   */
  function navigatedWorker(pages: () => Page[]) {
    const { caches, env, config } = setup();
    caches.put(cacheName("fixture", "b2"), SCOPE, "shell b2");
    const listeners = new Map<string, (event: Event) => void>();
    startShellWorker(
      {
        caches: env.caches,
        fetch: async (request) =>
          request.url === ADDRESS
            ? Response.json({ address: NEW, drainUntil: 1_900_000_000 })
            : new Response("network"),
        registration: { scope: SCOPE },
        clients: { claim: async () => {}, matchAll: async () => pages() },
        skipWaiting: async () => {},
        addEventListener: (type, listener) => listeners.set(type, listener),
      },
      config,
    );
    const waited: Promise<unknown>[] = [];
    listeners.get("fetch")!({
      request: navigate(),
      resultingClientId: "new-page",
      respondWith: () => {},
      waitUntil: (p: Promise<unknown>) => waited.push(p),
    } as never);
    return { env, config, done: () => Promise.all(waited) };
  }

  it("tells the pages of the move only once the navigation's new page exists, so the page it replaces never reloads (STA-294)", async () => {
    let arrived = false;
    const heard: string[] = [];
    // The page the navigation replaces, until the new page runs.
    const { env, config, done } = navigatedWorker(() => [
      arrived ? page("new-page", heard, "new page") : page("old-page", heard, "page it replaces"),
    ]);

    await vi.waitFor(async () => expect(await retiredTo(env, config)).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(heard).toEqual([]);
    arrived = true;
    await done();
    expect(heard).toEqual(["new page"]);
  });

  it("tells the app's other tabs of the move too, once the navigation's new page exists (STA-294)", async () => {
    let arrived = false;
    const heard: string[] = [];
    const other = page("other-tab", heard, "other tab");
    const { env, config, done } = navigatedWorker(() => [
      other,
      arrived ? page("new-page", heard, "new page") : page("old-page", heard, "page it replaces"),
    ]);

    await vi.waitFor(async () => expect(await retiredTo(env, config)).not.toBeNull());
    arrived = true;
    await done();
    expect(heard).toEqual(["other tab", "new page"]);
  });

  it("tells the open pages after ten seconds when the navigation's new page never runs, as after the member stopped it (STA-294)", async () => {
    vi.useFakeTimers();
    try {
      const heard: string[] = [];
      const { env, config, done } = navigatedWorker(() => [
        page("old-page", heard, "page the member stayed on"),
      ]);
      await vi.waitFor(async () => expect(await retiredTo(env, config)).not.toBeNull());

      await vi.advanceTimersByTimeAsync(NEW_PAGE_WAIT_MS - 200);
      expect(heard).toEqual([]);
      await vi.advanceTimersByTimeAsync(400);
      await done();
      expect(heard).toEqual(["page the member stayed on"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers the sign-in page with the moving page once the check the last navigation started has recorded the move (APP-LIFE-315)", async () => {
    const { env, config } = moved({ address: NEW, drainUntil: 1_900_000_000 });
    const check = checkMoved(env, config);
    env.checking = () => check;
    const res = await respond(env, config, shellRoutes(env, config), navigate("sign-in"))!;
    expect(await res.text()).toContain('"address":"https://dice.cloud.test"');
  });

  /** The page that the moving page in `res` returns to, by its data. */
  const returnsTo = async (res: Response) => {
    const data = /id="starkeep-moving">(.*?)<\/script>/.exec(await res.text())![1]!;
    return (JSON.parse(data) as { page?: string }).page;
  };

  it("names the page the member opened to the moving page it serves at the sign-in page (APP-LIFE-315, APP-LIFE-500)", async () => {
    const { env, config } = moved({ address: NEW, drainUntil: 1_900_000_000 });
    const routes = shellRoutes(env, config);
    await respond(env, config, routes, navigate("notes/6"));
    await respond(env, config, routes, navigate("notes/7?tab=2"));
    env.checking = () => checkMoved(env, config);
    const res = await respond(env, config, routes, navigate("sign-in"))!;
    expect(await returnsTo(res)).toBe("/apps/fixture/notes/7?tab=2");
  });

  it("names no page to the moving page after a restart, which forgets the opened page", async () => {
    const { env, config } = moved({ address: NEW, drainUntil: 1_900_000_000 });
    await checkMoved(env, config);
    const res = await respond(env, config, shellRoutes(env, config), navigate("sign-in"))!;
    expect(await returnsTo(res)).toBeUndefined();
  });

  it("serves the shell at once while the last navigation's check still waits on a slow network", async () => {
    vi.useFakeTimers();
    try {
      const { env, config } = moved(null);
      // A check the edge never answers, as on a network that drops packets.
      env.checking = () => new Promise<void>(() => {});
      let answered = false;
      const answer = respond(env, config, shellRoutes(env, config), navigate())!.then((res) => {
        answered = true;
        return res;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(answered).toBe(true);
      expect(await (await answer).text()).toBe("shell b2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("serves the moving page on a navigation once the edge answers (APP-LIFE-293)", async () => {
    const { env, config } = moved({ address: NEW, drainUntil: 1_900_000_000 });
    await checkMoved(env, config);
    const res = await respond(env, config, shellRoutes(env, config), navigate())!;
    const html = await res.text();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(html).toContain("<title>Fixture</title>");
    expect(html).toContain("Moving Fixture to its new address");
    expect(html).toContain(`<script src="${SCOPE}_immutable/starkeep-moving-0123.js"></script>`);
    expect(html).toContain(
      JSON.stringify({ appId: "fixture", scope: SCOPE, address: NEW, drainUntil: 1_900_000_000 }),
    );
  });

  it("serves the cached shell on a navigation with no network, so the old copy keeps working (APP-LIFE-313)", async () => {
    const { caches, env, config } = moved({ address: NEW, drainUntil: 1 });
    await checkMoved(env, config);
    const offline = { ...env, fetch: vi.fn(async () => Promise.reject(new TypeError("offline"))) };
    const res = await respond(offline, config, shellRoutes(offline, config), navigate())!;
    expect(await res.text()).toBe("shell b2");
    expect(caches.stores.has("starkeep-retired:fixture")).toBe(true);
  });

  it("returns to the shell when the app moved back to this origin", async () => {
    const { env, config } = moved({ address: NEW, drainUntil: 1 });
    await checkMoved(env, config);
    const back = {
      ...env,
      fetch: vi.fn(async () => Response.json({ address: "https://cloud.test/", drainUntil: null })),
    };
    const res = await respond(back, config, shellRoutes(back, config), navigate())!;
    expect(await res.text()).toBe("shell b2");
    expect(await retiredTo(back, config)).toBeNull();
  });

  it("tells a page that asks to reload only while the edge names another origin, so an offline page never loops", async () => {
    const { env, config } = moved({ address: NEW, drainUntil: 1 });
    expect(await stillMoved(env, config)).toBe(false);
    await checkMoved(env, config);
    expect(await stillMoved(env, config)).toBe(true);
    const offline = { ...env, fetch: vi.fn(async () => Promise.reject(new TypeError("offline"))) };
    expect(await stillMoved(offline, config)).toBe(false);
  });

  it("keeps the retired state through an activation, which deletes only build caches", async () => {
    const { caches, env, config } = moved({ address: NEW, drainUntil: 1 });
    await checkMoved(env, config);
    await activateShell(env, config);
    expect(caches.stores.has("starkeep-retired:fixture")).toBe(true);
  });

  it("escapes the app's name and the data it puts in the page", async () => {
    const { env, config } = moved({ address: NEW, drainUntil: null });
    await checkMoved(env, config);
    const named = { ...config, appName: '<img src=x onerror="1">' };
    const html = await (await respond(env, named, shellRoutes(env, named), navigate())!).text();
    expect(html).not.toContain("<img");
  });
});
