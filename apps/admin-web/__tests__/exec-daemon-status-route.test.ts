/**
 * The daemon status route carries `stale` for the data server and Drive when
 * they run older code than this checkout (STA-392, LDS-172). The services and
 * the judge of their code are stand-ins.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.STARKEEP_DIR = mkdtempSync(join(tmpdir(), "admin-daemon-status-"));

const state = vi.hoisted(() => ({
  running: new Set<string>(),
  stale: new Set<string>(),
  judged: [] as string[],
}));

vi.mock("@starkeep/operator/service-control", () => ({
  serviceStatus: async (id: string) =>
    state.running.has(id) ? { running: true, pid: 1, port: 1 } : { running: false },
}));
vi.mock("@starkeep/operator/service-freshness", () => ({
  staleInCheckout: (id: string) => {
    state.judged.push(id);
    return state.stale.has(id);
  },
}));
vi.mock("@starkeep/operator/data-server-state", () => ({
  readDataServerState: () => null,
}));

import { GET } from "../src/routes/exec-daemon-status";

async function status(id: string): Promise<Record<string, unknown>> {
  const res = await GET(new Request(`http://localhost/api/exec/daemon/status?id=${id}`));
  return (await res.json()) as Record<string, unknown>;
}

beforeEach(() => {
  state.running = new Set(["local-data-server", "drive", "photos"]);
  state.stale = new Set();
  state.judged = [];
});

describe("GET /api/exec/daemon/status (STA-392)", () => {
  it("carries stale for a data server and a Drive on older code (LDS-172)", async () => {
    state.stale = new Set(["local-data-server", "drive"]);
    expect(await status("local-data-server")).toMatchObject({ running: true, stale: true });
    expect(await status("drive")).toMatchObject({ running: true, stale: true });
  });

  it("carries stale false for services on the checkout's code", async () => {
    expect(await status("local-data-server")).toMatchObject({ stale: false, dataServer: null });
    expect(await status("drive")).toMatchObject({ stale: false });
  });

  it("judges no stopped service, and no app", async () => {
    state.running = new Set(["photos"]);
    state.stale = new Set(["drive", "photos"]);
    expect(await status("drive")).toMatchObject({ running: false, stale: false });
    expect(await status("photos")).not.toHaveProperty("stale");
    expect(state.judged).toEqual([]);
  });
});
