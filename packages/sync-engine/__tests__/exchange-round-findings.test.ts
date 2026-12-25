import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import { describe, it, expect } from "vitest";
import {
  createDataRecord,
  createHLCClock,
  generateId,
  serializeHLC,
  type HLCClock,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { createSyncEngine } from "../src/sync-engine.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import { FILE_RECORDS_TABLE, makeMockAppSource } from "./sync-test-harness/mock-app-source.js";
import { failingDirectMethod } from "./sync-test-harness/failure-injection.js";
import { buildSide } from "./sync-test-harness/side.js";

/**
 * Replays of the counterexamples TLC found in `specs/exchange-round`.
 *
 * The responder applies a shipment one statement at a time, and each write
 * raises its author's coverage. It used to apply every record, then every
 * label, so between the last record and the first label the cloud reported
 * coverage over a label it did not hold yet, whenever that label's HLC sat
 * below one of the records. A label written before the next photo was
 * imported was enough (finding 1). A batch of labels sharing one HLC opens the
 * same window inside itself: the first row lifts coverage to the whole
 * timestamp (finding 2).
 *
 * Two ways such a window becomes permanent:
 *
 *   1. The round dies inside it. sync() pulls before it pushes whenever it owes
 *      the peer something, the pull reports coverage over the missing rows, and
 *      the push then scans above them. They never reach the cloud.
 *   2. Another device reads inside it. It advances its watermark past the
 *      missing rows, and is never offered them again.
 *
 * Each finding has a test for each route. The responder now applies in merged
 * per-author HLC order (fix B in `specs/exchange-round/FIXES.md`), so the two
 * tests for finding 1 are ordinary ones. The two for finding 2 are still
 * `it.fails`: they assert the correct outcome and currently fail. Fix C keeps
 * an HLC whole and makes them pass, and vitest then flags them for the
 * `.fails` to be removed.
 *
 * Finding 3, the lost update, is fixed by `putSnapshot` and a guarded
 * `putLabel` (fix A), so its test is an ordinary one.
 *
 * Finding 4 is on the requester, and no path in the code reached it; its
 * replay builds the shape by hand, and fix E makes it pass.
 *
 * Finding 6 has its own block at the end of the file.
 */
describe("exchange round: findings from the TLA+ model", () => {
  type Side = Awaited<ReturnType<typeof buildSide>>;

  async function seedRecord(side: Side): Promise<StarkeepId> {
    const id = generateId() as StarkeepId;
    await side.db.put({
      ...createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: "sha256:x",
          objectStorageKey: "",
          mimeType: "application/octet-stream",
          sizeBytes: 0,
        },
        side.clock,
      ),
      id,
    });
    return id;
  }

  async function seedLabel(side: Side, recordId: StarkeepId): Promise<void> {
    await side.db.upsertLabels([
      {
        recordId,
        appId: "photos",
        key: "favourite",
        value: "",
        recordType: "image/jpeg",
        hlc: side.clock.now(),
      },
    ]);
  }

  function engineFor(device: Side, cloud: Side) {
    const transport = createInProcessSyncTransport({
      databaseAdapter: cloud.db,
      clock: cloud.clock,
      objectStorage: cloud.storage,
      syncCommonRecords: true,
    });
    return createSyncEngine({
      localDatabaseAdapter: device.db,
      localObjectStorage: device.storage,
      remoteObjectStorage: cloud.storage,
      transport,
      clock: device.clock,
      syncState: createMemorySyncStateStore(),
      syncCommonRecords: true,
    });
  }

  async function sides(...nodeIds: string[]) {
    let t = 0;
    const wallClock = () => t++;
    const out: Record<string, Side> = {};
    for (const nodeId of nodeIds) {
      out[nodeId] = await buildSide({
        role: nodeId === "C" ? "cloud" : "local",
        nodeId,
        wallClock,
        appId: "photos",
      });
    }
    return out;
  }

  /** Photo, then a label on it, then the next photo: label HLC between the two records. */
  async function photoLabelPhoto(device: Side): Promise<StarkeepId> {
    const first = await seedRecord(device);
    await seedLabel(device, first);
    await seedRecord(device);
    return first;
  }

  async function cloudLabels(cloud: Side, recordId: StarkeepId) {
    return (await cloud.db.getLabelsByRecordIds([recordId])).get(recordId) ?? [];
  }

  // models/finding-crash.cfg
  it("a round that dies between records and labels does not lose the label", async () => {
    const { L, C } = await sides("L", "C");
    const labelled = await photoLabelPhoto(L);

    // The Lambda dies at the label write. Before fix B it died with both
    // records applied, and coverage already over the label.
    const putLabel = C.db.putLabel.bind(C.db);
    let dead = true;
    C.db.putLabel = async (label) => {
      if (dead) throw new Error("Lambda timed out");
      return putLabel(label);
    };
    const engine = engineFor(L, C);
    await expect(engine.exchange()).rejects.toThrow("Lambda timed out");
    dead = false;

    const result = await engine.sync();
    expect(result.complete).toBe(true);

    expect(await cloudLabels(C, labelled)).toHaveLength(1);
  });

  // models/finding-concurrent.cfg
  it("a device reading mid-apply is not left without the label", async () => {
    const { L, M, C } = await sides("L", "M", "C");
    const labelled = await photoLabelPhoto(L);

    // Hold L's round at its label write. Before fix B both records had
    // landed by then, and M was shipped the later one.
    const putLabel = C.db.putLabel.bind(C.db);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reachedLabels!: () => void;
    const atLabels = new Promise<void>((resolve) => (reachedLabels = resolve));
    C.db.putLabel = async (label) => {
      reachedLabels();
      await gate;
      return putLabel(label);
    };

    const lRound = engineFor(L, C).exchange();
    await atLabels;
    const m = engineFor(M, C);
    await m.sync(); // M reads the cloud inside the window.
    release();
    await lRound;

    // However long M keeps syncing, it is never offered the label.
    await m.sync();
    await m.sync();
    expect(await cloudLabels(C, labelled)).toHaveLength(1);
    expect((await M.db.getLabelsByRecordIds([labelled])).get(labelled) ?? []).toHaveLength(1);
  });

  // models/finding-batch-crash.cfg
  //
  // A batch of labels shares one HLC (`sdk.setLabels` takes one `clock.now()`
  // for the whole call), and the responder writes it one row per transaction.
  // The first row lifts coverage to that HLC, so a round that dies mid-batch
  // hides the rest of it from the pull-first round. No record is involved.
  // Expected to fail until STA-364 is fixed.
  it.fails("a round that dies mid-batch does not lose the rest of the batch", async () => {
    const { L, C } = await sides("L", "C");
    const id = await seedRecord(L);
    const engine = engineFor(L, C);
    await engine.sync();

    const hlc = L.clock.now();
    await L.db.upsertLabels(
      ["a", "b", "c"].map((value) => ({
        recordId: id,
        appId: "photos",
        key: "faces",
        value,
        recordType: "image/jpeg",
        hlc,
      })),
    );
    const putLabel = C.db.putLabel.bind(C.db);
    let writes = 0;
    C.db.putLabel = async (label) => {
      writes += 1;
      if (writes === 2) throw new Error("Lambda timed out");
      return putLabel(label);
    };
    await expect(engine.exchange()).rejects.toThrow("Lambda timed out");

    const result = await engine.sync();
    expect(result.complete).toBe(true);
    expect(await cloudLabels(C, id)).toHaveLength(3);
  });

  // models/finding-batch-concurrent.cfg
  //
  // The same batch, with another device reading between its first and second
  // row instead of a crash. The reader receives the first row, advances its
  // watermark to the batch's HLC, and the rest of the batch sits at that HLC,
  // which no later scan above the watermark returns.
  // Expected to fail until STA-364 is fixed.
  it.fails("a device reading mid-batch is not left without the rest of the batch", async () => {
    const { L, M, C } = await sides("L", "M", "C");
    const id = await seedRecord(L);
    const engine = engineFor(L, C);
    await engine.sync();

    const hlc = L.clock.now();
    await L.db.upsertLabels(
      ["a", "b", "c"].map((value) => ({
        recordId: id,
        appId: "photos",
        key: "faces",
        value,
        recordType: "image/jpeg",
        hlc,
      })),
    );

    // Hold L's round at the batch's second row, after the first landed.
    const putLabel = C.db.putLabel.bind(C.db);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reachedSecond!: () => void;
    const atSecond = new Promise<void>((resolve) => (reachedSecond = resolve));
    let writes = 0;
    C.db.putLabel = async (label) => {
      writes += 1;
      if (writes === 2) {
        reachedSecond();
        await gate;
      }
      return putLabel(label);
    };

    const lRound = engine.exchange();
    await atSecond;
    const m = engineFor(M, C);
    await m.sync(); // M reads the cloud inside the batch.
    release();
    await lRound;

    await m.sync();
    await m.sync();
    expect(await cloudLabels(C, id)).toHaveLength(3);
    expect((await M.db.getLabelsByRecordIds([id])).get(id) ?? []).toHaveLength(3);
  });

  // models/finding-device-batch.cfg
  //
  // The requester carries on past a row that will not apply, and advances
  // the author's watermark only as far as the rows before it. It used to take
  // the row just before, and when that row shared the failed row's HLC the
  // watermark claimed the failed row, which no later scan above it returned.
  // No path in the code reached this (only a record can fail on a device, and
  // a record sorts first among rows sharing its HLC), so two records stamped
  // with one HLC stand in for whatever first would. Fix E stops below the
  // whole HLC.
  it("a device that fails one row of an HLC is offered it again", async () => {
    const { A, M, C } = await sides("A", "M", "C");
    const hlc = A.clock.now();
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 2; i++) {
      const id = generateId() as StarkeepId;
      const base = createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: "sha256:x",
          objectStorageKey: "",
          mimeType: "application/octet-stream",
          sizeBytes: 0,
        },
        A.clock,
      );
      await A.db.put({ ...base, id, updatedAt: hlc });
      ids.push(id);
    }
    await engineFor(A, C).sync();

    // M's second write of the HLC fails once.
    const putSnapshot = M.db.putSnapshot.bind(M.db);
    let writes = 0;
    M.db.putSnapshot = async (record, options) => {
      writes += 1;
      if (writes === 2) throw new Error("[test] injected put failure");
      return putSnapshot(record, options);
    };
    const m = engineFor(M, C);
    await m.sync();
    await m.sync();
    await m.sync();

    for (const id of ids) expect(await M.db.get(id), id).not.toBeNull();
  });

  // models/finding-lww-race.cfg
  //
  // The responder reads a row and writes it in separate transactions. A round
  // that read the row before another round wrote a newer version must not
  // overwrite that version.
  it("a concurrent older write does not overwrite a newer one on the cloud", async () => {
    const { A, B, C } = await sides("A", "B", "C");
    const id = await seedRecord(A);
    await engineFor(A, C).sync();
    await engineFor(B, C).sync();

    // Both devices edit the record offline; B's edit is the newer.
    const edit = async (side: Side) => {
      const current = (await side.db.get(id))!;
      await side.db.put({ ...current, updatedAt: side.clock.now(), version: current.version + 1 });
    };
    await edit(A);
    await edit(B);
    const newest = (await B.db.get(id))!.updatedAt;

    // Hold A's round between the responder's get and its write.
    const putSnapshot = C.db.putSnapshot.bind(C.db);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reachedPut!: () => void;
    const atPut = new Promise<void>((resolve) => (reachedPut = resolve));
    let held = false;
    C.db.putSnapshot = async (record, options) => {
      if (!held && record.id === id && record.updatedAt.nodeId === "A") {
        held = true;
        reachedPut();
        await gate;
      }
      return putSnapshot(record, options);
    };

    const aRound = engineFor(A, C).exchange();
    await atPut;
    const b = engineFor(B, C);
    await b.sync(); // B's newer edit lands while A's put is held.
    release();
    await aRound;

    await b.sync();
    await engineFor(A, C).sync();
    expect((await C.db.get(id))!.updatedAt).toEqual(newest);
  });

  /** The ids whose image metadata is live, that is, not tombstoned. */
  async function liveMetadataIds(side: Side): Promise<string[]> {
    const result = await side.db.queryCommonData(
      { kind: "metadata", category: "image" },
      {
        mode: "rows",
        table: "record_image_metadata",
        select: ["record_id"],
        joins: [],
        where: [],
        order: [],
        limit: 10,
        pageToken: null,
        include: [],
      },
    );
    if (result.mode !== "rows") throw new Error("expected rows");
    return result.rows.map((r) => String(r["record_id"]));
  }

  // The responder merges again when its write is refused. A tombstone that then
  // loses must not cascade to the metadata: the cascade follows the row the
  // cloud holds after the write, not the snapshot that lost.
  it("a tombstone kept out by a newer live row leaves the cloud's metadata live", async () => {
    const { A, B, C } = await sides("A", "B", "C");
    const id = await seedRecord(A);
    await engineFor(A, C).sync();
    await engineFor(B, C).sync();
    await C.db.putMetadata("image/jpeg", { recordId: id, width: 4032 });

    // A deletes offline. B holds a restore from after the deletion.
    await A.db.delete(id, A.clock.now());
    const current = (await B.db.get(id))!;
    const restored = B.clock.now();
    await B.db.put({ ...current, liveSince: restored, updatedAt: restored });
    const newest = (await B.db.get(id))!.updatedAt;

    // Hold A's tombstone between the responder's get and its write.
    const putSnapshot = C.db.putSnapshot.bind(C.db);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reachedWrite!: () => void;
    const atWrite = new Promise<void>((resolve) => (reachedWrite = resolve));
    let held = false;
    C.db.putSnapshot = async (record, options) => {
      if (!held && record.id === id && record.updatedAt.nodeId === "A") {
        held = true;
        reachedWrite();
        await gate;
      }
      return putSnapshot(record, options);
    };

    const aRound = engineFor(A, C).exchange();
    await atWrite;
    await engineFor(B, C).sync(); // B's live row lands while A's write is held.
    release();
    await aRound;

    const stored = (await C.db.get(id))!;
    expect(stored.updatedAt).toEqual(newest);
    expect(stored.deletedAt).toBeNull();
    expect(await liveMetadataIds(C)).toEqual([id]);
  });

  // A local restore can land between the requester's inbound get and its
  // write; the device keeps the restore, does not cascade the losing
  // tombstone to its metadata, does not count the row as applied, and the
  // restore still reaches the cloud.
  it("a local restore landing mid-apply survives an older inbound tombstone", async () => {
    const { A, L, C } = await sides("A", "L", "C");
    const id = await seedRecord(A);
    await engineFor(A, C).sync();
    const lEngine = engineFor(L, C);
    await lEngine.sync();
    await L.db.putMetadata("image/jpeg", { recordId: id, width: 4032 });

    await A.db.delete(id, A.clock.now());
    await engineFor(A, C).sync();

    // The restore lands inside the apply, after the inbound loop's get.
    const putSnapshot = L.db.putSnapshot.bind(L.db);
    let edited = false;
    L.db.putSnapshot = async (record, options) => {
      if (!edited && record.id === id) {
        edited = true;
        const current = (await L.db.get(id))!;
        const restored = L.clock.now();
        await L.db.put({ ...current, liveSince: restored, updatedAt: restored });
      }
      return putSnapshot(record, options);
    };

    const result = await lEngine.exchange();
    expect(edited).toBe(true);
    expect(result.applied).toBe(0);
    const local = (await L.db.get(id))!;
    expect(local.deletedAt).toBeNull();
    expect(await liveMetadataIds(L)).toEqual([id]);

    await lEngine.sync();
    expect((await C.db.get(id))!.updatedAt).toEqual(local.updatedAt);
  });

  // Control: with nothing interleaved, the same writes sync completely.
  it("the same writes sync completely when nothing interleaves", async () => {
    const { L, M, C } = await sides("L", "M", "C");
    const labelled = await photoLabelPhoto(L);
    await engineFor(L, C).sync();
    await engineFor(M, C).sync();
    expect(await cloudLabels(C, labelled)).toHaveLength(1);
    expect((await M.db.getLabelsByRecordIds([labelled])).get(labelled) ?? []).toHaveLength(1);
  });
});

