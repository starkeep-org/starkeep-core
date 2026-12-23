/**
 * The web adapter's six concerns, tested once for every app that adopts it.
 *
 * These used to be three copies of the same code in three apps, and the copies
 * disagreed. The fixture below is Probe-shaped on purpose — a mount prefix, a
 * content-addressed asset on disk, a sign-in that sets two cookies — because
 * Probe is the fixture the platform installs to prove its own contract, and an
 * adapter that cannot serve Probe is wrong.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  contentTypeFor,
  createWebAppHandler,
  pathCoveredBy,
  stripBasePath,
  toRequest,
  toResult,
  type ApiGatewayV2Event,
} from "../src/web.js";

const BASE = "/apps/probe";
let assetsDir: string;

beforeAll(() => {
  assetsDir = mkdtempSync(join(tmpdir(), "starkeep-web-adapter-"));
  mkdirSync(join(assetsDir, "_immutable"), { recursive: true });
  writeFileSync(join(assetsDir, "_immutable", "probe.5f3a9c21.js"), "console.log(1)\n");
  writeFileSync(join(assetsDir, "version"), "abc123");
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html><title>shell</title>\n");
  writeFileSync(join(assetsDir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(assetsDir, "app.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  mkdirSync(join(assetsDir, "sub"), { recursive: true });
  writeFileSync(join(assetsDir, "..", "outside.txt"), "secret");
});

afterAll(() => {
  rmSync(assetsDir, { recursive: true, force: true });
});

function event(rawPath: string, over: Partial<ApiGatewayV2Event> = {}): ApiGatewayV2Event {
  return {
    rawPath,
    headers: { host: "probe.example.com" },
    requestContext: { http: { method: "GET" } },
    ...over,
  };
}

/** The Probe-shaped upstream: a web request handler, given the stripped path. */
function requestUpstream(seen: { path?: string; url?: string } = {}) {
  return Promise.resolve({
    handler: async (req: Request, path: string): Promise<Response> => {
      seen.path = path;
      seen.url = req.url;
      if (path === "/api/session/sign-in") {
        const headers = new Headers({ "Content-Type": "application/json" });
        headers.append("Set-Cookie", "sk_session=a; Path=/; HttpOnly");
        headers.append("Set-Cookie", "sk_token=b; Path=/; HttpOnly");
        return new Response(JSON.stringify({ ok: true, cookie: req.headers.get("cookie") }), {
          headers,
        });
      }
      return new Response(`upstream:${path}`, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  });
}

describe("mount prefix", () => {
  it("treats the bare prefix and its trailing-slash spelling as the app root", () => {
    expect(stripBasePath(BASE, BASE)).toBe("/");
    expect(stripBasePath(BASE, `${BASE}/`)).toBe("/");
    expect(stripBasePath(BASE, `${BASE}/sign-in`)).toBe("/sign-in");
    expect(stripBasePath("", "/sign-in")).toBe("/sign-in");
    expect(stripBasePath(BASE, "/apps/other/x")).toBeNull();
  });

  it("hands the upstream the app-relative path and the origin-facing URL", async () => {
    const seen: { path?: string; url?: string } = {};
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      requestUpstream: requestUpstream(seen),
    });
    const res = await handler(event(`${BASE}/sign-in`));
    expect(seen.path).toBe("/sign-in");
    expect(seen.url).toBe("https://probe.example.com/apps/probe/sign-in");
    expect(res.body).toBe("upstream:/sign-in");
  });
});

