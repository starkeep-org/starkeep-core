/**
 * Stop when no live pid is on record, so only the port names the server.
 *
 * Another checkout, or another Starkeep folder, can hold the same port. Stop
 * ends a server that belongs to this checkout or that writes this Starkeep
 * folder's log, and leaves every other one running.
 *
 * The checkout is a stand-in folder, so a test can move one and remove one.
 * Every server here is a child of this file on a port that the OS handed out.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { getFreePort } from "@starkeep/testkit";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eventually, isAlive } from "../helpers";

const stand = vi.hoisted(() => ({ checkout: "" }));
vi.mock("@starkeep/operator/repo-root", () => ({ repoRoot: () => stand.checkout }));

const root = realpathSync(mkdtempSync(join(tmpdir(), "adminweb-stop-")));
const dataDir = join(root, "dot-starkeep");
const pids = join(dataDir, "pids");
stand.checkout = join(root, "checkout");
const DATA_SERVER = "apps/local-data-server";

let stopById: (id: string) => Promise<{ stopped: boolean; error?: string }>;
let port: number;
const children: ChildProcess[] = [];

/** A server on `port` that runs in `cwd` and prints to `log`, when one is given. */
async function serve(cwd: string, log?: string): Promise<ChildProcess> {
  mkdirSync(cwd, { recursive: true });
  const out = log === undefined ? "ignore" : openSync(log, "a");
  const child = spawn(
    process.execPath,
    ["-e", `require("http").createServer((q,s)=>s.end("ok")).listen(${port},"127.0.0.1")`],
    { cwd, detached: true, stdio: ["ignore", out, out] },
  );
  if (typeof out === "number") closeSync(out);
  children.push(child);
  await eventually(async () => {
    expect((await fetch(`http://127.0.0.1:${port}/`)).ok).toBe(true);
  });
  return child;
}

/** Record a launcher that has exited, as a server that replaced itself leaves it. */
function recordDeadLauncher(id: string, meta: Record<string, unknown> = {}): void {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(join(pids, `${id}.pid`), String(dead));
  writeFileSync(join(pids, `${id}.meta.json`), JSON.stringify({ pid: dead, port, ...meta }));
}

async function expectStopped(id: string, server: ChildProcess): Promise<void> {
  expect(await stopById(id)).toEqual({ stopped: true });
  await eventually(() => expect(isAlive(server.pid!)).toBe(false));
}

async function expectLeftRunning(id: string, server: ChildProcess): Promise<string> {
  const result = await stopById(id);
  expect(isAlive(server.pid!)).toBe(true);
  expect(result.stopped).toBe(false);
  // The person can still end the server, whoever started it.
  expect(result.error).toContain(`kill ${server.pid}`);
  return result.error!;
}

beforeAll(async () => {
  mkdirSync(pids, { recursive: true });
  port = await getFreePort();
  process.env.STARKEEP_DIR = dataDir;
  process.env.STARKEEP_PORT = String(port);
  process.env.STARKEEP_DRIVE_PORT = String(await getFreePort());
  ({ stopById } = await import("@starkeep/operator/daemons"));
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await eventually(() => expect(isAlive(child.pid!)).toBe(false));
  }
  rmSync(pids, { recursive: true, force: true });
  mkdirSync(pids);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Stop leaves a server that this Starkeep did not start running", () => {
  it("keeps another checkout's data server, with no record and with a stale one", async () => {
    const other = join(root, "other", DATA_SERVER);
    const server = await serve(other, join(root, "other.log"));
    expect(await expectLeftRunning("local-data-server", server)).toContain(other);
    recordDeadLauncher("local-data-server");
    await expectLeftRunning("local-data-server", server);
  });

  it("keeps another checkout's admin-web on the recorded port", async () => {
    const server = await serve(join(root, "other", "apps/admin-web"));
    recordDeadLauncher("admin-web");
    await expectLeftRunning("admin-web", server);
  });

  it("keeps another Starkeep folder's app on an app's recorded port", async () => {
    const server = await serve(join(root, "apps", "dice"), join(root, "other-dice.log"));
    recordDeadLauncher("dice");
    await expectLeftRunning("dice", server);
  });
});

describe("Stop ends its own server when the recorded pid is stale", () => {
  it("in this checkout", async () => {
    const server = await serve(join(stand.checkout, DATA_SERVER));
    recordDeadLauncher("local-data-server");
    await expectStopped("local-data-server", server);
  });

  it("in a checkout that moved after the start", async () => {
    rmSync(stand.checkout, { recursive: true, force: true });
    const before = join(root, "before-the-move");
    const server = await serve(join(before, DATA_SERVER));
    renameSync(before, stand.checkout);
    recordDeadLauncher("local-data-server");
    await expectStopped("local-data-server", server);
  });

  it("in a worktree that no longer exists", async () => {
    const worktree = join(root, "worktree");
    const server = await serve(join(worktree, DATA_SERVER), join(dataDir, "local-data-server.log"));
    rmSync(worktree, { recursive: true });
    recordDeadLauncher("local-data-server");
    await expectStopped("local-data-server", server);
  });

  it("started by an older version from another folder of the checkout, by its log", async () => {
    const server = await serve(
      join(stand.checkout, "older-layout"),
      join(pids, "local-data-server.log"),
    );
    // Only the pid file: an older version wrote no port for a fixed-port server.
    recordDeadLauncher("local-data-server", { port: undefined });
    await expectStopped("local-data-server", server);
  });

  it("restarted by a settings change, by the log it then writes", async () => {
    const server = await serve(join(root, "elsewhere"), join(dataDir, "local-data-server.log"));
    recordDeadLauncher("local-data-server");
    await expectStopped("local-data-server", server);
  });

  it("for an app whose launcher exited", async () => {
    const server = await serve(join(root, "apps", "dice"), join(pids, "dice.log"));
    recordDeadLauncher("dice");
    await expectStopped("dice", server);
  });
});

describe("Stop when the server's working folder cannot be read", () => {
  const path = process.env.PATH;
  beforeAll(() => {
    // An lsof that names no working folder and answers everything else.
    const real = spawnSync("sh", ["-c", "command -v lsof"], { encoding: "utf8" }).stdout.trim();
    const fake = join(root, "bin", "lsof");
    mkdirSync(dirname(fake));
    writeFileSync(
      fake,
      `#!/bin/sh\ncase " $* " in *" cwd "*) exit 1;; esac\nexec "${real}" "$@"\n`,
    );
    chmodSync(fake, 0o755);
    process.env.PATH = `${dirname(fake)}${delimiter}${path}`;
  });
  afterAll(() => {
    process.env.PATH = path;
  });

  it("ends the server that writes this Starkeep's log", async () => {
    const server = await serve(
      join(stand.checkout, DATA_SERVER),
      join(pids, "local-data-server.log"),
    );
    recordDeadLauncher("local-data-server");
    await expectStopped("local-data-server", server);
  });

  it("leaves a server that nothing ties to this Starkeep, and says how to end it", async () => {
    const server = await serve(join(stand.checkout, DATA_SERVER));
    expect(await expectLeftRunning("local-data-server", server)).toContain("cannot read");
  });
});
