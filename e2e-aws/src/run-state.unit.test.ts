import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { legacyRunStateNotice, runPaths, runStateRoot } from "./run-state.js";

describe("runStateRoot", () => {
  it("takes STARKEEP_E2E_STATE_DIR when set", () => {
    expect(runStateRoot({ STARKEEP_E2E_STATE_DIR: "/somewhere/e2e" })).toBe("/somewhere/e2e");
  });

  it("resolves a relative STARKEEP_E2E_STATE_DIR, so a CLI with another working directory finds the same folder", () => {
    expect(runStateRoot({ STARKEEP_E2E_STATE_DIR: "state/e2e" })).toBe(resolve("state/e2e"));
  });

  it("defaults to ~/.local/state/starkeep-e2e, outside every checkout", () => {
    expect(runStateRoot({})).toBe(join(homedir(), ".local", "state", "starkeep-e2e"));
  });
});

describe("runPaths", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps a prefix's state in one folder under the state root", () => {
    vi.stubEnv("STARKEEP_E2E_STATE_DIR", "/state");
    expect(runPaths("sktest95")).toEqual({
      dataDir: "/state/sktest95",
      configPath: "/state/sktest95/config.json",
      adminPath: "/state/sktest95/admin.json",
    });
  });

  it("keeps the .run layout under a base directory a caller passes", () => {
    vi.stubEnv("STARKEEP_E2E_STATE_DIR", "/state");
    expect(runPaths("sktest", "/apps/photos/e2e-aws").dataDir).toBe(
      "/apps/photos/e2e-aws/.run/sktest",
    );
  });
});

describe("legacyRunStateNotice", () => {
  let dir: string;
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function setUp(): { legacyBase: string; stateRoot: string } {
    dir = mkdtempSync(join(tmpdir(), "run-state-"));
    return { legacyBase: join(dir, "checkout", "e2e-aws"), stateRoot: join(dir, "state") };
  }

  it("names the copy command when only the checkout's old folder holds a config", () => {
    const { legacyBase, stateRoot } = setUp();
    mkdirSync(join(legacyBase, ".run", "sktest95"), { recursive: true });
    writeFileSync(join(legacyBase, ".run", "sktest95", "config.json"), "{}");
    const notice = legacyRunStateNotice("sktest95", legacyBase, join(stateRoot, "sktest95"));
    expect(notice).toContain(join(legacyBase, ".run", "sktest95"));
  });

  /** Runs the notice's copy command in `sh`, as an operator pastes it. */
  function runCopyCommand(notice: string | undefined): { status: number | null; stderr: string } {
    const command = notice?.split("copy it: ")[1];
    expect(command).toBeDefined();
    const result = spawnSync("sh", ["-c", command as string], { encoding: "utf8" });
    return { status: result.status, stderr: result.stderr };
  }

  function withOldState(legacyBase: string): string {
    const legacyDir = join(legacyBase, ".run", "sktest95");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "config.json"), '{"old":true}');
    writeFileSync(join(legacyDir, "admin.json"), '{"password":"old"}', { mode: 0o600 });
    return legacyDir;
  }

  it("copies both files, keeping admin.json's mode, into a folder that lacks them", () => {
    const { legacyBase, stateRoot } = setUp();
    withOldState(legacyBase);
    const dataDir = join(stateRoot, "sktest95");
    const notice = legacyRunStateNotice("sktest95", legacyBase, dataDir);
    expect(runCopyCommand(notice).status).toBe(0);
    expect(readFileSync(join(dataDir, "config.json"), "utf8")).toBe('{"old":true}');
    expect(readFileSync(join(dataDir, "admin.json"), "utf8")).toBe('{"password":"old"}');
    expect(statSync(join(dataDir, "admin.json")).mode & 0o777).toBe(0o600);
  });

  it("copies nothing and names the file when the run wrote newer state after the notice", () => {
    const { legacyBase, stateRoot } = setUp();
    withOldState(legacyBase);
    const dataDir = join(stateRoot, "sktest95");
    const notice = legacyRunStateNotice("sktest95", legacyBase, dataDir);
    // The run goes on after the notice, re-seeds the state and sets a new
    // admin password, so an operator who stops it later finds newer files.
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "admin.json"), '{"password":"new"}');
    const result = runCopyCommand(notice);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(join(dataDir, "admin.json"));
    expect(readFileSync(join(dataDir, "admin.json"), "utf8")).toBe('{"password":"new"}');
    expect(() => statSync(join(dataDir, "config.json"))).toThrow();
  });

  it("says nothing once the new folder holds a config", () => {
    const { legacyBase, stateRoot } = setUp();
    mkdirSync(join(legacyBase, ".run", "sktest95"), { recursive: true });
    writeFileSync(join(legacyBase, ".run", "sktest95", "config.json"), "{}");
    mkdirSync(join(stateRoot, "sktest95"), { recursive: true });
    writeFileSync(join(stateRoot, "sktest95", "config.json"), "{}");
    expect(legacyRunStateNotice("sktest95", legacyBase, join(stateRoot, "sktest95"))).toBe(
      undefined,
    );
  });

  it("says nothing when the checkout holds no old folder", () => {
    const { legacyBase, stateRoot } = setUp();
    expect(legacyRunStateNotice("sktest95", legacyBase, join(stateRoot, "sktest95"))).toBe(
      undefined,
    );
  });
});