describe("payload encoding", () => {
  it("rebuilds method, query and a text body", async () => {
    const req = toRequest({
      rawPath: "/apps/probe/api/echo",
      rawQueryString: "a=1&b=2",
      headers: { host: "probe.example.com", "content-type": "application/json" },
      requestContext: { http: { method: "POST" } },
      body: '{"hello":"world"}',
    });
    expect(req.method).toBe("POST");
    expect(req.url).toBe("https://probe.example.com/apps/probe/api/echo?a=1&b=2");
    await expect(req.text()).resolves.toBe('{"hello":"world"}');
  });

  it("decodes a base64 body", async () => {
    const req = toRequest({
      rawPath: "/apps/probe/api/upload",
      requestContext: { http: { method: "PUT" } },
      body: Buffer.from([1, 2, 3]).toString("base64"),
      isBase64Encoded: true,
    });
    expect(Buffer.from(await req.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
  });

  it("drops a body on GET, which Request refuses to carry", () => {
    expect(() =>
      toRequest({ rawPath: "/", requestContext: { http: { method: "GET" } }, body: "x" }),
    ).not.toThrow();
  });

  it("returns text bodies as text and everything else as base64", async () => {
    const text = await toResult(new Response("hi", { headers: { "content-type": "text/plain" } }));
    expect(text).toMatchObject({ statusCode: 200, body: "hi" });
    expect(text.isBase64Encoded).toBeUndefined();

    const bytes = await toResult(
      new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }),
    );
    expect(bytes).toMatchObject({ isBase64Encoded: true, body: "AQID" });
  });

  it("returns a compressed body as base64 even when its type is text", async () => {
    // A gzip body is bytes. Decoding it as UTF-8 because the type says
    // `text/javascript` corrupts it, which is how a pre-compressed bundle broke.
    const gz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff]);
    const res = await toResult(
      new Response(gz, {
        headers: { "content-type": "text/javascript", "content-encoding": "gzip" },
      }),
    );
    expect(res.isBase64Encoded).toBe(true);
    expect(Buffer.from(res.body!, "base64")).toEqual(Buffer.from(gz));
  });

  it("treats an identity encoding as no encoding", async () => {
    const res = await toResult(
      new Response("hi", {
        headers: { "content-type": "text/plain", "content-encoding": "identity" },
      }),
    );
    expect(res).toMatchObject({ body: "hi" });
    expect(res.isBase64Encoded).toBeUndefined();
  });

  it("honours x-forwarded-proto", () => {
    const req = toRequest({
      rawPath: "/",
      headers: { host: "probe.local", "x-forwarded-proto": "http" },
    });
    expect(req.url).toBe("http://probe.local/");
  });
});

describe("cookies", () => {
  it("lifts the cookies array into a Cookie header inbound", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      requestUpstream: requestUpstream(),
    });
    const res = await handler(
      event(`${BASE}/api/session/sign-in`, { cookies: ["sk_session=a", "sk_token=b"] }),
    );
    expect(JSON.parse(res.body!).cookie).toBe("sk_session=a; sk_token=b");
  });

  it("splits Set-Cookie back into cookies[] so a second cookie is not lost", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      requestUpstream: requestUpstream(),
    });
    const res = await handler(event(`${BASE}/api/session/sign-in`));
    expect(res.cookies).toEqual(["sk_session=a; Path=/; HttpOnly", "sk_token=b; Path=/; HttpOnly"]);
    expect(Object.keys(res.headers).map((k) => k.toLowerCase())).not.toContain("set-cookie");
  });
});

describe("static assets", () => {
  async function staticHandler(over: Record<string, unknown> = {}) {
    return createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir,
      staticPaths: ["/_immutable/*", "/version", "/icon.png", "/app.wasm"],
      requestUpstream: requestUpstream(),
      ...over,
    });
  }

  it("serves a declared path from disk with its content type", async () => {
    const res = await (await staticHandler())(event(`${BASE}/_immutable/probe.5f3a9c21.js`));
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(res.body).toBe("console.log(1)\n");
    expect(res.isBase64Encoded).toBeUndefined();
  });

  it("base64-encodes a binary asset", async () => {
    const res = await (await staticHandler())(event(`${BASE}/icon.png`));
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.isBase64Encoded).toBe(true);
    expect(Buffer.from(res.body!, "base64")).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it.each([
    ["page.htm", "text/html; charset=utf-8"],
    ["notes.md", "text/markdown; charset=utf-8"],
    ["feed.rss", "application/rss+xml; charset=utf-8"],
    ["feed.atom", "application/atom+xml; charset=utf-8"],
    ["paper.pdf", "application/pdf"],
    ["clip.mp4", "video/mp4"],
    ["clip.webm", "video/webm"],
    ["clip.vtt", "text/vtt; charset=utf-8"],
    ["song.mp3", "audio/mpeg"],
    ["NOTICES", "application/octet-stream"],
  ])("types %s as %s", (name, type) => {
    expect(contentTypeFor(name)).toBe(type);
  });

  it("serves WebAssembly as application/wasm, which streaming compilation requires", async () => {
    const res = await (await staticHandler())(event(`${BASE}/app.wasm`));
    expect(res.headers["content-type"]).toBe("application/wasm");
    expect(Buffer.from(res.body!, "base64")).toEqual(Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  });

  it("tags a file and answers a matching revalidation with 304 and no body", async () => {
    const handler = await staticHandler();
    const first = await handler(event(`${BASE}/icon.png`));
    const etag = first.headers.etag!;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    const again = await handler(
      event(`${BASE}/icon.png`, { headers: { host: "probe.example.com", "if-none-match": etag } }),
    );
    expect(again.statusCode).toBe(304);
    expect(again.body ?? "").toBe("");
    expect(again.headers.etag).toBe(etag);
  });

  it("sends the whole file when the revalidation names a different tag", async () => {
    const res = await (
      await staticHandler()
    )(
      event(`${BASE}/icon.png`, { headers: { host: "probe.example.com", "if-none-match": '"x"' } }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.isBase64Encoded).toBe(true);
  });

  it("leaves an undeclared path to the upstream even when the file exists", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir,
      staticPaths: ["/version"],
      requestUpstream: requestUpstream(),
    });
    const res = await handler(event(`${BASE}/icon.png`));
    expect(res.body).toBe("upstream:/icon.png");
  });

  it("falls through to the upstream on a miss by default", async () => {
    const res = await (await staticHandler())(event(`${BASE}/_immutable/gone.js`));
    expect(res.body).toBe("upstream:/_immutable/gone.js");
  });

  it("answers 404 on a miss when the app owns the whole prefix", async () => {
    const res = await (
      await staticHandler({ staticMiss: "notFound" })
    )(event(`${BASE}/_immutable/gone.js`));
    expect(res.statusCode).toBe(404);
  });

  it("refuses to build a handler that declares static paths with no assets dir", async () => {
    await expect(
      createWebAppHandler({
        immutablePaths: ["/_immutable/*"],
        basePath: BASE,
        staticPaths: ["/version"],
        requestUpstream: requestUpstream(),
      }),
    ).rejects.toThrow(/no assetsDir was given/);
  });

  it("accepts a file: URL for the assets dir", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir: new URL(`file://${assetsDir}/`),
      staticPaths: ["/version"],
      requestUpstream: requestUpstream(),
    });
    // `version` carries no extension, so it is bytes rather than text — the
    // same answer the wrappers this replaces gave it.
    const res = await handler(event(`${BASE}/version`));
    expect(Buffer.from(res.body!, "base64").toString("utf8")).toBe("abc123");
  });
});

