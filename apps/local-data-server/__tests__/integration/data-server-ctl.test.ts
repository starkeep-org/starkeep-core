/**
 * `data-server-ctl`, the operator's command line for the running data server,
 * run as a real process against a real server on an ephemeral port in a
 * throwaway STARKEEP_DIR. The watched folders are temporary folders too.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import { builtinAppCreds, eventually, listRecords } from "../helpers.js";

const LDS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(LDS_DIR, "cli.ts");
const TSX_BIN = join(LDS_DIR, "../../node_modules/.bin/tsx");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function ctl(server: LocalDataServer, ...args: string[]): Promise<Run> {
  return new Promise((done, fail) => {
    const child = spawn(TSX_BIN, [CLI, ...args], {
      env: { ...process.env, STARKEEP_PORT: String(server.port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.once("error", fail);
    child.once("close", (code) => done({ code, stdout, stderr }));
  });
}

interface WatchStatus {
  id: string;
  directoryPath: string;
  state: string;
  totalFiles: number;
  syncedFiles: number;
}

async function watches(server: LocalDataServer): Promise<WatchStatus[]> {
  const res = await fetch(`${server.url}/watches`);
  return ((await res.json()) as { watches: WatchStatus[] }).watches;
}

let server: LocalDataServer;
const folders: string[] = [];

async function folder(name: string, files: Record<string, string>): Promise<string> {
  // realpath: macOS's tmpdir is a symlink, and the server reports the real path.
  const dir = await realpath(await mkdtemp(join(tmpdir(), `ctl-${name}-`)));
  folders.push(dir);
  for (const [file, body] of Object.entries(files)) await writeFile(join(dir, file), body);
  return dir;
}

beforeEach(async () => {
  server = await startLocalDataServer();
});

afterEach(async () => {
  await server.stop();
  for (const dir of folders.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("data-server-ctl watch", () => {
  // STA-187: the command reads the watch from the wrong field of the server's answer.
  it.fails(
    "add prints the new watch's id, its full path and recursive: true, and the folder's files join the library (LDS-074)",
    async () => {
      const photos = await folder("photos", { "a.jpg": "jpeg-bytes-a", "b.jpg": "jpeg-bytes-b" });

      const run = await ctl(server, "watch", "add", photos);

      expect(run.code, run.stderr).toBe(0);
      const [watch] = await watches(server);
      expect(watch).toBeDefined();
      expect(run.stdout).toContain("Watch added:");
      expect(run.stdout).toContain(watch.id);
      expect(run.stdout).toContain(photos);
      expect(run.stdout).toMatch(/recursive:\s+true/);

      const drive = await builtinAppCreds(server, "starkeep-drive");
      await eventually(async () => {
        const names = (await listRecords(drive)).map((r) => r.original_filename);
        expect(names).toEqual(expect.arrayContaining(["a.jpg", "b.jpg"]));
      });
    },
  );

  // STA-187: the command reads the list from the wrong field of the server's answer.
  it.fails(
    'list prints "Watches (2):" with each id, path, state and "<synced>/<total> files", and "No watches configured." with none (LDS-075)',
    async () => {
      const empty = await ctl(server, "watch", "list");
      expect.soft(empty.code, empty.stderr).toBe(0);
      expect.soft(empty.stdout).toContain("No watches configured.");

      const first = await folder("first", { "a.jpg": "jpeg-bytes-a" });
      const second = await folder("second", { "b.txt": "text-b", "c.txt": "text-c" });
      for (const directoryPath of [first, second]) {
        const res = await fetch(`${server.url}/watches`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ directoryPath, recursive: true }),
        });
        expect(res.status).toBe(200);
      }
      const listed = await watches(server);
      expect(listed).toHaveLength(2);

      const run = await ctl(server, "watch", "list");

      expect.soft(run.code, run.stderr).toBe(0);
      expect.soft(run.stdout).toContain("Watches (2):");
      for (const w of listed) {
        const line = run.stdout.split("\n").find((l) => l.includes(w.id)) ?? "";
        expect.soft(line, `the line for ${w.directoryPath}`).toContain(w.directoryPath);
        expect.soft(line, `the line for ${w.directoryPath}`).toContain(w.state);
        expect
          .soft(line, `the line for ${w.directoryPath}`)
          .toContain(`${w.syncedFiles}/${w.totalFiles} files`);
      }
    },
  );
});
