/**
 * Rows-only sync: `downloadFiles: false` moves every row and label both ways
 * and downloads no file, and the files stay owed to the next full sync.
 *
 * A phone on mobile data syncs this way. The danger is a file nobody asks for
 * again: the rows watermark passes the row, so only the bytes watermark still
 * records that its file is owed.
 */

import { describe, expect, it } from "vitest";
import { createDataRecord, generateId, type StarkeepId } from "@starkeep/protocol-primitives";
import { createSyncEngine } from "../src/sync-engine.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import type { ResidencyHooks, SyncStateStore } from "../src/types.js";
import { buildSide } from "./sync-test-harness/side.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import { createTestUploaderClock } from "./sync-test-harness/uploader-clock.js";

type Side = Awaited<ReturnType<typeof buildSide>>;

async function setup(
  options: { syncState?: SyncStateStore; residency?: ResidencyHooks; maxItems?: number } = {},
) {
  let t = 0;
  const wallClock = () => t++;
  const cloud = await buildSide({ role: "cloud", nodeId: "cloud", wallClock, appId: "photos" });
  const phone = await buildSide({ role: "local", nodeId: "phone", wallClock, appId: "photos" });
  const syncState = options.syncState ?? createMemorySyncStateStore();
  const engine = createSyncEngine({
    localDatabaseAdapter: phone.db,
    localObjectStorage: phone.storage,
    remoteObjectStorage: cloud.storage,
    transport: createInProcessSyncTransport({
      databaseAdapter: cloud.db,
      clock: cloud.clock,
      objectStorage: cloud.storage,
      syncCommonRecords: true,
    }),
    clock: phone.clock,
    syncState,
    syncCommonRecords: true,
    uploaderTimers: createTestUploaderClock(),
    ...(options.residency ? { residency: options.residency } : {}),
    ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
  });
  return { cloud, phone, syncState, engine };
}

async function seedFile(side: Side): Promise<{ id: StarkeepId; key: string }> {
  const id = generateId() as StarkeepId;
  const key = `common-data/image/${id}`;
  await side.storage.put(key, new Uint8Array(8));
  await side.db.put({
    ...createDataRecord(
      {
        type: "image/jpeg",
        originAppId: "photos",
        contentHash: `sha256:${id}`,
        objectStorageKey: key,
        mimeType: "image/jpeg",
        sizeBytes: 8,
      },
      side.clock,
    ),
    id,
  });
  return { id, key };
}

