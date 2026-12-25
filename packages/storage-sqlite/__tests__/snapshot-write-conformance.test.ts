/**
 * The sync apply path's writes, `putSnapshot` and `putLabel`, run against
 * every adapter that can be run offline.
 *
 * Both decide inside the write which row they replace. `putSnapshot` replaces
 * only the row that its caller read, and `putLabel` only a row with an earlier
 * `updatedAt`. The apply paths compare in JavaScript first, but that read and
 * the write are separate transactions, and an unconditional upsert would write
 * over a row that landed in between (`specs/exchange-round`, finding 3). These
 * tests pin the guard on both the mock and SQLite, because the sync engine's
 * tests run against the mock.
 *
 * DSQL cannot join in offline. Its statement carries the same guard, pinned in
 * `storage-aurora-dsql/__tests__`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  compareHLC,
  createDataRecord,
  createHLCClock,
  createStarkeepId,
  type DataRecord,
  type HLCClock,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import {
  changeLiveRecord,
  MockDatabaseAdapter,
  type DatabaseAdapter,
} from "@starkeep/storage-adapter";
import { SqliteDatabaseAdapter } from "../src/adapter.js";
import { nodeSqliteDriver } from "../src/node-driver.js";

interface Backend {
  name: string;
  create: () => Promise<DatabaseAdapter>;
}

const backends: Backend[] = [
  {
    name: "MockDatabaseAdapter",
    create: async () => {
      const adapter = new MockDatabaseAdapter();
      await adapter.init();
      return adapter;
    },
  },
  {
    name: "SqliteDatabaseAdapter",
    create: async () => {
      const adapter = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
      await adapter.init();
      return adapter;
    },
  },
];

describe.each(backends)("snapshot writes — $name", (backend) => {
  let adapter: DatabaseAdapter;
  let clock: HLCClock;
  let tick: number;

  const id = createStarkeepId("01J00000000000000000000001");

  beforeEach(async () => {
    adapter = await backend.create();
    tick = 0;
    clock = createHLCClock({ nodeId: "nodeA", wallClockFunction: () => 1000 + tick++ });
  });

  afterEach(async () => {
    await adapter.close();
  });

  function record(): DataRecord {
    return {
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
      id,
    };
  }

  function label(deleted = false): RecordLabel {
    const at = clock.now();
    return {
      recordId: id,
      appId: "photos",
      key: "faces",
      value: "Alice",
      recordType: "image/jpeg",
      createdAt: at,
      updatedAt: at,
      nodeId: at.nodeId,
      deletedAt: deleted ? at : null,
    };
  }

  it("keeps liveSince over a write and a deletion, and leaves an absent one out", async () => {
    const row = { ...record(), liveSince: clock.now() };
    await adapter.put(row);
    expect(await adapter.get(id)).toEqual(row);
    const deletedAt = clock.now();
    await adapter.delete(id, deletedAt);
    expect(await adapter.get(id)).toEqual({ ...row, deletedAt, updatedAt: deletedAt });

    // A row of older code, whose sync message has no such field either.
    const { liveSince: _, ...older } = row;
    await adapter.put(older);
    expect(await adapter.get(id)).toStrictEqual(older);
  });

  it("putSnapshot with replaces writes over the row its caller read, whatever its change time", async () => {
    const read = record();
    const later = { ...read, updatedAt: clock.now() };
    await adapter.put(later);
    // A row that wins a merge can carry an earlier time than the stored one.
    expect(await adapter.putSnapshot(read, { replaces: later.updatedAt })).toBe(true);
    expect((await adapter.get(id))!.updatedAt).toEqual(read.updatedAt);
  });

  it("putSnapshot with replaces keeps a row that landed since the caller's read", async () => {
    const read = record();
    await adapter.put(read);
    const deletedAt = clock.now();
    await adapter.delete(id, deletedAt);

    const stale = { ...read, updatedAt: clock.now() };
    expect(await adapter.putSnapshot(stale, { replaces: read.updatedAt })).toBe(false);
    expect((await adapter.get(id))!.deletedAt).toEqual(deletedAt);
  });

  it("putSnapshot that replaces no row writes a new record and keeps any row that landed", async () => {
    const row = record();
    expect(await adapter.putSnapshot(row, { replaces: null })).toBe(true);
    const deletedAt = clock.now();
    await adapter.delete(id, deletedAt);

    const newer = { ...row, updatedAt: clock.now() };
    expect(await adapter.putSnapshot(newer, { replaces: null })).toBe(false);
    expect((await adapter.get(id))!.deletedAt).toEqual(deletedAt);
  });

  it("changeLiveRecord never passes for a restore, also on a row that older code wrote", async () => {
    const liveSince = clock.now();
    const read = { ...record(), liveSince, updatedAt: clock.now() };
    const { liveSince: _, ...older } = read;
    // The older row counted as added at its last change, and still does.
    for (const [row, expected] of [
      [read, liveSince],
      [older, older.updatedAt],
    ] as const) {
      await adapter.put(row);
      const changed = await changeLiveRecord(adapter, row, clock, () => ({ fidelity: 4000 }));
      expect(changed!.liveSince).toEqual(expected);
      expect(await adapter.get(id)).toEqual(changed);
    }
  });

  it("changeLiveRecord changes a live record under a fresh time and leaves its version", async () => {
    const read = record();
    await adapter.put(read);
    const changed = await changeLiveRecord(adapter, read, clock, () => ({ fidelity: 4000 }));
    expect(changed).toMatchObject({ fidelity: 4000, version: read.version });
    expect(compareHLC(changed!.updatedAt, read.updatedAt)).toBeGreaterThan(0);
    expect(await adapter.get(id)).toEqual(changed);
  });

  it("changeLiveRecord gives a later time than a record from a device whose clock runs ahead", async () => {
    const ahead = createHLCClock({
      nodeId: "phone",
      wallClockFunction: () => Date.now() + 3_600_000,
    });
    const read = { ...record(), updatedAt: ahead.now() };
    await adapter.put(read);
    const changed = await changeLiveRecord(adapter, read, clock, () => ({ fidelity: 4000 }));
    expect(compareHLC(changed!.updatedAt, read.updatedAt)).toBeGreaterThan(0);
  });

  it("changeLiveRecord leaves a record deleted since the caller's read, and answers null", async () => {
    const read = record();
    await adapter.put(read);
    await adapter.delete(id, clock.now());
    const deleted = await adapter.get(id);
    expect(await changeLiveRecord(adapter, read, clock, () => ({ fidelity: 4000 }))).toBeNull();
    expect(await adapter.get(id)).toEqual(deleted);
  });

  it("changeLiveRecord keeps what another write recorded since the caller's read", async () => {
    const read = record();
    await adapter.put(read);
    await adapter.put({ ...read, canonicalThreshold: 2560, updatedAt: clock.now() });
    await changeLiveRecord(adapter, read, clock, () => ({ fidelity: 4000 }));
    expect(await adapter.get(id)).toMatchObject({ fidelity: 4000, canonicalThreshold: 2560 });
  });

  it("changeLiveRecord writes nothing when the change is no longer needed", async () => {
    const read = record();
    await adapter.put(read);
    expect(await changeLiveRecord(adapter, read, clock, () => null)).toEqual(read);
    expect(await adapter.get(id)).toEqual(read);
  });

  it("changeLiveRecord gives up after five refused writes", async () => {
    const read = record();
    await adapter.put(read);
    let writes = 0;
    const busy = {
      get: (recordId: StarkeepId) => adapter.get(recordId),
      putSnapshot: async () => {
        writes += 1;
        return false;
      },
    };
    await expect(changeLiveRecord(busy, read, clock, () => ({ fidelity: 1 }))).rejects.toThrow(
      /kept changing/,
    );
    expect(writes).toBe(5);
  });

  it("put still overwrites unconditionally, for the local write paths", async () => {
    const older = record();
    const newer = { ...older, updatedAt: clock.now(), version: older.version + 1 };
    await adapter.put(newer);
    await adapter.put(older);
    expect((await adapter.get(id))!.updatedAt).toEqual(older.updatedAt);
  });

  it("putLabel keeps a newer label rather than writing an older one over it", async () => {
    const older = label();
    const newer = label(true);
    expect(await adapter.putLabel(newer)).toBe(true);

    // A live label arriving after its own retraction must not revive it.
    expect(await adapter.putLabel(older)).toBe(false);
    expect((await adapter.getLabel(id, "photos", "faces", "Alice"))!.deletedAt).not.toBeNull();
  });

  it("putLabel writes a new label and a newer version", async () => {
    expect(await adapter.putLabel(label())).toBe(true);
    const retraction = label(true);
    expect(await adapter.putLabel(retraction)).toBe(true);
    expect((await adapter.getLabel(id, "photos", "faces", "Alice"))!.updatedAt).toEqual(
      retraction.updatedAt,
    );
  });
});
