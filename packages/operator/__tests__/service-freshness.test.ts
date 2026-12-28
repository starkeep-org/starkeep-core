/**
 * Whether a local service runs older code than its checkout (STA-392): the
 * process's start time against the time the checkout's HEAD last moved.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.STARKEEP_DIR = mkdtempSync(join(tmpdir(), "operator-freshness-"));

type ServiceFreshness = typeof import("../src/service-freshness");
type Probe = import("../src/service-freshness").FreshnessProbe;
let serviceFreshness: ServiceFreshness["serviceFreshness"];
let staleInCheckout: ServiceFreshness["staleInCheckout"];

/** A folder that `findRepoRoot` takes for a Starkeep checkout, under git. */
function checkout(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "operator-freshness-repo-")));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
  mkdirSync(join(root, "apps", "local-data-server"), { recursive: true });
  git(root, "init", "-q");
  git(root, "add", "pnpm-workspace.yaml");
  git(root, "commit", "-q", "-m", "first", "--", "pnpm-workspace.yaml");
  return root;
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(r.stderr);
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The service: a process that listens on a port of the system's choice, and prints it. */
const SERVICE = `const server = require("node:net").createServer();
server.listen(0, "127.0.0.1", () => console.log(server.address().port));`;

let root: string;
let child: ChildProcess;

beforeAll(async () => {
  root = checkout();
  // The HEAD move lands in an earlier second than the service's start.
  await sleep(1_100);
  child = spawn(process.execPath, ["-e", SERVICE], {
    cwd: join(root, "apps", "local-data-server"),
    stdio: ["ignore", "pipe", "ignore"],
  });
  const [port] = (await once(child.stdout!, "data")) as [Buffer];
  // The module reads the port when it loads.
  process.env.STARKEEP_PORT = port.toString().trim();
  ({ serviceFreshness, staleInCheckout } = await import("../src/service-freshness"));
});

afterAll(() => {
  child.kill();
});

describe("serviceFreshness on a real process and checkout", () => {
  it("keeps a service current when git rewrites the HEAD log without moving HEAD", async () => {
    await sleep(1_100);
    // `git gc`, which a fetch may start on its own, rewrites every reflog.
    git(root, "reflog", "expire", "--all");
    expect(serviceFreshness("local-data-server")).toEqual({ state: "current", checkout: root });
  });

  it("counts a service started after the last HEAD move as current, then stale after a commit", async () => {
    expect(serviceFreshness("local-data-server")).toEqual({ state: "current", checkout: root });
    expect(staleInCheckout("local-data-server", root)).toBe(false);

    await sleep(1_100);
    writeFileSync(join(root, "next.txt"), "x");
    git(root, "add", "next.txt");
    git(root, "commit", "-q", "-m", "next", "--", "next.txt");

    expect(serviceFreshness("local-data-server")).toEqual({ state: "stale", checkout: root });
    expect(staleInCheckout("local-data-server", root)).toBe(true);
  });
});

describe("serviceFreshness's corner conditions", () => {
  const root = checkout();
  const folder = join(root, "apps", "local-data-server");
  const moved = Date.parse("2026-12-13T12:00:00Z");
  const before = moved - 60_000;
  const after = moved + 60_000;

  function probe(overrides: Partial<Probe>): Probe {
    return {
      portHolder: () => 100,
      recordedPid: () => null,
      startTime: () => after,
      cwd: () => folder,
      headMovedAt: () => moved,
      ...overrides,
    };
  }

  it("judges a data server that replaced itself by the process on its port, not the recorded launcher", () => {
    const starts: Record<number, number> = { 100: after, 50: before };
    const replaced = probe({
      portHolder: () => 100,
      recordedPid: () => 50,
      startTime: (pid) => starts[pid] ?? null,
    });
    expect(serviceFreshness("local-data-server", replaced).state).toBe("current");
  });

  it("judges an adopted orphan, which has no pid file, by its port", () => {
    expect(serviceFreshness("local-data-server", probe({ startTime: () => before })).state).toBe(
      "stale",
    );
  });

  it("falls back to the recorded pid when nothing listens on the port", () => {
    const recorded = probe({
      portHolder: () => null,
      recordedPid: () => 7,
      startTime: () => before,
    });
    expect(serviceFreshness("drive", recorded).state).toBe("stale");
  });

  it("counts a start in the same second as the HEAD move as current", () => {
    expect(
      serviceFreshness("drive", probe({ startTime: () => moved - (moved % 1000) })).state,
    ).toBe("current");
  });

  it("names a service from another checkout as stale there, and not stale in this one", () => {
    const other = checkout();
    const elsewhere = probe({
      cwd: () => join(other, "apps", "local-data-server"),
      startTime: () => before,
    });
    expect(serviceFreshness("local-data-server", elsewhere)).toEqual({
      state: "stale",
      checkout: other,
    });
    expect(staleInCheckout("local-data-server", root, elsewhere)).toBe(false);
    expect(staleInCheckout("local-data-server", other, elsewhere)).toBe(true);
  });

  it.each([
    ["the service does not run", { portHolder: () => null }],
    ["lsof cannot name the working folder", { cwd: () => null }],
    ["the working folder lies in no checkout", { cwd: () => tmpdir() }],
    ["ps cannot read the start time", { startTime: () => null }],
    ["git has no HEAD log", { headMovedAt: () => null }],
  ] as [string, Partial<Probe>][])("cannot judge when %s", (_why, overrides) => {
    expect(serviceFreshness("local-data-server", probe(overrides))).toEqual({ state: "unknown" });
    expect(staleInCheckout("local-data-server", root, probe(overrides))).toBe(false);
  });
});
