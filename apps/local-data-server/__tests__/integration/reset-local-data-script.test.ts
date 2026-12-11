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
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
  // STA-188: the script deletes the data folder without checking for a running server.
  it.fails(
    "refuses while the data server runs, says to stop it first, and leaves the library unchanged (LDS-096)",
    async () => {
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
    },
  );
});
