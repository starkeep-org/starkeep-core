import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireRunLock, releaseRunLock, type RunPaths } from "./run-state.js";

/** Runs after each read of a file through `node:fs`, so a test can act between two steps of the lock. */
const reads = vi.hoisted(() => ({ after: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      const content = fs.readFileSync(...args);
      reads.after?.(String(args[0]));
      return content;
    }) as typeof fs.readFileSync,
  };
});

describe("the run lock", () => {
  let dir: string;
  let paths: RunPaths;
  afterEach(() => {
    reads.after = undefined;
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

  /**
   * Start eight runs on the prefix at once and report how each fared. Each
   * racer loads the module, waits on a shared start line, and then tries the
   * lock under its own pid. It stays alive afterwards, so the winner's pid
   * still runs while the others judge the lock.
   */
  async function race(): Promise<string[]> {
    const go = join(dir, "go");
    const racer = join(dir, "racer.mts");
    writeFileSync(
      racer,
      [
        `import { existsSync } from "node:fs";`,
        `import { acquireRunLock } from ${JSON.stringify(join(import.meta.dirname, "run-state.ts"))};`,
        `const paths = ${JSON.stringify(paths)};`,
        `process.stdout.write("ready\\n");`,
        `while (!existsSync(${JSON.stringify(go)})) {}`,
        `let outcome = "won";`,
        `try { acquireRunLock(paths, "racer"); } catch { outcome = "refused"; }`,
        `process.stdout.write(outcome + "\\n");`,
        `setTimeout(() => {}, 1_500);`,
      ].join("\n"),
    );
    const racers = Array.from({ length: 8 }, () =>
      spawn(process.execPath, ["--import", "tsx", racer], {
        cwd: import.meta.dirname,
        stdio: ["ignore", "pipe", "inherit"],
      }),
    );
    const outputs = racers.map((child) => {
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf-8")));
      return {
        ready: () => text.includes("ready"),
        done: new Promise<string>((r) => child.once("close", () => r(text))),
      };
    });
    while (!outputs.every((o) => o.ready())) await new Promise((r) => setTimeout(r, 20));
    writeFileSync(go, "");
    return (await Promise.all(outputs.map((o) => o.done))).map((t) =>
      t.includes("won") ? "won" : t.includes("refused") ? "refused" : "crashed",
    );
  }

  it("lets exactly one of several runs that start at once take the prefix", async () => {
    setUp();
    const outcomes = await race();
    expect(
      outcomes.filter((o) => o === "won"),
      outcomes.join(", "),
    ).toHaveLength(1);
    expect(outcomes.filter((o) => o === "refused")).toHaveLength(7);
  }, 30_000);

  it("lets exactly one of several runs take over a dead run's lock", async () => {
    setUp();
    acquireRunLock(paths, "/worktrees/crashed", { pid: deadPid() });
    const outcomes = await race();
    expect(
      outcomes.filter((o) => o === "won"),
      outcomes.join(", "),
    ).toHaveLength(1);
    expect(outcomes.filter((o) => o === "refused")).toHaveLength(7);
  }, 30_000);

  it("lets exactly one of several runs take over a dead run's lock and its dead takeover file", async () => {
    setUp();
    acquireRunLock(paths, "/worktrees/crashed", { pid: deadPid() });
    writeFileSync(`${lockFile()}.takeover`, String(deadPid()));
    const outcomes = await race();
    expect(
      outcomes.filter((o) => o === "won"),
      outcomes.join(", "),
    ).toHaveLength(1);
    expect(outcomes.filter((o) => o === "refused")).toHaveLength(7);
  }, 30_000);

  it("lets only one of two runs take over a dead run's lock when the second acts after the first one's check", () => {
    setUp();
    acquireRunLock(paths, "/worktrees/crashed", { pid: deadPid() });
    // The second run starts after the first has read the dead run's lock
    // twice, its judgement and its check before the removal, and finishes
    // before the first run acts on that check.
    let readsOfLock = 0;
    let second: "won" | "refused" | undefined;
    reads.after = (path) => {
      if (path !== lockFile() || ++readsOfLock !== 2) return;
      try {
        acquireRunLock(paths, "/worktrees/second", { pid: process.ppid });
        second = "won";
      } catch {
        second = "refused";
      }
    };
    let first: "won" | "refused";
    try {
      acquireRunLock(paths, "/worktrees/first");
      first = "won";
    } catch {
      first = "refused";
    }
    expect(second).toBeDefined();
    expect(
      [first, second].filter((o) => o === "won"),
      `first ${first}, second ${second}`,
    ).toHaveLength(1);
    const holder = JSON.parse(readFileSync(lockFile(), "utf-8")).checkout;
    expect(holder).toBe(first === "won" ? "/worktrees/first" : "/worktrees/second");
  });

  it("takes over a takeover file that a run which ended midway through a takeover left", () => {
    setUp();
    acquireRunLock(paths, "/worktrees/crashed", { pid: deadPid() });
    const guard = `${lockFile()}.takeover`;
    writeFileSync(guard, String(deadPid()));
    expect(acquireRunLock(paths, "/worktrees/b")).toContain("/worktrees/crashed");
    expect(JSON.parse(readFileSync(lockFile(), "utf-8")).checkout).toBe("/worktrees/b");
    expect(existsSync(guard)).toBe(false);
  });

  it("never removes a takeover file that a live run created after the dead one went", () => {
    setUp();
    acquireRunLock(paths, "/worktrees/crashed", { pid: deadPid() });
    const guard = `${lockFile()}.takeover`;
    writeFileSync(guard, String(deadPid()));
    // Right after this run reads the dead run's takeover file, another run
    // removes it and takes the takeover itself.
    const live = String(process.ppid);
    let replaced = false;
    reads.after = (path) => {
      if (path !== guard || replaced) return;
      replaced = true;
      rmSync(guard);
      writeFileSync(guard, live);
    };
    expect(() => acquireRunLock(paths, "/worktrees/b")).toThrow(`Another run held ${guard}`);
    reads.after = undefined;
    expect(readFileSync(guard, "utf-8")).toBe(live);
    expect(JSON.parse(readFileSync(lockFile(), "utf-8")).checkout).toBe("/worktrees/crashed");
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
