/**
 * The local server a copy of the example starts, as admin-web starts it:
 * `src/server/local.ts --port <n>`, in a child process.
 *
 * The local surface asks nobody who the caller is, so its request checks are
 * all that keeps a page on another site from driving the app's routes.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const WEB = fileURLToPath(new URL("..", import.meta.url));

let server: ChildProcess;
let port = 0;
let stateDir = "";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port: found } = probe.address() as { port: number };
      probe.close(() => resolve(found));
    });
  });
}

/** One request with exactly these headers, which `fetch` would not leave alone. */
function send(
  method: string,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.once("error", reject);
    req.end(body);
  });
}

beforeAll(async () => {
  port = await freePort();
  stateDir = mkdtempSync(join(tmpdir(), "example-local-server-"));
  const env: NodeJS.ProcessEnv = { ...process.env, STARKEEP_DIR: stateDir };
  delete env.NODE_OPTIONS;
  delete env.STARKEEP_APP_CLIENT_MODE;
  // Node itself, with tsx as a loader, so one process holds the port and
  // `kill` stops it.
  server = spawn(
    process.execPath,
    ["--import", "tsx", "src/server/local.ts", "--port", String(port)],
    { cwd: WEB, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  await new Promise<void>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`no listen line:\n${output}`)), 20_000);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("listening on")) {
        clearTimeout(timer);
        resolve();
      }
    };
    server.stdout!.on("data", read);
    server.stderr!.on("data", read);
    server.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the server exited with ${code}:\n${output}`));
    });
  });
}, 30_000);

afterAll(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill();
    await exited;
  }
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
});

describe("the local server a copy of the example starts", () => {
  // STA-154: the example's own guard checks only the Host and Sec-Fetch-Site headers.
  it.fails(
    "refuses a write from an opaque origin that carries no Sec-Fetch-Site (APP-DEV-010)",
    async () => {
      const res = await send(
        "POST",
        "/api/echo",
        { Host: `127.0.0.1:${port}`, Origin: "null", "Content-Type": "text/plain" },
        JSON.stringify({ message: "hello" }),
      );
      expect(res.status).toBe(403);
      expect(res.text).toContain("This app refuses requests from other sites.");
    },
  );
});
