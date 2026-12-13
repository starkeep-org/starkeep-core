/**
 * `starkeep status` names a service that runs older code than the checkout,
 * and a sync that waits for an update (STA-392). The services and the judge
 * of their code are stand-ins; a stand-in data server answers the health and
 * the sign-in.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-status-stale-"));
process.env.STARKEEP_DIR = dir;

const state = vi.hoisted(() => ({
  running: new Set<string>(),
  stale: new Set<string>(),
  health: {} as Record<string, unknown>,
}));

vi.mock("@starkeep/operator/service-control", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-control")>()),
  serviceStatus: async (id: string) =>
    state.running.has(id) ? { running: true, pid: 1, port: 1 } : { running: false },
}));
vi.mock("@starkeep/operator/service-freshness", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-freshness")>()),
  staleInCheckout: (id: string) => state.stale.has(id),
}));

let server: Server;
let main: typeof import("../src/main").main;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        req.url === "/health"
          ? { status: "ok", ...state.health }
          : { cloudUrl: null, state: "signed-in", email: "op@example.com" },
      ),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };
  process.env.STARKEEP_LOCAL_DATA_SERVER_URL = `http://127.0.0.1:${port}`;
  ({ main } = await import("../src/main"));
});

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  state.running = new Set(["local-data-server", "drive", "admin-web"]);
  state.stale = new Set();
  state.health = { updateRequired: null };
});

async function status(...flags: string[]): Promise<string> {
  let out = "";
  const code = await main(["status", ...flags], {
    cwd: dir,
    interactive: false,
    stdout: (t) => (out += t),
    stderr: () => {},
  });
  expect(code).toBe(0);
  return out;
}

const line = (out: string, start: string) =>
  out.split("\n").find((l) => l.trimStart().startsWith(start));

describe("starkeep status on a computer whose services run older code", () => {
  it("ends a stale service's line with restart needed (CLI-081)", async () => {
    state.stale = new Set(["local-data-server", "admin-web"]);
    const out = await status();
    expect(line(out, "data-server")).toMatch(/running .* restart needed$/);
    expect(line(out, "drive")).not.toContain("restart needed");
    expect(line(out, "admin-web")).toMatch(/restart needed$/);
  });

  it("says the sync waits for an update of this computer, or of the cloud (SYNC-101)", async () => {
    state.health = { updateRequired: "device" };
    expect(line(await status(), "SYNC")).toBe("SYNC      waiting for an update of this computer");
    state.health = { updateRequired: "cloud" };
    expect(line(await status(), "SYNC")).toBe("SYNC      waiting for an update of the cloud");
    state.health = { updateRequired: null };
    expect(line(await status(), "SYNC")).toBe("SYNC      signed in as op@example.com");
  });

  it("carries stale for each service and updateRequired in --json", async () => {
    state.stale = new Set(["drive"]);
    state.health = { updateRequired: "device" };
    const out = await status("--json");
    const result = JSON.parse(out.trim().split("\n").at(-1)!) as {
      data: {
        services: { name: string; stale: boolean }[];
        adminWeb: { stale: boolean };
        updateRequired: string | null;
      };
    };
    expect(result.data.services.map((s) => [s.name, s.stale])).toEqual([
      ["data-server", false],
      ["drive", true],
    ]);
    expect(result.data.adminWeb.stale).toBe(false);
    expect(result.data.updateRequired).toBe("device");
  });
});
