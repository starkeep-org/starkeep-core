/**
 * Whether an app's code can sign members in on an own address (STA-392): the
 * `@starkeep/app-client` version its folder resolves, and, for an app the
 * cloud runs, whether the folder holds the commit the cloud runs (F100).
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deployedReadiness, ownAddressReadiness } from "../src/own-address-readiness.js";

function appFolder(options: { installed?: string; declared?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "own-address-readiness-"));
  const deps = options.declared ? { "@starkeep/app-client": options.declared } : {};
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: deps }));
  if (options.installed) installAppClient(dir, options.installed);
  return dir;
}

function installAppClient(dir: string, version: string): void {
  const pkg = join(dir, "node_modules", "@starkeep", "app-client");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version }));
}

describe("ownAddressReadiness", () => {
  it("counts an app client from 0.16.0 on as ready, and an older one as not", () => {
    expect(ownAddressReadiness(appFolder({ installed: "0.12.0" }))).toEqual({
      state: "not-ready",
      version: "0.12.0",
    });
    expect(ownAddressReadiness(appFolder({ installed: "0.15.1" })).state).toBe("not-ready");
    expect(ownAddressReadiness(appFolder({ installed: "0.16.0" })).state).toBe("ready");
    expect(ownAddressReadiness(appFolder({ installed: "0.17.0" })).state).toBe("ready");
    expect(ownAddressReadiness(appFolder({ installed: "1.0.0" })).state).toBe("ready");
  });

  it("compares a prerelease by its numeric part", () => {
    expect(ownAddressReadiness(appFolder({ installed: "0.16.0-next.1" })).state).toBe("ready");
    expect(ownAddressReadiness(appFolder({ installed: "0.15.9-next.1" })).state).toBe("not-ready");
  });

  it("reads the version a workspace link resolves to", () => {
    const linked = mkdtempSync(join(tmpdir(), "own-address-linked-"));
    writeFileSync(join(linked, "package.json"), JSON.stringify({ version: "0.17.0" }));
    const dir = appFolder({ declared: "workspace:*" });
    mkdirSync(join(dir, "node_modules", "@starkeep"), { recursive: true });
    symlinkSync(linked, join(dir, "node_modules", "@starkeep", "app-client"));
    expect(ownAddressReadiness(dir)).toEqual({ state: "ready", version: "0.17.0" });
  });

  it("finds the app client a parent folder installs", () => {
    const parent = appFolder({ installed: "0.12.0" });
    const child = join(parent, "web");
    mkdirSync(child);
    expect(ownAddressReadiness(child).state).toBe("not-ready");
  });

  it("falls back to the declared range before the dependencies are installed", () => {
    expect(ownAddressReadiness(appFolder({ declared: "^0.12.0" }))).toEqual({
      state: "not-ready",
      version: "0.12.0",
    });
    expect(ownAddressReadiness(appFolder({ declared: "workspace:*" }))).toEqual({
      state: "ready",
      version: null,
    });
  });

  it("counts an app without an app client as ready", () => {
    expect(ownAddressReadiness(appFolder())).toEqual({ state: "ready", version: null });
  });

  it("counts a version it cannot parse as ready, with a warning", () => {
    const readiness = ownAddressReadiness(appFolder({ installed: "latest" }));
    expect(readiness).toMatchObject({ state: "ready", version: "latest" });
    expect(readiness.state === "ready" && readiness.warning).toContain('"latest"');
  });
});

describe("deployedReadiness", () => {
  const deployed = { commit: "abc", dirty: false, branch: "main" };
  const dir = appFolder({ installed: "0.12.0" });

  it("judges by the folder when it holds the commit the cloud runs", async () => {
    expect(
      await deployedReadiness({
        appDir: () => dir,
        deployed: async () => deployed,
        commitOf: () => deployed,
      }),
    ).toEqual({ state: "not-ready", version: "0.12.0" });
  });

  it("cannot judge without a folder, at another commit, with uncommitted changes, or without a record", async () => {
    const cases = [
      { appDir: () => null, deployed: async () => deployed, commitOf: () => deployed },
      {
        appDir: () => dir,
        deployed: async () => deployed,
        commitOf: () => ({ ...deployed, commit: "def" }),
      },
      {
        appDir: () => dir,
        deployed: async () => deployed,
        commitOf: () => ({ ...deployed, dirty: true }),
      },
      { appDir: () => dir, deployed: async () => null, commitOf: () => deployed },
    ];
    for (const c of cases) expect(await deployedReadiness(c)).toEqual({ state: "unknown" });
  });
});
