/**
 * A computer's sync against a cloud on another sync version, a cloud from
 * before sync versions, and a cloud its operator holds upgrading (STA-295,
 * plan D13). The fake cloud plays each; the computer's data server is real.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import { builtinAppCreds, createRecordWithBytes, type InstalledApp } from "../helpers.js";

let cloud: FakeCloud;
let server: LocalDataServer;
let drive: InstalledApp;

beforeAll(async () => {
  cloud = await startFakeCloud();
  server = await startLocalDataServer({
    config: { apiGatewayUrl: cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50 },
  });
  drive = await builtinAppCreds(server, "starkeep-drive");
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await cloud?.close();
});

async function syncNow(): Promise<{ complete: boolean }> {
  const res = await drive.fetch("/sync/now", { method: "POST" });
  expect(res.status).toBe(200);
  return (await res.json()) as { complete: boolean };
}

async function updateRequired(): Promise<string | null> {
  const res = await drive.fetch("/sync/status");
  expect(res.status).toBe(200);
  return ((await res.json()) as { updateRequired: string | null }).updateRequired;
}

/** A document created on the computer, so the record's bytes ride the Drive channel. */
async function documentOnComputer(name: string): Promise<string> {
  const { record } = await createRecordWithBytes(drive, {
    type: "document/pdf",
    contentType: "application/pdf",
    bytes: `bytes of ${name}`,
    fileName: name,
  });
  return record.id;
}

const inCloud = async (id: string) => (await cloud.sharedRecords()).some((r) => r.id === id);

/** Sync until the record reaches the cloud, or fail after a few rounds. */
async function syncUntilInCloud(id: string): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await syncNow();
    if (await inCloud(id)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`record ${id} never reached the cloud`);
}

describe("a cloud on a newer sync version", () => {
  it("holds the computer's changes, names this computer, and resumes once the versions match (SYNC-077, SYNC-076)", async () => {
    cloud.platform.syncProtocolVersion = 2;
    try {
      const id = await documentOnComputer("held.pdf");
      expect((await syncNow()).complete).toBe(false);
      expect(await updateRequired()).toBe("device");
      // admin-web's Data Server card reads the same answer from health.
      const health = (await (await fetch(`${server.url}/health`)).json()) as {
        updateRequired: string | null;
      };
      expect(health.updateRequired).toBe("device");
      expect(await inCloud(id)).toBe(false);

      cloud.platform.syncProtocolVersion = 1;
      await syncUntilInCloud(id);
      expect(await updateRequired()).toBeNull();
    } finally {
      cloud.platform.syncProtocolVersion = 1;
    }
  });
});

describe("a cloud from before sync versions", () => {
  it("syncs as before, with no update required (SYNC-084)", async () => {
    cloud.platform.syncProtocolVersion = null;
    try {
      const id = await documentOnComputer("old-cloud.pdf");
      await syncUntilInCloud(id);
      expect(await updateRequired()).toBeNull();
    } finally {
      cloud.platform.syncProtocolVersion = 1;
    }
  });
});

describe("a cloud that is upgrading", () => {
  it("keeps the computer's changes without an update required, and they reach the cloud afterwards (SYNC-086)", async () => {
    cloud.platform.upgrading = true;
    let id: string;
    try {
      id = await documentOnComputer("during-upgrade.pdf");
      expect((await syncNow()).complete).toBe(false);
      expect(await updateRequired()).toBeNull();
    } finally {
      cloud.platform.upgrading = false;
    }
    await syncUntilInCloud(id);
  });
});
