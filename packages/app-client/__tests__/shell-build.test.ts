/**
 * `writeShellWorker` (STA-95): the precache list, the build id, the limits and
 * refusals, and the written script, which `createWebAppHandler` serves.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWebAppHandler, writeShellWorker, type WriteShellWorkerOptions } from "../src/web.js";

const manifest = {
  id: "fixture",
  name: "Fixture",
  infraRequirements: { offline: { replica: true } },
};
const staticPaths = ["/_immutable/*", "/_static/*", "/about.html", "/shell-worker.js"];
let dir: string;

function put(path: string, body: string): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

function options(over: Partial<WriteShellWorkerOptions> = {}): WriteShellWorkerOptions {
  return { manifest, assetsDir: dir, staticPaths, shellPaths: ["/", "/notes/*"], ...over };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shell-build-"));
  put("index.html", "<!doctype html><title>Fixture</title>");
  put("_immutable/app-1.js", "console.log(1)");
  put("_immutable/app-1.js.map", "{}");
  put("_static/site.css", "body{}");
  put("_static/img/logo.svg", "<svg/>");
  put("about.html", "about");
  put("notes.txt", "not served from disk");
  put("shell-worker.js", "an old worker");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("writeShellWorker", () => {
  it("keeps the shell as /, the build prefixes and the declared static files, without maps or itself", async () => {
    const build = await writeShellWorker(options());
    expect(build.precache).toEqual([
      "/",
      "/_immutable/app-1.js",
      expect.stringMatching(/^\/_immutable\/starkeep-moving-[0-9a-f]{16}\.js$/),
      "/_static/img/logo.svg",
      "/_static/site.css",
      "/about.html",
    ]);
    expect(build.path).toBe(join(dir, "shell-worker.js"));
  });

  it("gives the same build id for the same bytes and a new one after a change", async () => {
    const first = (await writeShellWorker(options())).buildId;
    expect((await writeShellWorker(options())).buildId).toBe(first);
    put("_static/site.css", "body{color:red}");
    expect((await writeShellWorker(options())).buildId).not.toBe(first);
  });

  it("writes one classic script that carries the build's constants before the runtime", async () => {
    const build = await writeShellWorker(options());
    const source = readFileSync(build.path, "utf8");
    const listeners: string[] = [];
    const self = {
      caches: {},
      registration: { scope: "https://cloud.test/apps/fixture/" },
      addEventListener: (type: string) => listeners.push(type),
    } as Record<string, unknown>;
    self["self"] = self;
    runInNewContext(source, self);
    expect(self["__starkeepShell"]).toEqual({
      appId: "fixture",
      appName: "Fixture",
      buildId: build.buildId,
      precache: build.precache,
      shellPaths: ["/", "/notes/*"],
      staticPaths,
      movingScript: build.precache[2],
    });
    expect(listeners.sort()).toEqual(["activate", "fetch", "install", "message"]);
  });

  it("copies the moving page's script into _immutable, the same name for the same bytes (F4)", async () => {
    const first = await writeShellWorker(options());
    const moving = first.precache.find((p) => p.includes("starkeep-moving-"))!;
    const copied = readFileSync(join(dir, ...moving.slice(1).split("/")), "utf8");
    expect(copied).toBe(
      readFileSync(fileURLToPath(new URL("../dist/shell/moving.js", import.meta.url)), "utf8"),
    );
    expect(/^\s*import\s/m.test(copied)).toBe(false);
    expect((await writeShellWorker(options())).precache).toContain(moving);
  });

  it("refuses a list over 25 MB", async () => {
    put("_static/video.bin", "");
    truncateSync(join(dir, "_static/video.bin"), 25 * 1024 * 1024);
    await expect(writeShellWorker(options())).rejects.toThrow(
      "The files to keep offline exceed 25 MB.",
    );
  });

  it("refuses a missing shell file, client routes without /, and a manifest without the flag", async () => {
    rmSync(join(dir, "index.html"));
    await expect(writeShellWorker(options())).rejects.toThrow("index.html is missing");
    put("main.html", "shell");
    await expect(writeShellWorker(options({ shellFile: "main.html" }))).resolves.toBeTruthy();
    await expect(writeShellWorker(options({ shellPaths: ["/notes/*"] }))).rejects.toThrow(
      "shellPaths must cover /",
    );
    await expect(
      writeShellWorker(options({ manifest: { id: "fixture", name: "Fixture" } })),
    ).rejects.toThrow("fixture's manifest does not set infraRequirements.offline.replica.");
  });
});

describe("the written worker under createWebAppHandler", () => {
  it("is served as JavaScript with the revalidate header, so a new build reaches the browser", async () => {
    const build = await writeShellWorker(options());
    const handler = await createWebAppHandler({
      basePath: "/apps/fixture",
      assetsDir: dir,
      staticPaths,
      immutablePaths: ["/_immutable/*"],
      shellPaths: ["/", "/notes/*"],
      requestUpstream: Promise.resolve({ handler: async () => new Response("upstream") }),
    });
    const result = await handler({
      rawPath: "/apps/fixture/shell-worker.js",
      headers: { host: "cloud.test" },
      requestContext: { http: { method: "GET" } },
    } as never);
    expect(result.statusCode).toBe(200);
    expect(result.headers["content-type"]).toBe("application/javascript; charset=utf-8");
    expect(result.headers["cache-control"]).toBe("public, max-age=0, must-revalidate");
    const body = result.isBase64Encoded
      ? Buffer.from(result.body!, "base64").toString("utf8")
      : result.body!;
    expect(body).toBe(readFileSync(build.path, "utf8"));
  });
});
