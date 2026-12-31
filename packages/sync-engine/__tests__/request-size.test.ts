/**
 * The limit of one request on Drive's channel, where a record travels with its
 * metadata and its labels. The app rows have their tests beside the cloud's
 * store (`storage-aurora-dsql/__tests__/integration/request-size.test.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import {
  createDataRecord,
  createHLCClock,
  type HLCTimestamp,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { MockDatabaseAdapter, MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import { MAX_REQUEST_BYTES, bytesInReply } from "../src/answer-size.js";
import { createSyncEngine } from "../src/sync-engine.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import type { SyncExchangeRequest } from "../src/types.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";

async function laptopAndCloud() {
  let now = 1_000;
  const wallClockFunction = () => now++;
  const clock = createHLCClock({ nodeId: "laptop", wallClockFunction });
  const laptop = new MockDatabaseAdapter();
  const cloud = new MockDatabaseAdapter();
  await laptop.init();
  await cloud.init();
  const responder = createInProcessSyncTransport({
    databaseAdapter: cloud,
    clock: createHLCClock({ nodeId: "cloud", wallClockFunction }),
    objectStorage: new MockObjectStorageAdapter(),
  });
  const requests: SyncExchangeRequest[] = [];
  const engine = createSyncEngine({
    localDatabaseAdapter: laptop,
    localObjectStorage: new MockObjectStorageAdapter(),
    remoteObjectStorage: new MockObjectStorageAdapter(),
    transport: {
      async exchange(request) {
        requests.push(request);
        return responder.exchange(request);
      },
    },
    clock,
    syncState: createMemorySyncStateStore(),
  });
  const addPhoto = async (cameraModel?: string): Promise<StarkeepId> => {
    const record = createDataRecord(
      {
        type: "image/jpeg",
        originAppId: "photos",
        contentHash: `hash-${now}`,
        objectStorageKey: "",
        mimeType: "image/jpeg",
        sizeBytes: 0,
      },
      clock,
    );
    await laptop.put(record);
    if (cameraModel) {
      await laptop.putMetadata("image/jpeg", { recordId: record.id, camera_model: cameraModel });
    }
    return record.id;
  };
  const label = (recordId: StarkeepId, value: string, hlc: HLCTimestamp) => ({
    recordId,
    appId: "photos",
    key: "caption",
    value,
    recordType: "image/jpeg",
    hlc,
  });
  /** The bytes of the rows that each request carried, without the requests that carried none. */
  const sizes = () =>
    requests
      .filter(({ records, labels }) => records || labels)
      .map(({ records = [], labels = [] }) => bytesInReply([records, labels]));
  return { laptop, cloud, clock, engine, requests, sizes, addPhoto, label };
}

describe("a device's request", () => {
  it("holds photos with long metadata and their labels within the limit", async () => {
    const { laptop, cloud, clock, engine, sizes, addPhoto, label } = await laptopAndCloud();
    // 50 photos fill two requests and a half.
    const text = "x".repeat(MAX_REQUEST_BYTES / 20);
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 50; i += 1) {
      const id = await addPhoto(`${i}${text}`);
      await laptop.upsertLabels([label(id, "", clock.now())]);
      ids.push(id);
    }

    expect(await engine.sync()).toMatchObject({ complete: true });

    expect(sizes()).toHaveLength(3);
    expect(Math.max(...sizes())).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    const labels = await cloud.getLabelsByRecordIds(ids);
    for (const [i, id] of ids.entries()) {
      const metadata = await cloud.getMetadata("image", id);
      expect((metadata?.["camera_model"] as string).length).toBe(`${i}`.length + text.length);
      expect(labels.get(id)).toHaveLength(1);
    }
  });

  it("carries the labels of one time together, also above the limit, and nothing else", async () => {
    const { laptop, cloud, clock, engine, requests, addPhoto, label } = await laptopAndCloud();
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await addPhoto());
    const at = clock.now();
    const text = "x".repeat(MAX_REQUEST_BYTES / 4);
    await laptop.upsertLabels(ids.map((id) => label(id, text, at)));
    const newer = await addPhoto();

    expect(await engine.sync()).toMatchObject({ complete: true });

    const sent = requests
      .map(({ records, labels }) => [records?.length ?? 0, labels?.length ?? 0])
      .filter(([records, labels]) => records! + labels! > 0);
    expect(sent).toEqual([
      [5, 0],
      [0, 5],
      [1, 0],
    ]);
    expect((await cloud.getLabelsByRecordIds(ids)).size).toBe(5);
    expect(await cloud.get(newer)).not.toBeNull();
  });

  it("carries the photos also when their metadata cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { laptop, cloud, engine, addPhoto } = await laptopAndCloud();
    const id = await addPhoto("a camera");
    vi.spyOn(laptop, "getMetadataByIds").mockRejectedValue(new Error("the table is locked"));

    expect(await engine.sync()).toMatchObject({ complete: true });

    expect(await cloud.get(id)).not.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("the table is locked"));
    warn.mockRestore();
  });
});