/**
 * Finding 6: a side reads its tables one after the other, and another writer
 * stores a row in a table that was already read, then a row in a later one. The
 * shipment holds the second row without the first, and the receiver's mark
 * passes both.
 */
describe("exchange round: a write between two table scans", () => {
  type Side = Awaited<ReturnType<typeof buildSide>>;

  /**
   * Run `write` once, before the first call of the scan `method` that `when`
   * accepts. A scan for no row or one row is a check and ships nothing, so it
   * does not count.
   */
  function writeBefore<T extends object>(
    store: T,
    method: keyof T & string,
    write: () => Promise<void>,
    when: (...args: unknown[]) => boolean = () => true,
  ): T {
    let done = false;
    return new Proxy(store, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          if (prop === method && !done && Number(args.at(-1)) > 1 && when(...args)) {
            done = true;
            await write();
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  }

  /** A photo, then its label, each at its own time of one writer. */
  async function writeLabelledPhoto(db: Side["db"], clock: HLCClock): Promise<StarkeepId> {
    const photo = {
      ...createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: "sha256:x",
          objectStorageKey: "",
          mimeType: "application/octet-stream",
          sizeBytes: 0,
        },
        clock,
      ),
      id: generateId() as StarkeepId,
    };
    await db.put(photo);
    await db.upsertLabels([
      {
        recordId: photo.id,
        appId: "photos",
        key: "favourite",
        value: "",
        recordType: "image/jpeg",
        hlc: clock.now(),
      },
    ]);
    return photo.id;
  }

  async function driveSides() {
    let t = 0;
    const wallClock = () => t++;
    const side = (role: "local" | "cloud", nodeId: string) =>
      buildSide({ role, nodeId, wallClock, appId: "photos" });
    return {
      device: await side("local", "L"),
      cloud: await side("cloud", "C"),
      // Another container over the cloud's store, with a clock of its own.
      other: createHLCClock({ nodeId: "C2", wallClockFunction: wallClock }),
    };
  }

  function driveEngine(
    device: Side,
    cloud: Side,
    stores: { local?: Side["db"]; cloud?: Side["db"] },
  ) {
    return createSyncEngine({
      localDatabaseAdapter: stores.local ?? device.db,
      localObjectStorage: device.storage,
      remoteObjectStorage: cloud.storage,
      transport: createInProcessSyncTransport({
        databaseAdapter: stores.cloud ?? cloud.db,
        clock: cloud.clock,
        objectStorage: cloud.storage,
        syncCommonRecords: true,
      }),
      clock: device.clock,
      syncState: createMemorySyncStateStore(),
      syncCommonRecords: true,
    });
  }

  it("a photo stored in the cloud between the reads of photos and labels arrives", async () => {
    const { device, cloud, other } = await driveSides();
    await writeLabelledPhoto(cloud.db, other);
    let late!: StarkeepId;
    const reads = writeBefore(cloud.db, "queryLabelsSince", async () => {
      late = await writeLabelledPhoto(cloud.db, other);
    });

    const engine = driveEngine(device, cloud, { cloud: reads });
    await engine.sync();
    await engine.sync();

    expect((await device.db.getLabelsByRecordIds([late])).get(late) ?? []).toHaveLength(1);
    expect(await device.db.get(late)).not.toBeNull();
  });

  // STA-364: a restore writes the photo and then its labels under one time, in
  // two transactions. The photo alone lifts the mark to that time.
  it.fails("a photo restored in the cloud while a device reads keeps its label", async () => {
    const { device, cloud, other } = await driveSides();
    const id = await writeLabelledPhoto(cloud.db, other);
    const engine = driveEngine(device, cloud, {});
    await engine.sync();
    const deletedAt = other.now();
    await cloud.db.delete(id, deletedAt);
    await cloud.db.tombstoneLabelsForRecord(id, deletedAt);
    await engine.sync();

    const restoredAt = other.now();
    const deleted = (await cloud.db.get(id))!;
    await cloud.db.put({
      ...deleted,
      deletedAt: null,
      liveSince: restoredAt,
      updatedAt: restoredAt,
    });
    await engine.sync();
    await cloud.db.restoreLabelsForRecord(id, deletedAt, restoredAt);
    await engine.sync();

    expect((await device.db.get(id))!.deletedAt).toBeNull();
    expect((await device.db.getLabelsByRecordIds([id])).get(id) ?? []).toHaveLength(1);
  });

  it("a photo stored on the device between its own reads reaches the cloud", async () => {
    const { device, cloud } = await driveSides();
    await writeLabelledPhoto(device.db, device.clock);
    let late!: StarkeepId;
    const reads = writeBefore(device.db, "queryLabelsSince", async () => {
      late = await writeLabelledPhoto(device.db, device.clock);
    });

    const engine = driveEngine(device, cloud, { local: reads });
    await engine.sync();
    await engine.sync();

    expect((await cloud.db.getLabelsByRecordIds([late])).get(late) ?? []).toHaveLength(1);
    expect(await cloud.db.get(late)).not.toBeNull();
  });

  it.each([
    ["two of an app's tables", "photos"],
    ["an app's table and its file index", FILE_RECORDS_TABLE],
  ])("an app's row stored in the cloud between the reads of %s arrives", async (_name, later) => {
    const { device, cloud, other } = await driveSides();
    const tables = ["albums", "photos", FILE_RECORDS_TABLE].map((name) => ({
      name,
      pkColumns: ["id"],
    }));
    const onDevice = makeMockAppSource("photos", tables);
    const inCloud = makeMockAppSource("photos", tables);
    const insert = async (table: string, id: string) => {
      const timestamp = other.now();
      const row = { id, updated_at: serializeHLC(timestamp), deleted_at: null };
      const entry = {
        appId: "photos",
        table,
        op: "insert" as const,
        where: { id },
        row,
        timestamp,
      };
      await inCloud.applier.apply(entry);
    };
    await insert("albums", "first");
    await insert(later, "first");
    // The check of files reads the file index by itself, so the write waits
    // for the scan of the albums.
    let albumsRead = false;
    const reads = writeBefore(
      inCloud.applier,
      "scanSince",
      async () => {
        await insert("albums", "late");
        await insert(later, "late");
      },
      (_appId, table) => {
        if (table === "albums") albumsRead = true;
        return albumsRead && table === later;
      },
    );

    const engine = createSyncEngine({
      localDatabaseAdapter: device.db,
      localObjectStorage: device.storage,
      remoteObjectStorage: cloud.storage,
      transport: createInProcessSyncTransport({
        databaseAdapter: cloud.db,
        clock: cloud.clock,
        objectStorage: cloud.storage,
        appSyncableSource: { namespaces: inCloud.namespaces, applier: reads },
        syncCommonRecords: false,
      }),
      clock: device.clock,
      syncState: createMemorySyncStateStore(),
      appSyncableSource: { namespaces: onDevice.namespaces, applier: onDevice.applier },
      syncCommonRecords: false,
    });
    await engine.sync();
    await engine.sync();

    expect([...onDevice.rows.keys()].sort()).toEqual(
      ["albums::first", "albums::late", `${later}::first`, `${later}::late`]
        .map((key) => `photos::${key}`)
        .sort(),
    );
  });

  // The later table's last row is the newest one of its writer, so the row
  // also arrives only when the device read the marks of that table.
  it.each([
    ["two of an app's tables", "photos"],
    ["an app's table and its file index", FILE_RECORDS_TABLE],
  ])("an app's row stored on the device between its reads of %s arrives", async (_name, later) => {
    const { device, cloud } = await driveSides();
    const tables = ["albums", "photos", FILE_RECORDS_TABLE].map((name) => ({
      name,
      pkColumns: ["id"],
    }));
    const onDevice = makeMockAppSource("photos", tables);
    const inCloud = makeMockAppSource("photos", tables);
    const insert = async (table: string, id: string) => {
      const timestamp = device.clock.now();
      const row = { id, updated_at: serializeHLC(timestamp), deleted_at: null };
      await onDevice.applier.apply({
        appId: "photos",
        table,
        op: "insert",
        where: { id },
        row,
        timestamp,
      });
    };
    await insert("albums", "first");
    await insert(later, "first");
    let albumsRead = false;
    const reads = writeBefore(
      onDevice.applier,
      "scanSince",
      async () => {
        await insert("albums", "late");
        await insert(later, "late");
      },
      (_appId, table) => {
        if (table === "albums") albumsRead = true;
        return albumsRead && table === later;
      },
    );

    const engine = createSyncEngine({
      localDatabaseAdapter: device.db,
      localObjectStorage: device.storage,
      remoteObjectStorage: cloud.storage,
      transport: createInProcessSyncTransport({
        databaseAdapter: cloud.db,
        clock: cloud.clock,
        objectStorage: cloud.storage,
        appSyncableSource: { namespaces: inCloud.namespaces, applier: inCloud.applier },
        syncCommonRecords: false,
      }),
      clock: device.clock,
      syncState: createMemorySyncStateStore(),
      appSyncableSource: { namespaces: onDevice.namespaces, applier: reads },
      syncCommonRecords: false,
    });
    await engine.sync();
    await engine.sync();

    expect([...inCloud.rows.keys()].sort()).toEqual(
      ["albums::first", "albums::late", `${later}::first`, `${later}::late`]
        .map((key) => `photos::${key}`)
        .sort(),
    );
  });

  // Each round holds back the newest row, and that must not ask for another
  // round: a writer that never pauses would keep the sync running.
  it.each(["cloud", "device"] as const)(
    "a writer that stores a photo before every read in the %s does not prolong the sync",
    async (where) => {
      const { device, cloud, other } = await driveSides();
      const side = where === "cloud" ? cloud : device;
      const receiver = where === "cloud" ? device : cloud;
      const clock = where === "cloud" ? other : device.clock;
      const written: StarkeepId[] = [];
      let writing = true;
      const reads = new Proxy(side.db, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          return async (...args: unknown[]) => {
            if (writing && (prop === "querySince" || prop === "queryLabelsSince")) {
              written.push(await writeLabelledPhoto(target, clock));
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      const engine = driveEngine(
        device,
        cloud,
        where === "cloud" ? { cloud: reads } : { local: reads },
      );

      for (let i = 0; i < 3; i += 1) {
        const result = await engine.sync({ maxRounds: 20 });
        expect(result).toMatchObject({ complete: true, stalled: false });
        // A device that owes rows pulls once before it pushes.
        expect(result.rounds).toBeLessThanOrEqual(2);
      }
      writing = false;
      await engine.sync();

      for (const id of written) {
        expect(await receiver.db.get(id)).not.toBeNull();
        expect((await receiver.db.getLabelsByRecordIds([id])).get(id) ?? []).toHaveLength(1);
      }
    },
  );

  it("ships nothing and asks again while the marks of one app table do not read", async () => {
    const { cloud } = await driveSides();
    const timestamp = cloud.clock.now();
    const row = { id: "r1", updated_at: serializeHLC(timestamp), deleted_at: null };
    await cloud.applier.apply({
      appId: "photos",
      table: "test_rows",
      op: "insert",
      where: { id: "r1" },
      row,
      timestamp,
    });
    const transport = createInProcessSyncTransport({
      databaseAdapter: cloud.db,
      clock: cloud.clock,
      objectStorage: cloud.storage,
      appSyncableSource: {
        namespaces: cloud.namespaces,
        // The scan reads the marks again by itself and succeeds.
        applier: failingDirectMethod(cloud.applier, "getNodeWatermarks", { failFor: 1 }),
      },
      syncCommonRecords: false,
    });

    const failed = await transport.exchange({ watermarks: {} });
    expect(failed.appSyncableRows).toEqual([]);
    expect(failed.hasMore).toBe(true);
    const next = await transport.exchange({ watermarks: {} });
    expect(next.appSyncableRows).toHaveLength(1);
    expect(next.hasMore).toBe(false);
  });

  it.each(["getNodeWatermarks", "getLabelNodeWatermarks"] as const)(
    "fails the exchange when %s of the common records does not read",
    async (method) => {
      const { cloud } = await driveSides();
      const transport = createInProcessSyncTransport({
        databaseAdapter: failingDirectMethod(cloud.db, method, { message: "no marks" }),
        clock: cloud.clock,
        objectStorage: cloud.storage,
        syncCommonRecords: true,
      });
      await expect(transport.exchange({ watermarks: {} })).rejects.toThrow("no marks");
    },
  );

  it("a device that cannot read the marks of its photos ships nothing and tries again", async () => {
    const { device, cloud } = await driveSides();
    const id = await writeLabelledPhoto(device.db, device.clock);
    const engine = driveEngine(device, cloud, {
      local: failingDirectMethod(device.db, "getNodeWatermarks", { failFor: 1 }),
    });

    const failed = await engine.exchange();
    expect(failed).toMatchObject({ shipped: 0, outboundHasMore: true });
    await engine.exchange();
    expect(await cloud.db.get(id)).not.toBeNull();
  });
});