describe("a rows-only sync", () => {
  it("receives rows without their files, reports complete, and a full sync then downloads the files", async () => {
    const f = await setup();
    const first = await seedFile(f.cloud);
    const second = await seedFile(f.cloud);

    const rowsOnly = await f.engine.sync({ downloadFiles: false });
    expect(rowsOnly).toMatchObject({ applied: 2, complete: true, stalled: false });
    expect(await f.phone.db.get(first.id)).not.toBeNull();
    expect(await f.phone.storage.has(first.key)).toBe(false);
    expect(await f.phone.storage.has(second.key)).toBe(false);

    await f.engine.sync();
    expect(await f.phone.storage.has(first.key)).toBe(true);
    expect(await f.phone.storage.has(second.key)).toBe(true);
  });

  it("downloads nothing in either round when it has rows of its own to send", async () => {
    // With a backlog, `sync()` pulls first and pushes second. Both rounds must
    // honor the option.
    const f = await setup();
    const theirs = await seedFile(f.cloud);
    const mine = await seedFile(f.phone);

    const result = await f.engine.sync({ downloadFiles: false });

    expect(result).toMatchObject({ rounds: 2, shipped: 1, complete: true });
    expect(await f.cloud.db.get(mine.id)).not.toBeNull();
    expect(await f.phone.storage.has(theirs.key)).toBe(false);

    await f.engine.sync();
    expect(await f.phone.storage.has(theirs.key)).toBe(true);
  });

  it("sends a label the device added, then its removal", async () => {
    const f = await setup();
    const { id } = await seedFile(f.phone);
    const albumLabel = async () =>
      (await f.cloud.db.queryLabelsSince({}, 10)).rows.find((l) => l.recordId === id);
    const label = {
      recordId: id,
      recordType: "image/jpeg",
      nodeId: "phone",
      appId: "photos",
      key: "album",
      value: "a1",
      createdAt: f.phone.clock.now(),
      deletedAt: null,
    };
    await f.phone.db.putLabel({ ...label, updatedAt: f.phone.clock.now() });
    await f.engine.sync({ downloadFiles: false });
    expect(await albumLabel()).toMatchObject({ value: "a1", deletedAt: null });

    const removedAt = f.phone.clock.now();
    await f.phone.db.putLabel({ ...label, updatedAt: removedAt, deletedAt: removedAt });
    await f.engine.sync({ downloadFiles: false });
    expect((await albumLabel())!.deletedAt).not.toBeNull();
  });

  it("receives a label the peer added, then its removal, and no file", async () => {
    const f = await setup();
    const { id, key } = await seedFile(f.cloud);
    const albumLabel = async () =>
      (await f.phone.db.queryLabelsSince({}, 10)).rows.find((l) => l.recordId === id);
    const label = {
      recordId: id,
      recordType: "image/jpeg",
      nodeId: "cloud",
      appId: "photos",
      key: "album",
      value: "a1",
      createdAt: f.cloud.clock.now(),
      deletedAt: null,
    };
    await f.cloud.db.putLabel({ ...label, updatedAt: f.cloud.clock.now() });
    await f.engine.sync({ downloadFiles: false });
    expect(await albumLabel()).toMatchObject({ value: "a1", deletedAt: null });

    const removedAt = f.cloud.clock.now();
    await f.cloud.db.putLabel({ ...label, updatedAt: removedAt, deletedAt: removedAt });
    await f.engine.sync({ downloadFiles: false });
    expect((await albumLabel())!.deletedAt).not.toBeNull();
    expect(await f.phone.storage.has(key)).toBe(false);
  });

  it("keeps files owed across many rounds and several rows-only syncs", async () => {
    const f = await setup({ maxItems: 2 });
    const files = [];
    for (let i = 0; i < 5; i += 1) files.push(await seedFile(f.cloud));
    await f.engine.sync({ downloadFiles: false });
    files.push(await seedFile(f.cloud));
    await f.engine.sync({ downloadFiles: false });

    await f.engine.sync();
    for (const { key } of files) expect(await f.phone.storage.has(key)).toBe(true);
  });

  it("leaves the bytes watermark where a full sync put it", async () => {
    const f = await setup();
    await seedFile(f.cloud);
    await f.engine.sync();
    const before = await f.syncState.getByteWatermarks();
    expect(before!["cloud"]).toBeDefined();

    await seedFile(f.cloud);
    await f.engine.sync({ downloadFiles: false });

    expect(await f.syncState.getByteWatermarks()).toEqual(before);
  });

  it("starts an upgraded node's bytes watermark at the rows it already had, not at the rows it receives", async () => {
    // A node whose state predates the bytes watermark seeds it from its rows
    // watermark. A rows-only sync moves the rows watermark, so it seeds first.
    const f = await setup();
    await seedFile(f.cloud);
    await f.engine.sync();
    const upgraded = createMemorySyncStateStore();
    await upgraded.setWatermarks(await f.syncState.getWatermarks());
    const engine = createSyncEngine({
      localDatabaseAdapter: f.phone.db,
      localObjectStorage: f.phone.storage,
      remoteObjectStorage: f.cloud.storage,
      transport: createInProcessSyncTransport({
        databaseAdapter: f.cloud.db,
        clock: f.cloud.clock,
        objectStorage: f.cloud.storage,
        syncCommonRecords: true,
      }),
      clock: f.phone.clock,
      syncState: upgraded,
      syncCommonRecords: true,
      uploaderTimers: createTestUploaderClock(),
    });
    const owed = await seedFile(f.cloud);

    await engine.sync({ downloadFiles: false });
    expect(await f.phone.storage.has(owed.key)).toBe(false);
    await engine.sync();
    expect(await f.phone.storage.has(owed.key)).toBe(true);
  });

  it("leaves the files of an inbound repair owed after the repair itself finishes", async () => {
    // The rows half of a repair finishes in a rows-only sync and retires the
    // floor, which is all that would have told a full sync to look again.
    const f = await setup();
    const lost = await seedFile(f.cloud);
    await f.engine.sync();
    await f.phone.storage.delete(lost.key);
    await f.syncState.setInboundFloors({
      cloud: { wallTime: 0, counter: 0, nodeId: "cloud" },
    });

    await f.engine.sync({ downloadFiles: false });
    expect(await f.syncState.getInboundFloors()).toEqual({});
    expect(await f.phone.storage.has(lost.key)).toBe(false);

    await f.engine.sync();
    expect(await f.phone.storage.has(lost.key)).toBe(true);
  });

  it("asks the residency policy about no file, and counts none as declined", async () => {
    let decisions = 0;
    const f = await setup({
      residency: {
        decide: () => {
          decisions += 1;
          return { decision: "elide", reason: "not-wanted" } as never;
        },
      } as ResidencyHooks,
    });
    await seedFile(f.cloud);

    const result = await f.engine.sync({ downloadFiles: false });

    expect(decisions).toBe(0);
    expect(result.elided).toBe(0);
  });

  it("is not stuck behind a file that would fail to download", async () => {
    const f = await setup();
    const broken = await seedFile(f.cloud);
    await f.cloud.storage.delete(broken.key);
    expect(await f.engine.sync({ downloadFiles: false })).toMatchObject({
      complete: true,
      stalled: false,
    });
  });
});