describe("the SPA shell", () => {
  async function shellHandler(over: Record<string, unknown> = {}) {
    return createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir,
      staticPaths: ["/_immutable/*", "/icon.png"],
      shellPaths: ["/", "/settings", "/projects/*"],
      requestUpstream: requestUpstream(),
      ...over,
    });
  }

  it("answers a declared client route with index.html", async () => {
    const res = await (await shellHandler())(event(`${BASE}/settings`));
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.body).toContain("<title>shell</title>");
  });

  it("answers the app root, in both spellings the platform can produce", async () => {
    const handler = await shellHandler();
    for (const rawPath of [BASE, `${BASE}/`]) {
      const res = await handler(event(rawPath));
      expect(res.body, rawPath).toContain("<title>shell</title>");
    }
  });

  it("answers everything under a wildcard client route", async () => {
    // A hand-rolled matcher gets an id that holds a colon wrong, and a path
    // below the id too: the shell has to answer the whole subtree, not one
    // segment.
    const res = await (await shellHandler())(event(`${BASE}/projects/project:abc/1`));
    expect(res.body).toContain("<title>shell</title>");
  });

  it("leaves an undeclared path to the app", async () => {
    const res = await (await shellHandler())(event(`${BASE}/api/records`));
    expect(res.body).toBe("upstream:/api/records");
  });

  it("prefers a real file over the shell", async () => {
    // `/icon.png` is both declared static and, were it listed, a client route.
    // The file is the more specific answer and wins.
    const res = await (
      await shellHandler({ shellPaths: ["/", "/icon.png"] })
    )(event(`${BASE}/icon.png`));
    expect(res.headers["content-type"]).toBe("image/png");
  });

  it("does not mark the shell immutable — it is the one file that changes", async () => {
    const res = await (await shellHandler())(event(`${BASE}/settings`));
    expect(res.headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
  });

  it("falls through to the app when the shell file is missing", async () => {
    // A build that never ran should read as "the app answered", not as a
    // routing bug with a 404 nobody can place.
    const res = await (
      await shellHandler({ shellFile: "never-built.html" })
    )(event(`${BASE}/settings`));
    expect(res.body).toBe("upstream:/settings");
  });

  it("gives the 404 to a path declared both ways under notFound", async () => {
    // The two lists say different things — `staticPaths` names what the build
    // emitted, `shellPaths` names what the router owns — and the static branch
    // runs first. A path in both, under `notFound`, never reaches the shell.
    const res = await (
      await shellHandler({
        staticPaths: ["/settings"],
        shellPaths: ["/settings"],
        staticMiss: "notFound",
      })
    )(event(`${BASE}/settings`));
    expect(res.statusCode).toBe(404);
  });

  it("refuses to build a handler that declares client routes with no assets dir", async () => {
    await expect(
      createWebAppHandler({
        immutablePaths: ["/_immutable/*"],
        basePath: BASE,
        shellPaths: ["/"],
        requestUpstream: requestUpstream(),
      }),
    ).rejects.toThrow(/shellPaths declares 1 client route/);
  });

  it("answers the shell without touching the upstream", async () => {
    let calls = 0;
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir,
      shellPaths: ["/"],
      upstream: Promise.resolve({
        handler: () => {
          calls++;
          return { statusCode: 200, headers: {}, body: "" };
        },
      }),
    });
    expect((await handler(event(BASE))).body).toContain("<title>shell</title>");
    expect(calls).toBe(0);
  });
});

