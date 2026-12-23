/**
 * `scripts/reset-local-data.sh` deletes a data folder, so this test keeps it
 * away from every real one:
 *
 * - The server runs in the harness's own fresh temporary STARKEEP_DIR.
 * - The script gets that folder as an exported STARKEEP_DIR, a temporary HOME,
 *   and a STARKEEP_ENV_DIR that names a temporary folder, so it never reads the
 *   checkout's `.env` or `.env.local`.
 * - Before any run that may delete, a dry run proves that a dotfile cannot
 *   redirect the script: the env folder holds a decoy `.env.local` naming
 *   another folder, the script is answered "n", and its plan must name the
 *   test's folder.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import { builtinAppCreds, eventually, listRecords } from "../helpers.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCRIPT = join(REPO_ROOT, "scripts/reset-local-data.sh");

interface Run {
  code: number | null;
  output: string;
}

function runScript(env: Record<string, string>, args: string[], answer?: string): Promise<Run> {
  return new Promise((done, fail) => {
    // Only what the script needs, and none of the shell's STARKEEP_* or HOME.
    const child = spawn("bash", [SCRIPT, ...args], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (c: Buffer) => (output += c.toString()));
    child.stderr.on("data", (c: Buffer) => (output += c.toString()));
    child.once("error", fail);
    child.once("close", (code) => done({ code, output }));
    child.stdin.end(answer ?? "");
  });
}

/** A PATH folder with the system's programs that the script runs, and no lsof. */
async function pathWithoutLsof(): Promise<string> {
  const bin = await tempFolder("bin");
  for (const tool of ["bash", "dirname", "ps", "rm", "sort"]) {
    const real = (process.env.PATH ?? "").split(delimiter).find((dir) => {
      try {
        accessSync(join(dir, tool), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
    await symlink(join(real!, tool), join(bin, tool));
  }
  return bin;
}

let server: LocalDataServer | undefined;
const folders: string[] = [];

async function tempFolder(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `reset-${name}-`));
  folders.push(dir);
  return dir;
}

afterEach(async () => {
  await server?.stop();
  server = undefined;
  for (const dir of folders.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("scripts/reset-local-data.sh", () => {
  it("refuses while the data server runs, says to stop it first, and leaves the library unchanged (LDS-096)", async () => {
    server = await startLocalDataServer();
    const dataDir = server.starkeepDir;
    expect(dataDir.startsWith(tmpdir())).toBe(true);

    const watched = await tempFolder("watched");
    await writeFile(join(watched, "a.jpg"), "jpeg-bytes-a");
    const add = await fetch(`${server.url}/watches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directoryPath: watched, recursive: true }),
    });
    expect(add.status).toBe(200);
    const drive = await builtinAppCreds(server, "starkeep-drive");
    await eventually(async () => {
      expect((await listRecords(drive)).map((r) => r.original_filename)).toContain("a.jpg");
    });
    expect(existsSync(join(dataDir, "data.db"))).toBe(true);
    expect(existsSync(join(dataDir, "objects"))).toBe(true);
    expect(existsSync(join(dataDir, "watches.json"))).toBe(true);

    const envDir = await tempFolder("envdir");
    const decoy = await tempFolder("decoy");
    await writeFile(join(envDir, ".env.local"), `STARKEEP_DIR=${decoy}\n`);
    await writeFile(join(envDir, ".env"), `STARKEEP_DIR=${decoy}\n`);
    const env = {
      STARKEEP_DIR: dataDir,
      STARKEEP_ENV_DIR: envDir,
      HOME: await tempFolder("home"),
      STARKEEP_PORT: String(server.port),
    };

    // The guard: answered "n", the script deletes nothing, and its plan names
    // the test's folder rather than the dotfile's.
    const dry = await runScript(env, [], "n\n");
    expect(dry.output).not.toContain(decoy);
    if (dry.output.includes("This will permanently delete:")) {
      expect(dry.output).toContain(join(dataDir, "data.db"));
    }
    expect(existsSync(join(dataDir, "data.db"))).toBe(true);

    const run = await runScript(env, ["--yes"]);

    expect.soft(run.code, run.output).not.toBe(0);
    expect.soft(run.output).toMatch(/stop the data server/i);
    expect.soft(existsSync(join(dataDir, "data.db")), "data.db").toBe(true);
    expect.soft(existsSync(join(dataDir, "objects")), "objects").toBe(true);
    expect.soft(existsSync(join(dataDir, "watches.json")), "watches.json").toBe(true);

    // The library after the server's next start holds the same file.
    await server.stopKeepData();
    const restarted = await startLocalDataServer({ starkeepDir: dataDir });
    try {
      const again = await builtinAppCreds(restarted, "starkeep-drive");
      expect.soft((await listRecords(again)).map((r) => r.original_filename)).toContain("a.jpg");
    } finally {
      await restarted.stop();
      await rm(dataDir, { recursive: true, force: true });
      server = undefined;
    }
  });

  it("sees the process that uses the library when PATH holds no lsof (LDS-096)", async () => {
    const dataDir = await tempFolder("data");
    const database = join(dataDir, "data.db");
    await writeFile(database, "library");
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `require("fs").openSync(${JSON.stringify(database)}); console.log("open"); setInterval(() => {}, 1000)`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await once(holder.stdout, "data");
      const env = {
        PATH: await pathWithoutLsof(),
        STARKEEP_DIR: dataDir,
        STARKEEP_ENV_DIR: await tempFolder("envdir"),
        HOME: await tempFolder("home"),
      };
      const run = await runScript(env, ["--yes"]);
      expect(run.code, run.output).toBe(1);
      expect(run.output).toContain(`in use by pid ${holder.pid} (`);
      expect(existsSync(database)).toBe(true);

      const exit = once(holder, "exit");
      holder.kill();
      await exit;
      const again = await runScript(env, ["--yes"]);
      expect(again.code, again.output).toBe(0);
      expect(existsSync(database)).toBe(false);
    } finally {
      holder.kill();
    }
  });

  // Linux reads /proc and asks no lsof.
  it.skipIf(existsSync("/proc/self/fd"))(
    "deletes nothing when lsof cannot answer, and says so (LDS-180)",
    async () => {
      const dataDir = await tempFolder("data");
      const database = join(dataDir, "data.db");
      await writeFile(database, "library");
      const bin = await pathWithoutLsof();
      const env = {
        PATH: bin,
        STARKEEP_DIR: dataDir,
        STARKEEP_ENV_DIR: await tempFolder("envdir"),
        HOME: await tempFolder("home"),
      };
      for (const failure of ['echo "lsof: no process table" >&2; exit 1', "kill -9 $$"]) {
        await writeFile(join(bin, "lsof"), `#!/bin/bash\n${failure}\n`, { mode: 0o755 });
        const run = await runScript(env, ["--yes"]);
        expect(run.code, run.output).toBe(1);
        expect(run.output).toContain("Deleted nothing. lsof could not say whether a program uses");
        expect(existsSync(database)).toBe(true);
      }
    },
  );

  it("leaves no library that lists deleted files when a file cannot go (LDS-182)", async () => {
    const dataDir = await tempFolder("data");
    const locked = join(dataDir, "objects", "locked");
    await mkdir(locked, { recursive: true });
    await writeFile(join(locked, "a.jpg"), "a");
    await writeFile(join(dataDir, "objects", "b.jpg"), "b");
    await writeFile(join(dataDir, "data.db"), "library");
    await chmod(locked, 0o555);
    try {
      const env = {
        STARKEEP_DIR: dataDir,
        STARKEEP_ENV_DIR: await tempFolder("envdir"),
        HOME: await tempFolder("home"),
      };
      const run = await runScript(env, ["--yes"]);
      expect(run.code, run.output).toBe(1);
      expect(run.output).toContain(join(locked, "a.jpg"));
      expect(existsSync(join(dataDir, "objects", "b.jpg"))).toBe(false);
      expect(existsSync(join(dataDir, "data.db"))).toBe(false);
    } finally {
      await chmod(locked, 0o755);
    }
  });
});