describe("a round whose file scan fails", () => {
  // `models/bytes-finding-scan-*.cfg` in `specs/exchange-round`. The rows still
  // apply and the rows watermark still moves, so the files must stay owed.
  async function failFileScanOnce(f: Awaited<ReturnType<typeof setup>>): Promise<void> {
    const real = f.phone.db.querySince.bind(f.phone.db);
    f.phone.db.querySince = async () => {
      throw new Error("file scan failed");
    };
    // Pull-only, so the file scan is the only reader of `querySince`.
    const result = await f.engine.exchange({ push: false });
    f.phone.db.querySince = real;
    // The round says work is stuck, so `sync()` does not report it complete.
    expect(result.blocked).toBe(true);
  }

  it("leaves a new node's files owed", async () => {
    const f = await setup();
    const owed = await seedFile(f.cloud);
    await failFileScanOnce(f);
    expect(await f.phone.db.get(owed.id)).not.toBeNull();
    await f.engine.sync();
    expect(await f.phone.storage.has(owed.key)).toBe(true);
  });

  it("leaves a repair's files owed", async () => {
    const f = await setup();
    const lost = await seedFile(f.cloud);
    await f.engine.sync();
    await f.phone.storage.delete(lost.key);
    // Lost outright, as a damaged database loses it: no tombstone, so only the
    // repair brings the row back.
    (f.phone.db as unknown as { store: Map<string, unknown> }).store.delete(lost.id);
    await f.syncState.setInboundFloors({
      cloud: { wallTime: 0, counter: 0, nodeId: "cloud" },
    });
    await failFileScanOnce(f);
    expect(await f.phone.db.get(lost.id)).not.toBeNull();
    expect(await f.phone.storage.has(lost.key)).toBe(false);
    await f.engine.sync();
    expect(await f.phone.storage.has(lost.key)).toBe(true);
  });
});
