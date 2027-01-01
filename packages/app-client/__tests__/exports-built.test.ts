/**
 * Every file `package.json`'s `exports` names must exist after a build.
 *
 * The package builds two tsup configurations at once, the Node entries into
 * `dist/` and the browser entries into `dist/browser/`. A clean of one
 * configuration's output once deleted the other's type declarations, so the
 * published `./browser` subpath shipped without types. The test checks the
 * built output when `dist/` is present, as `subpath-deps.test.ts` does.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, "package.json"), "utf8")) as {
  exports: Record<string, Record<string, string>>;
};

describe.skipIf(!existsSync(resolve(PKG_DIR, "dist")))("the built package", () => {
  it("holds every file its exports name", () => {
    const named = Object.values(pkg.exports).flatMap((conditions) => Object.values(conditions));
    const missing = named.filter((file) => !existsSync(resolve(PKG_DIR, file)));
    expect(missing).toEqual([]);
  });
});

describe.skipIf(!existsSync(resolve(PKG_DIR, "dist")))("the built shell worker runtime", () => {
  it("is one classic script with no import, so every engine runs it as a service worker", () => {
    const runtime = readFileSync(resolve(PKG_DIR, "dist/shell/runtime.js"), "utf8");
    expect(runtime).not.toMatch(/^\s*(import|export)\b/m);
    expect(runtime).not.toMatch(/\brequire\(/);
    expect(runtime).not.toMatch(/\bimport\(/);
  });
});

describe.skipIf(!existsSync(resolve(PKG_DIR, "dist")))("the built web subpath", () => {
  it("exports writeShellWorker from both builds", async () => {
    const esm = (await import(resolve(PKG_DIR, "dist/web.js"))) as Record<string, unknown>;
    const cjs = createRequire(import.meta.url)(resolve(PKG_DIR, "dist/web.cjs")) as Record<
      string,
      unknown
    >;
    expect(typeof esm["writeShellWorker"]).toBe("function");
    expect(typeof cjs["writeShellWorker"]).toBe("function");
  });
});

describe.skipIf(!existsSync(resolve(PKG_DIR, "dist")))("the built browser subpath", () => {
  it("exports registerShellWorker and newGroupId", async () => {
    const page = (await import(resolve(PKG_DIR, "dist/browser/index.js"))) as Record<
      string,
      unknown
    >;
    expect(typeof page["registerShellWorker"]).toBe("function");
    expect(typeof page["newGroupId"]).toBe("function");
  });

  it("gives the page the functions for shared entries without a key or a signature", () => {
    const built = readFileSync(resolve(PKG_DIR, "dist/browser/shared-data.js"), "utf8");
    expect(built).toContain("listRefusedChanges");
    expect(built).not.toMatch(/from\s*["'](node:|@aws-sdk|@smithy)/);
    expect(built).not.toContain("is not installed on this surface");
  });
});
