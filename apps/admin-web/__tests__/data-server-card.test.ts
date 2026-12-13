/**
 * The Data Server card's badge and message while the data server upgrades
 * its data, after the upgrade failed, and while its sync waits for an
 * update (STA-295), with the daemon status route that reads the state file.
 */
import { describe, expect, it, vi } from "vitest";
import { writeDataServerState } from "@starkeep/operator/data-server-state";
import { makeDataDir } from "./helpers";

const dir = makeDataDir("adminweb-data-server-card-");
process.env.STARKEEP_DIR = dir;

const service = vi.hoisted(() => ({ running: true }));
const freshness = vi.hoisted(() => ({ stale: new Set<string>() }));
vi.mock("@starkeep/operator/service-freshness", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-freshness")>()),
  staleInCheckout: (id: string) => freshness.stale.has(id),
}));
vi.mock("@starkeep/operator/service-control", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-control")>()),
  serviceStatus: async () => ({ running: service.running }),
}));

const { dataServerCard, driveCard } = await import("../src/lib/data-server-card");
const { GET } = await import("../src/routes/exec-daemon-status");

async function statusOf(id = "local-data-server") {
  const res = await GET(new Request(`http://admin/api/exec/daemon/status?id=${id}`));
  return (await res.json()) as Record<string, unknown>;
}

describe("the Data Server card", () => {
  it("shows Upgrading while the start upgrades the computer's data, with no time limit (MIGRATE-011)", async () => {
    service.running = true;
    writeDataServerState(dir, { state: "upgrading", migration: "0002_add_table" });
    const status = await statusOf();
    expect(status.dataServer).toEqual({ state: "upgrading", migration: "0002_add_table" });
    expect(
      dataServerCard({ online: false, running: true, state: status.dataServer as never }),
    ).toEqual({ badge: "Upgrading", message: null });
    // Once the server answers, the badge reads Running.
    expect(dataServerCard({ online: true, updateRequired: null })).toEqual({
      badge: "Running",
      message: null,
    });
  });

  it("says why the upgrade failed, and leaves the start to the operator (MIGRATE-014)", async () => {
    service.running = false;
    const message = "Upgrade 0002_add_table failed: SQLITE_FULL: database or disk is full.";
    writeDataServerState(dir, { state: "failed", message });
    const status = await statusOf();
    expect(
      dataServerCard({ online: false, running: false, state: status.dataServer as never }),
    ).toEqual({ badge: "Offline", message });
  });

  it("does not show Upgrading for a file that a stopped server left", () => {
    expect(
      dataServerCard({
        online: false,
        running: false,
        state: { state: "upgrading", migration: "0002_add_table" },
      }),
    ).toEqual({ badge: "Offline", message: null });
  });

  it("names the cloud when the computer runs the newer sync version (SYNC-075)", () => {
    expect(dataServerCard({ online: true, updateRequired: "cloud" })).toEqual({
      badge: "Update required",
      message: "The cloud needs an update.",
    });
  });

  it("names this computer when the cloud runs the newer sync version (SYNC-077)", () => {
    expect(dataServerCard({ online: true, updateRequired: "device" })).toEqual({
      badge: "Update required",
      message: "This computer needs an update. Run `starkeep update --platform`.",
    });
  });

  it("leaves other services' status as it was", async () => {
    expect(await statusOf("drive")).not.toHaveProperty("dataServer");
  });
});

describe("a service on older code than the checkout (STA-392)", () => {
  it("shows Restart needed on the Data Server card and the Drive section, with the fix (LDS-172)", async () => {
    service.running = true;
    freshness.stale = new Set(["local-data-server", "drive"]);
    const dataServer = await statusOf();
    const drive = await statusOf("drive");
    expect(dataServer.stale).toBe(true);
    expect(drive.stale).toBe(true);
    expect(dataServerCard({ online: true, updateRequired: null, stale: true })).toEqual({
      badge: "Restart needed",
      message: "Run `starkeep restart`.",
    });
    expect(driveCard(true, drive.stale as boolean)).toEqual({
      badge: "Restart needed",
      message: "Run `starkeep restart`.",
    });
    // After the restart, the services run the checkout's code.
    freshness.stale = new Set();
    expect((await statusOf()).stale).toBe(false);
    expect(dataServerCard({ online: true, updateRequired: null, stale: false }).badge).toBe(
      "Running",
    );
    expect(driveCard(true, false).badge).toBe("Running");
  });

  it("outranks Update required, and yields to Offline and Upgrading", () => {
    expect(dataServerCard({ online: true, updateRequired: "device", stale: true }).badge).toBe(
      "Restart needed",
    );
    expect(
      dataServerCard({
        online: false,
        running: true,
        state: { state: "upgrading", migration: "0002" },
        stale: true,
      }).badge,
    ).toBe("Upgrading");
    expect(dataServerCard({ online: false, stale: true }).badge).toBe("Offline");
    expect(driveCard(false, true).badge).toBe("Stopped");
  });

  it("says nothing of a stopped service's code", async () => {
    service.running = false;
    freshness.stale = new Set(["local-data-server"]);
    expect((await statusOf()).stale).toBe(false);
  });
});
