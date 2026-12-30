/**
 * The start of a stopped data server by a command that needs one (STA-629).
 * The start and the server's answers are stood in for.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-ensure-data-server-"));
process.env.STARKEEP_DIR = dir;
process.env.STARKEEP_PORT = "1";
process.env.STARKEEP_LOCAL_DATA_SERVER_URL = "http://127.0.0.1:1";

const server = vi.hoisted(() => ({
  /** How many questions the server leaves unanswered before it answers. */
  silent: 0,
  asked: 0,
  live: false,
  starts: 0,
  startable: true,
}));
vi.mock("@starkeep/operator/local-apps", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/local-apps")>()),
  localDataServerUp: async () => server.asked++ >= server.silent,
}));
vi.mock("@starkeep/operator/daemons", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/daemons")>()),
  liveDaemon: () => (server.live ? { pid: 1 } : null),
}));
vi.mock("../src/commands/services", async (original) => ({
  ...(await original<typeof import("../src/commands/services")>()),
  startOne: async () => {
    server.starts++;
    return server.startable;
  },
}));

const { ensureDataServer } = await import("../src/app-steps");
const { createIo } = await import("../src/io");
const { clearDataServerState, writeDataServerState } =
  await import("@starkeep/operator/data-server-state");

const io = createIo({ json: false, cwd: dir, interactive: false, stdout: () => {} });
const LOG = join(dir, "pids", "local-data-server.log");

beforeEach(() => {
  clearDataServerState(dir);
  Object.assign(server, { silent: 0, asked: 0, live: false, starts: 0, startable: true });
});

describe("ensureDataServer", () => {
  it("leaves a server that answers alone", async () => {
    await ensureDataServer(io, 0);
    expect(server.starts).toBe(0);
  });

  it("starts a stopped server, and waits until it answers", async () => {
    server.silent = 2;
    await ensureDataServer(io, 5_000);
    expect(server.starts).toBe(1);
    expect(server.asked).toBe(3);
  });

  it("starts no second server beside one that another terminal is starting", async () => {
    server.live = true;
    server.silent = 2;
    await ensureDataServer(io, 5_000);
    expect(server.starts).toBe(0);
  });

  it("waits past its limit while that server upgrades its data", async () => {
    server.live = true;
    server.silent = 3;
    writeDataServerState(dir, { state: "upgrading", migration: "0002" });
    await ensureDataServer(io, 0);
    expect(server.starts).toBe(0);
  });

  it("names the log of a server that did not start, or does not answer", async () => {
    server.silent = Infinity;
    await expect(ensureDataServer(io, 0)).rejects.toThrow(
      `The data server at http://127.0.0.1:1 does not answer, so the update stopped. Its log: ${LOG}`,
    );
    server.startable = false;
    await expect(ensureDataServer(io, 0)).rejects.toThrow(
      `The data server did not start, so the update stopped. Its log: ${LOG}`,
    );
  });
});
