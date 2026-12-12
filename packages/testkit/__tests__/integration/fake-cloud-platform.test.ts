/**
 * The fake cloud's platform state (STA-295): its sync version on health, its
 * 426 on the platform's sync routes, and its 503 while upgrading, against the
 * sync engine's own transports and gate.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  HttpObjectStorageAdapter,
  SyncVersionMismatchError,
  createHttpSyncTransport,
  createSyncVersionGate,
} from "@starkeep/sync-engine";
import { SYNC_PROTOCOL_VERSION, SYNC_VERSION_HEADER } from "@starkeep/protocol-primitives";
import { startFakeCloud, type FakeCloud } from "../../src/index.js";

describe("the fake cloud's platform", () => {
  let cloud: FakeCloud;

  beforeAll(async () => {
    cloud = await startFakeCloud();
  });
  afterEach(() => {
    cloud.platform.syncProtocolVersion = SYNC_PROTOCOL_VERSION;
    cloud.platform.upgrading = false;
  });
  afterAll(async () => {
    await cloud.close();
  });

  const exchange = (syncVersion?: number) =>
    createHttpSyncTransport({
      baseUrl: `${cloud.url}/apps/starkeep-drive`,
      ...(syncVersion ? { syncVersion } : {}),
    }).exchange({ watermarks: {} } as never);

  it("reports its sync version on both health routes, and none as a cloud from before sync versions", async () => {
    const read = async (path: string) =>
      (await (await fetch(`${cloud.url}${path}`)).json()) as object;
    expect(await read("/health")).toMatchObject({ syncProtocolVersion: 2 });
    expect(await read("/apps/starkeep-drive/health")).toMatchObject({ syncProtocolVersion: 2 });
    cloud.platform.syncProtocolVersion = null;
    expect(await read("/apps/starkeep-drive/health")).not.toHaveProperty("syncProtocolVersion");
  });

  it("refuses an exchange and a file request on another sync version with 426", async () => {
    cloud.platform.syncProtocolVersion = 3;
    await expect(exchange()).rejects.toMatchObject({ cloudVersion: 3, update: "device" });
    const files = new HttpObjectStorageAdapter({
      baseUrl: `${cloud.url}/apps/starkeep-drive/files`,
      syncVersion: 4,
    });
    await expect(files.has("common-data/u/h")).rejects.toBeInstanceOf(SyncVersionMismatchError);
    expect((await exchange(3)).hasMore).toBe(false);
  });

  it("refuses no app upload without a sync version, as the cloud does", async () => {
    const res = await fetch(`${cloud.url}/apps/photos/files/presign`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).not.toBe(426);
  });

  it("answers 503 upgrading with Retry-After on every app route but health, and the gate stays open", async () => {
    cloud.platform.upgrading = true;
    const res = await fetch(`${cloud.url}/apps/starkeep-drive/sync/exchange`, {
      method: "POST",
      headers: { [SYNC_VERSION_HEADER]: String(SYNC_PROTOCOL_VERSION) },
      body: "{}",
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(await res.json()).toEqual({ error: "upgrading" });
    const gate = createSyncVersionGate({ healthUrl: `${cloud.url}/apps/starkeep-drive/health` });
    expect(await gate.allows()).toBe(true);
  });
});
