/**
 * A workspace daemon's fixed port held by another program: only a process
 * that runs in the daemon's own package folder is adopted, because a later
 * Stop signals the adopted process's whole group.
 */
import { existsSync, mkdtempSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.STARKEEP_DIR = mkdtempSync(join(tmpdir(), "operator-adopt-"));

// The system picks the port. The daemons read it when a test imports them.
const server = createServer();
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  process.env.STARKEEP_PORT = String((server.address() as AddressInfo).port);
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

describe("adoptOrphanWorkspaceDaemon", () => {
  it("leaves a node program that holds the data server's port alone", async () => {
    const { adoptOrphanWorkspaceDaemon, pidFile } = await import("../src/daemons");
    expect(adoptOrphanWorkspaceDaemon("local-data-server")).toBeNull();
    expect(existsSync(pidFile("local-data-server"))).toBe(false);
  });

  it("refuses to start the data server, and names the port", async () => {
    const { startWorkspaceDaemon } = await import("../src/daemons");
    const outcome = await startWorkspaceDaemon("local-data-server");
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining(`Port ${process.env.STARKEEP_PORT} is already in use`),
    });
  });
});