describe("path safety", () => {
  it("rejects a path that escapes the assets directory", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir,
      staticPaths: ["/_immutable/*"],
      requestUpstream: requestUpstream(),
    });
    const res = await handler(event(`${BASE}/_immutable/../../../outside.txt`));
    expect(res.statusCode).toBe(400);
    expect(res.body).toBe("Bad path");
  });

  it("treats a directory as a miss rather than a listing", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir,
      staticPaths: ["/sub"],
      staticMiss: "notFound",
      requestUpstream: requestUpstream(),
    });
    expect((await handler(event(`${BASE}/sub`))).statusCode).toBe(404);
  });
});

describe("cache-control", () => {
  it("marks content-addressed assets immutable", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir,
      staticPaths: ["/_immutable/*", "/version"],
      requestUpstream: requestUpstream(),
    });
    const asset = await handler(event(`${BASE}/_immutable/probe.5f3a9c21.js`));
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    const plain = await handler(event(`${BASE}/version`));
    expect(plain.headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
  });

  it("forever-caches nothing an app did not name", async () => {
    // No default. A default decides an app's cache headers for it, and a path
    // cached forever by accident is unrecoverable at the edge until its TTL
    // expires — so an empty list is a legal, and honest, answer for a build
    // that hashes nothing.
    const handler = await createWebAppHandler({
      basePath: BASE,
      assetsDir,
      staticPaths: ["/_immutable/*"],
      immutablePaths: [],
      requestUpstream: requestUpstream(),
    });
    const res = await handler(event(`${BASE}/_immutable/probe.5f3a9c21.js`));
    expect(res.headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
  });

  it("lets an app name its own content-addressed prefix", async () => {
    const handler = await createWebAppHandler({
      basePath: BASE,
      assetsDir,
      staticPaths: ["/version"],
      immutablePaths: ["/version"],
      requestUpstream: requestUpstream(),
    });
    expect((await handler(event(`${BASE}/version`))).headers["cache-control"]).toBe(
      "public, max-age=31536000, immutable",
    );
  });
});

describe("the event upstream", () => {
  it("passes the original event through, mount prefix intact", async () => {
    let seen: ApiGatewayV2Event | undefined;
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      upstream: Promise.resolve({
        handler: (e: ApiGatewayV2Event) => {
          seen = e;
          return { statusCode: 200, headers: {}, body: "from the event upstream" };
        },
      }),
    });
    const res = await handler(event(`${BASE}/projects/1`));
    expect(seen?.rawPath).toBe(`${BASE}/projects/1`);
    expect(res.body).toBe("from the event upstream");
  });

  it("answers static assets without touching the upstream", async () => {
    let calls = 0;
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      assetsDir,
      staticPaths: ["/version"],
      upstream: Promise.resolve({
        handler: () => {
          calls++;
          return { statusCode: 200, headers: {}, body: "" };
        },
      }),
    });
    await handler(event(`${BASE}/version`));
    expect(calls).toBe(0);
  });
});

describe("errors", () => {
  it("rethrows by default, leaving the framework's own reporting alone", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      requestUpstream: Promise.resolve({
        handler: () => {
          throw new Error("boom");
        },
      }),
    });
    await expect(handler(event(`${BASE}/`))).rejects.toThrow("boom");
  });

  it("answers instead when the app asked for a legible failure", async () => {
    const handler = await createWebAppHandler({
      immutablePaths: ["/_immutable/*"],
      basePath: BASE,
      requestUpstream: Promise.resolve({
        handler: () => {
          throw new Error("boom");
        },
      }),
      onError: (err) => ({
        statusCode: 500,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: String(err) }),
      }),
    });
    const res = await handler(event(`${BASE}/`));
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body!).error).toContain("boom");
  });
});

describe("pathCoveredBy", () => {
  it("matches the manifest's own subset relation", () => {
    expect(pathCoveredBy("/_immutable/*", "/_immutable/a.js")).toBe(true);
    expect(pathCoveredBy("/_immutable/*", "/_immutable")).toBe(true);
    expect(pathCoveredBy("/_immutable/*", "/_immutablex")).toBe(false);
    expect(pathCoveredBy("/version", "/version")).toBe(true);
    expect(pathCoveredBy("/version", "/version/x")).toBe(false);
  });
});
