import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireRunLock, releaseRunLock, type RunPaths } from "./run-state.js";

describe("the run lock", () => {
  let dir: string;
  let paths: RunPaths;
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function setUp(): void {
    dir = mkdtempSync(join(tmpdir(), "run-lock-"));
    const dataDir = join(dir, "sktest95");
    paths = {
      dataDir,
      configPath: join(dataDir, "config.json"),
      adminPath: join(dataDir, "admin.json"),
    };
  }

  const lockFile = () => join(paths.dataDir, "run.lock");

  /** The pid of a process that has exited. */
  function deadPid(): number {
    const result = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf-8" });
    return Number(result.stdout.trim());
  }

  it("records this run's pid and checkout", () => {
    setUp();
    expect(acquireRunLock(paths, "/worktrees/a")).toBeUndefined();
    expect(JSON.parse(readFileSync(lockFile(), "utf-8"))).toMatchObject({
      pid: process.pid,
      checkout: "/worktrees/a",
    });
  });

  it("refuses a second run on the prefix and names the run that holds it", () => {
    setUp();
    acquireRunLock(paths, "/worktrees/a", { pid: process.ppid });
    expect(() => acquireRunLock(paths, "/worktrees/b")).toThrow(
      new RegExp(`${process.ppid}.*/worktrees/a`),
    );
    expect(JSON.parse(readFileSync(lockFile(), "utf-8")).pid).toBe(process.ppid);
  });

  it("takes over a lock whose run has ended, with a note", () => {
    setUp();
    const gone = deadPid();
    acquireRunLock(paths, "/worktrees/a", { pid: gone });
    const note = acquireRunLock(paths, "/worktrees/b");
    expect(note).toContain(String(gone));
    expect(note).toContain("/worktrees/a");
    expect(JSON.parse(readFileSync(lockFile(), "utf-8"))).toMatchObject({
      pid: process.pid,
      checkout: "/worktrees/b",
    });
  });

  it("takes over a lock file it cannot read, with a note", () => {
    setUp();
    acquireRunLock(paths, "/worktrees/a");
    writeFileSync(lockFile(), "not json");
    expect(acquireRunLock(paths, "/worktrees/b")).toContain(lockFile());
  });

  it("releases only its own lock", () => {
    setUp();
    acquireRunLock(paths, "/worktrees/a", { pid: process.ppid });
    releaseRunLock(paths);
    expect(existsSync(lockFile())).toBe(true);
    rmSync(lockFile());
    acquireRunLock(paths, "/worktrees/a");
    releaseRunLock(paths);
    expect(existsSync(lockFile())).toBe(false);
  });
});
