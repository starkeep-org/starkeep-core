/**
 * The limit of one answer on Drive's channel. Records are loaded before anyone
 * knows their size, so only the last cut keeps the limit there. The app rows
 * have their tests beside the cloud's store, which measures them.
 */
import { describe, expect, it } from "vitest";
import { createDataRecord, createHLCClock } from "@starkeep/protocol-primitives";
import { MockDatabaseAdapter, MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import { MAX_ANSWER_BYTES, bytesInReply } from "../src/answer-size.js";
import { createSyncEngine } from "../src/sync-engine.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import type { SyncExchangeResponse } from "../src/types.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";

describe("records with long metadata and their labels", () => {
  it("reach a new device in several answers, each within the limit", async () => {
    let now = 1_000;
    const wallClockFunction = () => now++;
    const phone = createHLCClock({ nodeId: "phone", wallClockFunction });
    const cloud = new MockDatabaseAdapter();
    const laptop = new MockDatabaseAdapter();
    await cloud.init();
    await laptop.init();
    // 50 records fill two answers and a half.
    const text = "x".repeat(MAX_ANSWER_BYTES / 20);
    const ids = [];
    for (let i = 0; i < 50; i += 1) {
      const record = createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: `hash-${i}`,
          objectStorageKey: "",
          mimeType: "image/jpeg",
          sizeBytes: 0,
        },
        phone,
      );
      await cloud.put(record);
      await cloud.putMetadata("image/jpeg", { recordId: record.id, camera_model: `${i}${text}` });
      await cloud.upsertLabels([
        {
          recordId: record.id,
          appId: "photos",
          key: "favourite",
          value: "",
          recordType: "image/jpeg",
          hlc: phone.now(),
        },
      ]);
      ids.push(record.id);
    }
    const responder = createInProcessSyncTransport({
      databaseAdapter: cloud,
      clock: createHLCClock({ nodeId: "cloud", wallClockFunction }),
      objectStorage: new MockObjectStorageAdapter(),
    });
    const answers: SyncExchangeResponse[] = [];
    const engine = createSyncEngine({
      localDatabaseAdapter: laptop,
      localObjectStorage: new MockObjectStorageAdapter(),
      remoteObjectStorage: new MockObjectStorageAdapter(),
      transport: {
        async exchange(request) {
          const answer = await responder.exchange(request);
          answers.push(answer);
          return answer;
        },
      },
      clock: createHLCClock({ nodeId: "laptop", wallClockFunction }),
      syncState: createMemorySyncStateStore(),
      residency: { decide: async () => ({ decision: "decline", reason: "none" }) } as never,
    });

    expect(await engine.sync()).toMatchObject({ complete: true });

    const sizes = answers.map(({ records, labels }) => bytesInReply([records, labels]));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
    expect(answers.filter(({ records }) => records.length > 0).length).toBe(3);
    const labels = await laptop.getLabelsByRecordIds(ids);
    for (const [i, id] of ids.entries()) {
      const metadata = await laptop.getMetadata("image", id);
      expect((metadata?.["camera_model"] as string).length).toBe(`${i}`.length + text.length);
      expect(labels.get(id)).toHaveLength(1);
    }
  });
});
