/**
 * What `/api/exec/daemon` answers when Start fails for the data server or
 * Drive: the message each card should show (LDS-014, LDS-015, LDS-017,
 * DRIVE-004, DRIVE-072). The cards themselves are in `pages.test.tsx`.
 *
 * Nothing here starts the real data server or Drive. The two daemons get free
 * ports of their own and a throwaway data folder, and `node:child_process`
 * swaps the daemon's command for a stand-in where a test needs the start to
 * fail: a process that exits at once, or a Node that cannot start processes.
 * Any other daemon spawn throws, so a start that gets past the port check
 * fails the test instead of starting a real daemon.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { eventually, jsonRequest } from "../helpers";

const env = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { getFreePort } = await import("@starkeep/testkit");
  const dataDir = mkdtempSync(joinPath(tmpdir(), "adminweb-workspace-start-"));
  const dataServerPort = await getFreePort();
  const drivePort = await getFreePort();
  // Read when the daemon list loads, so set before any import of it.
  process.env.STARKEEP_DIR = dataDir;
  process.env.STARKEEP_PORT = String(dataServerPort);
  process.env.STARKEEP_DRIVE_PORT = String(drivePort);
  return { dataDir, dataServerPort, drivePort };
});

/** How the next daemon spawn behaves: refused, exiting at once, or failing to start at all. */
const child = vi.hoisted(() => ({ mode: "refuse" as "refuse" | "exits" | "cannot-spawn" }));

const EXIT_LINE = "Error: cannot read config.json: Unexpected token } in JSON at position 12";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: ((command: string, args: string[], options: object) => {
      if (child.mode === "exits") {
        return real.spawn(
          process.execPath,
          ["-e", `console.error(${JSON.stringify(EXIT_LINE)}); process.exit(1)`],
          options,
        );
      }
      if (child.mode === "cannot-spawn") {
        // Spawning fails: no pid, and an 'error' event.
        return real.spawn("/starkeep-test/no-such-node", [], options);
      }
      throw new Error(`unexpected daemon spawn: ${command} ${args.join(" ")}`);
    }) as typeof real.spawn,
    spawnSync: ((command: string, args: string[], options: object) => {
      // The environment check probes with this Node; a confined Node fails it.
      if (child.mode === "cannot-spawn" && command === process.execPath) {
        return {
          pid: 0,
          output: [],
          stdout: "",
          stderr: "",
          status: null,
          signal: null,
          error: Object.assign(new Error(`spawnSync ${process.execPath} EACCES`), {
            code: "EACCES",
          }),
        };
      }
      return real.spawnSync(command, args, options);
    }) as typeof real.spawnSync,
  };
});

let daemonPOST: (req: Request) => Promise<Response>;
const squatters: ChildProcess[] = [];

beforeAll(async () => {
  daemonPOST = (await import("../../src/routes/exec-daemon")).POST;
});

afterEach(() => {
  child.mode = "refuse";
  delete process.env.SNAP;
});

afterAll(() => {
  for (const s of squatters) s.kill("SIGKILL");
  rmSync(env.dataDir, { recursive: true, force: true });
});

async function start(id: string): Promise<{ status: number; error: string; logPath?: string }> {
  const res = await daemonPOST(jsonRequest("/api/exec/daemon", { action: "start", id }));
  const body = (await res.json()) as { error: string; logPath?: string };
  return { status: res.status, ...body };
}

/** A program that is not a Starkeep daemon, listening on `port`. */
async function holdPort(port: number): Promise<ChildProcess> {
  // The module's own spawn, since this file's import of it is the stand-in.
  const { spawn } =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const squatter = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], {
    stdio: "ignore",
  });
  squatters.push(squatter);
  await eventually(async () => {
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBeLessThan(500);
  });
  return squatter;
}

/** Start `id` while a program that is not a Starkeep daemon holds `port`, and check the answer. */
async function expectPortHeld(id: string, port: number): Promise<void> {
  const squatter = await holdPort(port);
  const { status, error } = await start(id);
  expect(status).toBe(500);
  expect(error).toMatch(
    new RegExp(
      `^Port ${port} is already in use by pid ${squatter.pid} \\(.*[Pp]ython.*\\), which does not look like a Starkeep daemon\\. Stop that process, then start '${id}' again\\.$`,
    ),
  );
  await new Promise((resolveP) => {
    squatter.once("exit", resolveP);
    squatter.kill("SIGKILL");
  });
}

/** Start `id` with a process that exits at once, and check the answer. */
async function expectExitedDuringStartup(id: string): Promise<void> {
  child.mode = "exits";
  const { status, error, logPath } = await start(id);
  expect(status).toBe(500);
  expect(logPath).toBe(join(env.dataDir, "pids", `${id}.log`));
  expect(error.split("\n")[0]).toBe(`'${id}' exited during startup.`);
  expect(error).toContain(`Last log output (${logPath}):`);
  expect(error).toContain(EXIT_LINE);
}

describe("Start when another program holds the port", () => {
  it("names the program that holds the data server's port (LDS-014)", async () => {
    await expectPortHeld("local-data-server", env.dataServerPort);
  });

  it("names the program that holds Drive's port (DRIVE-072)", async () => {
    await expectPortHeld("drive", env.drivePort);
  });
});

describe("Start when the process exits during startup", () => {
  it("says the data server exited, with its last log lines and its log file (LDS-015)", async () => {
    await expectExitedDuringStartup("local-data-server");
  });

  it("says Drive exited, with its last log lines and its log file (DRIVE-004)", async () => {
    await expectExitedDuringStartup("drive");
  });
});

describe("Start for the data server, when Node cannot start processes", () => {
  it("says the environment is at fault, and names a Snap sandbox (LDS-017)", async () => {
    child.mode = "cannot-spawn";
    process.env.SNAP = "/snap/node/1234";
    const { status, error } = await start("local-data-server");
    expect(status).toBe(500);
    const { REPO_ROOT } = await import("@starkeep/operator/commands");
    expect(error).toContain(
      `Environment check failed: this Node runtime could not spawn a child process that reads ${REPO_ROOT} and writes under ${join(env.dataDir, "pids")} (spawnSync ${process.execPath} EACCES). No daemon can start until this is fixed.`,
    );
    expect(error).toContain("Node.js is running from a Snap package");
  });
});
