/**
 * The fixture app's server for the shell worker's Playwright tests (STA-95):
 * the platform's static responder for the fixture's build under
 * `/apps/dice/`, a sign-in page, and a proxy to the stand-in cloud
 * (`../browser/global-setup.ts`) for every other path.
 *
 * The server answers on two origins, `127.0.0.1` and `localhost` on the same
 * port, so a test can move the app between them (F4). It answers the edge's
 * address route itself with what `setAddress` names, and 404 without a move.
 *
 * `setDown(true)` drops every connection, as a stopped server does. Firefox
 * keeps a service worker's own fetches online under Playwright's
 * `setOffline` (the step 13 probe, contingency C7), so the tests cut the
 * network here as well.
 */
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createStaticResponder, type StaticResponder } from "../../src/static.js";
import { stripBasePath } from "../../src/web.js";
import { SHELL_PATHS, STATIC_PATHS } from "./build-fixture.js";

export const BASE_PATH = "/apps/dice";

const SIGN_IN_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Sign in</title></head>
<body>
  <h1>Sign in</h1>
  <button id="sign-in">Sign in</button>
  <script>
    document.getElementById("sign-in").addEventListener("click", async () => {
      await fetch("/__stand-in-cloud/signed-in", { method: "POST", body: JSON.stringify({ signedIn: true }) });
      location.assign("${BASE_PATH}/");
    });
  </script>
</body></html>`;

/**
 * The broker's `/auth/start`, as the moving page calls it (F12): a sign-in page
 * that returns to the path the link names.
 */
const authStartPage = (back: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Sign in</title></head>
<body>
  <h1>Sign in</h1>
  <button id="sign-in">Sign in</button>
  <script>
    document.getElementById("sign-in").addEventListener("click", async () => {
      await fetch("/__stand-in-cloud/signed-in", { method: "POST", body: JSON.stringify({ signedIn: true }) });
      location.assign(${JSON.stringify(back).replace(/</g, "\\u003c")});
    });
  </script>
</body></html>`;

/** The edge's address route's answer. */
export interface AddressAnswer {
  address: string;
  drainUntil: number | null;
}

export interface FixtureServer {
  url: string;
  /** The same app on the second origin, `localhost`. */
  urlB: string;
  /** The query strings of every `/auth/start` request, oldest first. */
  authStarts: URLSearchParams[];
  /** What the address route answers from now on; null answers 404. */
  setAddress(answer: AddressAnswer | null): void;
  /** Serve another build from now on. */
  setAssets(dir: string): void;
  setDown(down: boolean): void;
  /**
   * Answer every path under `prefix` `ms` late from now on, as a slow network
   * does; null answers at once.
   */
  setDelay(prefix: string | null, ms?: number): void;
  close(): Promise<void>;
}

export async function startFixtureServer(opts: {
  assetsDir: string;
  cloudPort: number;
}): Promise<FixtureServer> {
  const responders = new Map<string, StaticResponder>();
  const responderFor = (dir: string) => {
    if (!responders.has(dir)) {
      responders.set(
        dir,
        createStaticResponder({
          assetsDir: dir,
          staticPaths: STATIC_PATHS,
          immutablePaths: ["/_immutable/*"],
          shellPaths: SHELL_PATHS,
          staticMiss: "notFound",
        }),
      );
    }
    return responders.get(dir)!;
  };
  let responder = responderFor(opts.assetsDir);
  let down = false;
  let address: AddressAnswer | null = null;
  let delay: { prefix: string; ms: number } | null = null;
  const authStarts: URLSearchParams[] = [];

  function proxy(req: IncomingMessage, res: ServerResponse): void {
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.cloudPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  }

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    if (down) {
      req.socket.destroy();
      return;
    }
    const pathname = new URL(req.url ?? "/", "http://fixture").pathname;
    if (delay && pathname.startsWith(delay.prefix)) {
      const late = delay;
      setTimeout(() => (down ? req.socket.destroy() : serve(req, res, pathname)), late.ms);
      return;
    }
    serve(req, res, pathname);
  };
  const serve = (req: IncomingMessage, res: ServerResponse, pathname: string) => {
    if (pathname === `${BASE_PATH}/_starkeep/address`) {
      res.writeHead(address ? 200 : 404, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(address ?? { error: "Not found" }));
      return;
    }
    if (pathname === "/auth/start") {
      const query = new URL(req.url ?? "/", "http://fixture").searchParams;
      authStarts.push(query);
      const back = query.get("return") ?? "";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(authStartPage(back.startsWith(`${BASE_PATH}/`) ? back : `${BASE_PATH}/`));
      return;
    }
    if (pathname === `${BASE_PATH}/sign-in`) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(SIGN_IN_PAGE);
      return;
    }
    const path = stripBasePath(BASE_PATH, pathname);
    if (path === null || (req.method !== "GET" && req.method !== "HEAD")) {
      proxy(req, res);
      return;
    }
    const request = new Request(`http://fixture${req.url}`, {
      method: req.method,
      headers: Object.entries(req.headers).flatMap(([k, v]) =>
        typeof v === "string" ? [[k, v] as [string, string]] : [],
      ),
    });
    void responder(request, path).then(async (served) => {
      if (!served) {
        proxy(req, res);
        return;
      }
      res.writeHead(served.status, Object.fromEntries(served.headers));
      res.end(Buffer.from(await served.arrayBuffer()));
    });
  };
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  // Some engines resolve localhost to ::1 first.
  const v6 = createServer(handle);
  await new Promise<void>((resolve) => {
    v6.once("error", () => resolve());
    v6.listen(port, "::1", resolve);
  });
  return {
    url: `http://127.0.0.1:${port}${BASE_PATH}/`,
    urlB: `http://localhost:${port}${BASE_PATH}/`,
    authStarts,
    setAddress: (answer) => (address = answer),
    setAssets: (dir) => (responder = responderFor(dir)),
    setDown: (value) => (down = value),
    setDelay: (prefix, ms = 0) => (delay = prefix === null ? null : { prefix, ms }),
    close: async () => {
      v6.closeAllConnections();
      await new Promise<void>((resolve) => v6.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
