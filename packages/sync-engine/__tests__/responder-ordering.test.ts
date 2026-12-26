/**
 * The responder's common-record apply order.
 *
 * Step 1 of `in-process-transport.ts` applies common records per author in HLC
 * order, merged with the author's labels and app rows. It used to iterate the
 * wire order, which was
 * safe only because a common-record `put()` that throws aborts the whole
 * exchange: no response, so no coverage report over a partially-applied author.
 * A halt is only safe over a contiguous prefix, and the sort keeps every
 * author's applied records contiguous.
 *
 * These cases pin the pair: out-of-order delivery converges (LWW does not care
 * what order snapshots arrive in); a failed apply still aborts; and a failure
 * now leaves nothing above it applied.
 */

import { describe, it, expect } from "vitest";
import {
  compareHLC,
  createDataRecord,
  generateId,
  serializeHLC,
  type AnyRecord,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import type { BatchOperation, DatabaseAdapter } from "@starkeep/storage-adapter";
import { createSyncEngine } from "../src/sync-engine.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import { failingApplier } from "./sync-test-harness/failure-injection.js";
import { buildSide } from "./sync-test-harness/side.js";
import type { AppSyncableRowEntry } from "../src/types.js";

type Side = Awaited<ReturnType<typeof buildSide>>;

async function twoSides() {
  let t = 0;
  const wallClock = () => t++;
  return {
    local: await buildSide({ role: "local", nodeId: "L", wallClock, appId: "photos" }),
    cloud: await buildSide({ role: "cloud", nodeId: "C", wallClock, appId: "photos" }),
  };
}

/** A common record authored by `nodeId` at `wallTime`, not stored anywhere yet. */
function authoredRecord(side: Side, nodeId: string, wallTime: number): AnyRecord {
  const id = generateId() as StarkeepId;
  const base = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: `sha256:${id}`,
      objectStorageKey: "",
      mimeType: "image/jpeg",
      sizeBytes: 0,
    },
    side.clock,
  );
  return { ...base, id, updatedAt: { wallTime, counter: 0, nodeId } };
}

/**
 * Refuse each batch that writes one record id, which is how the apply path
 * stores a record. Every other method stays untouched.
 *
 * Narrower than `failingMethod`: the question here is not "what does this
 * adapter do when writes fail", it is what the *responder* does when one row of
 * a multi-row author fails while the rows around it would have succeeded. A
 * blanket failure cannot express "a later row applied, an earlier one did not",
 * which is the whole shape of the finding.
 */
function refusingPutFor(db: DatabaseAdapter, id: StarkeepId): DatabaseAdapter {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "batch") {
        return async (operations: BatchOperation[]) => {
          if (operations.some((o) => o.type === "putSnapshot" && o.record.id === id)) {
            throw new Error("[test] injected put failure");
          }
          return target.batch(operations);
        };
      }
      return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
    },
  }) as DatabaseAdapter;
}

function responderFor(cloud: Side, db: DatabaseAdapter = cloud.db) {
  return createInProcessSyncTransport({
    databaseAdapter: db,
    clock: cloud.clock,
    objectStorage: cloud.storage,
    syncCommonRecords: true,
  });
}

describe("common records handed to the responder out of HLC order", () => {
  it("applies every one of them, because LWW does not read wire order", async () => {
    const { local, cloud } = await twoSides();
    const early = authoredRecord(local, "L", 10);
    const late = authoredRecord(local, "L", 20);

    const transport = responderFor(cloud);
    // Reversed: the later row first, exactly what a peer that shipped without
    // sorting would send.
    await transport.exchange({ watermarks: {}, records: [late, early] });

    expect(await cloud.db.get(early.id)).not.toBeNull();
    expect(await cloud.db.get(late.id)).not.toBeNull();
  });

  it("reports coverage over the whole author afterwards", async () => {
    const { local, cloud } = await twoSides();
    const early = authoredRecord(local, "L", 10);
    const late = authoredRecord(local, "L", 20);

    const transport = responderFor(cloud);
    const response = await transport.exchange({
      watermarks: {},
      records: [late, early],
    });

    const covered = response.responderWatermarks["L"];
    expect(covered).toBeDefined();
    // The watermark is a union of MAX, so it lands on the later row either way.
    // It is *honest* here only because both rows applied.
    expect(compareHLC(covered!, late.updatedAt)).toBe(0);
  });

  it("does not let an older snapshot arriving last undo a newer one", async () => {
    // The same record twice rather than two records: out-of-order delivery of
    // one row's history is where an unsorted apply would actually corrupt
    // state, if `put` were not an LWW-guarded snapshot write.
    const { local, cloud } = await twoSides();
    const older = authoredRecord(local, "L", 10);
    const newer = { ...older, updatedAt: { wallTime: 20, counter: 0, nodeId: "L" } };

    const transport = responderFor(cloud);
    await transport.exchange({ watermarks: {}, records: [newer, older] });

    const stored = await cloud.db.get(older.id);
    expect(stored).not.toBeNull();
    expect(compareHLC(stored!.updatedAt, newer.updatedAt)).toBe(0);
  });
});

describe("a common-record apply that fails", () => {
  it("aborts the exchange rather than returning a response", async () => {
    // This is the assertion that fails the moment someone relaxes the throw.
    const { local, cloud } = await twoSides();
    const early = authoredRecord(local, "L", 10);
    const late = authoredRecord(local, "L", 20);

    const transport = responderFor(cloud, refusingPutFor(cloud.db, early.id));

    await expect(transport.exchange({ watermarks: {}, records: [late, early] })).rejects.toThrow(
      /injected put failure/,
    );
  });

  it("applies an author's records in HLC order whatever the wire order, so a failure leaves nothing above it", async () => {
    // The responder used to apply in wire order, so here the later row landed
    // before the earlier one failed, and its MAX(updated_at) sat above a row
    // it did not hold. Only the throw kept that map off the wire. Records now
    // apply per author in HLC order — a record that needs its file halts its
    // author without throwing, which is only safe over a contiguous prefix —
    // so the earlier row fails first and nothing above it lands.
    const { local, cloud } = await twoSides();
    const early = authoredRecord(local, "L", 10);
    const late = authoredRecord(local, "L", 20);

    const transport = responderFor(cloud, refusingPutFor(cloud.db, early.id));
    await expect(transport.exchange({ watermarks: {}, records: [late, early] })).rejects.toThrow();

    expect(await cloud.db.get(early.id), "the earlier row never landed").toBeNull();
    expect(await cloud.db.get(late.id), "nor did anything above it").toBeNull();
    expect((await cloud.db.getNodeWatermarks())["L"]).toBeUndefined();
  });

  it("costs nothing but a round, since the retry re-ships and LWW absorbs it", async () => {
    // The other half of the trade the comment describes: aborting is cheap
    // precisely because re-application is free. Same rows, working adapter.
    const { local, cloud } = await twoSides();
    const early = authoredRecord(local, "L", 10);
    const late = authoredRecord(local, "L", 20);

    const failing = responderFor(cloud, refusingPutFor(cloud.db, early.id));
    await expect(failing.exchange({ watermarks: {}, records: [late, early] })).rejects.toThrow();

    const retry = responderFor(cloud);
    const response = await retry.exchange({ watermarks: {}, records: [late, early] });

    expect(await cloud.db.get(early.id)).not.toBeNull();
    expect(await cloud.db.get(late.id)).not.toBeNull();
    expect(compareHLC(response.responderWatermarks["L"]!, late.updatedAt)).toBe(0);
  });
});

/** A label on `recordId` authored at `at`, not stored anywhere yet. */
function authoredLabel(recordId: StarkeepId, at: HLCTimestamp): RecordLabel {
  return {
    recordId,
    appId: "photos",
    key: "favourite",
    value: "",
    recordType: "image/jpeg",
    createdAt: at,
    updatedAt: at,
    nodeId: at.nodeId,
    deletedAt: null,
  };
}

/** Refuse every batch with a label, leaving the rest of the adapter untouched. */
function refusingLabels(db: DatabaseAdapter): DatabaseAdapter {
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "batch") {
        return async (operations: BatchOperation[]) => {
          if (operations.some((o) => o.type === "putLabels" && o.labels.length > 0)) {
            throw Object.assign(new Error("[test] injected label failure"), { code: "42501" });
          }
          return target.batch(operations);
        };
      }
      return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
    },
  }) as DatabaseAdapter;
}

describe("an author's records, labels and app rows", () => {
  it("apply in one HLC order, so a failed label leaves no later record applied", async () => {
    // Records used to apply before any label. Here the later record would
    // land before the label failed, and the record coverage it raised would
    // claim the label's HLC (`specs/exchange-round`, finding 1).
    const { local, cloud } = await twoSides();
    const early = authoredRecord(local, "L", 10);
    const late = authoredRecord(local, "L", 20);
    const label = authoredLabel(early.id, { wallTime: 15, counter: 0, nodeId: "L" });

    const transport = responderFor(cloud, refusingLabels(cloud.db));
    await expect(
      transport.exchange({ watermarks: {}, records: [late, early], labels: [label] }),
    ).rejects.toThrow(/injected label failure/);

    expect(await cloud.db.get(early.id), "the row below the label landed").not.toBeNull();
    expect(await cloud.db.get(late.id), "the row above it did not").toBeNull();
    expect(compareHLC((await cloud.db.getNodeWatermarks())["L"]!, early.updatedAt)).toBe(0);
  });

  it("halt together at a failed app row, keeping what lies below it", async () => {
    // A halt used to skip every one of the author's records and labels. In
    // merged order it stops the run where the app row failed: the rows below
    // it are a contiguous prefix and stay, the rows above it re-ship.
    const { local, cloud } = await twoSides();
    const early = authoredRecord(local, "L", 10);
    const late = authoredRecord(local, "L", 30);
    const label = authoredLabel(early.id, { wallTime: 25, counter: 0, nodeId: "L" });
    const at = { wallTime: 20, counter: 0, nodeId: "L" };
    const row: AppSyncableRowEntry = {
      timestamp: at,
      appId: "photos",
      table: "test_rows",
      op: "insert",
      row: { id: "r1", updated_at: serializeHLC(at) },
    };

    const transport = createInProcessSyncTransport({
      databaseAdapter: cloud.db,
      clock: cloud.clock,
      objectStorage: cloud.storage,
      syncCommonRecords: true,
      appSyncableSource: {
        namespaces: cloud.namespaces,
        applier: failingApplier(cloud.applier, () => true),
      },
    });
    const response = await transport.exchange({
      watermarks: {},
      records: [late, early],
      labels: [label],
      appSyncableRows: [row],
    });

    expect(response.haltedAuthors).toEqual(["L"]);
    expect(await cloud.db.get(early.id)).not.toBeNull();
    expect(await cloud.db.get(late.id)).toBeNull();
    expect((await cloud.db.getLabelsByRecordIds([early.id])).get(early.id) ?? []).toHaveLength(0);
    expect(compareHLC(response.responderWatermarks["L"]!, early.updatedAt)).toBe(0);
  });

  it("apply an app row between two labels in its turn, and halt there when it fails", async () => {
    // Labels of several times share a transaction, and the app row ends it.
    for (const fails of [false, true]) {
      const { local, cloud } = await twoSides();
      const { id } = authoredRecord(local, "L", 1);
      const at = { wallTime: 20, counter: 0, nodeId: "L" };
      const response = await createInProcessSyncTransport({
        databaseAdapter: cloud.db,
        clock: cloud.clock,
        objectStorage: cloud.storage,
        syncCommonRecords: true,
        appSyncableSource: {
          namespaces: cloud.namespaces,
          applier: failingApplier(cloud.applier, () => fails),
        },
      }).exchange({
        watermarks: {},
        labels: [10, 30].map((wallTime) => ({
          ...authoredLabel(id, { wallTime, counter: 0, nodeId: "L" }),
          value: `at ${wallTime}`,
        })),
        appSyncableRows: [
          {
            timestamp: at,
            appId: "photos",
            table: "test_rows",
            op: "insert",
            row: { id: "r1", updated_at: serializeHLC(at) },
          },
        ],
      });
      const labels = (await cloud.db.getLabelsByRecordIds([id])).get(id) ?? [];
      expect(labels.map((l) => l.value).sort()).toEqual(fails ? ["at 10"] : ["at 10", "at 30"]);
      expect(cloud.appRows.size).toBe(fails ? 0 : 1);
      expect(response.haltedAuthors ?? []).toEqual(fails ? ["L"] : []);
    }
  });

  it("move the responder's clock past the last of several labels", async () => {
    const { local, cloud } = await twoSides();
    const { id } = authoredRecord(local, "L", 1);
    const times = [5_000, 6_000, 7_000].map((wallTime) => ({ wallTime, counter: 0, nodeId: "L" }));
    await responderFor(cloud).exchange({
      watermarks: {},
      labels: times.map((at) => ({ ...authoredLabel(id, at), value: `at ${at.wallTime}` })),
    });
    expect(compareHLC(cloud.clock.now(), times.at(-1)!)).toBeGreaterThan(0);
  });

  it("halt one author without touching another in the same shipment", async () => {
    // The halt is a `break` out of one author's run, not out of the shipment.
    // Two devices' rows arrive together; only M's app row fails, so L's rows
    // all land and only M is named as halted.
    const { local, cloud } = await twoSides();
    const lEarly = authoredRecord(local, "L", 10);
    const lLate = authoredRecord(local, "L", 30);
    const lLabel = authoredLabel(lEarly.id, { wallTime: 25, counter: 0, nodeId: "L" });
    const lAt = { wallTime: 20, counter: 0, nodeId: "L" };
    const mEarly = authoredRecord(local, "M", 10);
    const mLate = authoredRecord(local, "M", 30);
    const mAt = { wallTime: 20, counter: 0, nodeId: "M" };
    const appRow = (id: string, at: HLCTimestamp): AppSyncableRowEntry => ({
      timestamp: at,
      appId: "photos",
      table: "test_rows",
      op: "insert",
      row: { id, updated_at: serializeHLC(at) },
    });

    const transport = createInProcessSyncTransport({
      databaseAdapter: cloud.db,
      clock: cloud.clock,
      objectStorage: cloud.storage,
      syncCommonRecords: true,
      appSyncableSource: {
        namespaces: cloud.namespaces,
        applier: failingApplier(cloud.applier, (e) => e.timestamp.nodeId === "M"),
      },
    });
    const response = await transport.exchange({
      watermarks: {},
      records: [mLate, lLate, mEarly, lEarly],
      labels: [lLabel],
      appSyncableRows: [appRow("m1", mAt), appRow("l1", lAt)],
    });

    expect(response.haltedAuthors).toEqual(["M"]);
    expect(await cloud.db.get(lEarly.id)).not.toBeNull();
    expect(await cloud.db.get(lLate.id)).not.toBeNull();
    expect((await cloud.db.getLabelsByRecordIds([lEarly.id])).get(lEarly.id)).toHaveLength(1);
    expect(cloud.appRows.size).toBe(1);
    expect(compareHLC(response.responderWatermarks["L"]!, lLate.updatedAt)).toBe(0);
    expect(await cloud.db.get(mEarly.id)).not.toBeNull();
    expect(await cloud.db.get(mLate.id)).toBeNull();
    expect(compareHLC(response.responderWatermarks["M"]!, mEarly.updatedAt)).toBe(0);
  });

  it("re-ship from the halt through the engine, and converge once the app row applies", async () => {
    // The responder-only cases above stop after one exchange. Here the
    // requester's engine drives the rounds: after the halt it must re-ship
    // what lies above it, and once the app row applies the cloud holds all of
    // the author's run.
    let t = 0;
    const wallClock = () => t++;
    const local = await buildSide({ role: "local", nodeId: "L", wallClock, appId: "photos" });
    const cloud = await buildSide({ role: "cloud", nodeId: "C", wallClock, appId: "photos" });

    const putRecord = async (): Promise<StarkeepId> => {
      const record = authoredRecord(local, "L", 0);
      const stored = { ...record, updatedAt: local.clock.now() };
      await local.db.put(stored);
      return stored.id;
    };
    // Record, app row, label, record: the halt falls between the two records.
    const early = await putRecord();
    const at = local.clock.now();
    await local.applier.apply({
      timestamp: at,
      appId: "photos",
      table: "test_rows",
      op: "insert",
      row: { id: "r1", updated_at: serializeHLC(at) },
    });
    await local.db.upsertLabels([
      {
        recordId: early,
        appId: "photos",
        key: "favourite",
        value: "",
        recordType: "image/jpeg",
        hlc: local.clock.now(),
      },
    ]);
    const late = await putRecord();

    let failing = true;
    const engine = createSyncEngine({
      localDatabaseAdapter: local.db,
      localObjectStorage: local.storage,
      remoteObjectStorage: cloud.storage,
      transport: createInProcessSyncTransport({
        databaseAdapter: cloud.db,
        clock: cloud.clock,
        objectStorage: cloud.storage,
        syncCommonRecords: true,
        appSyncableSource: {
          namespaces: cloud.namespaces,
          applier: failingApplier(cloud.applier, () => failing),
        },
      }),
      clock: local.clock,
      syncState: createMemorySyncStateStore(),
      syncCommonRecords: true,
      appSyncableSource: { namespaces: local.namespaces, applier: local.applier },
    });

    expect((await engine.sync()).complete).toBe(false);
    expect(await cloud.db.get(early), "below the halt").not.toBeNull();
    expect(await cloud.db.get(late), "above the halt").toBeNull();
    expect(cloud.appRows.size).toBe(0);

    failing = false;
    expect((await engine.sync()).complete).toBe(true);
    expect(await cloud.db.get(late)).not.toBeNull();
    expect((await cloud.db.getLabelsByRecordIds([early])).get(early)).toHaveLength(1);
    expect([...cloud.appRows.values()].map((r) => r["id"])).toEqual(["r1"]);
    expect(
      compareHLC((await cloud.db.getNodeWatermarks())["L"]!, (await local.db.get(late))!.updatedAt),
    ).toBe(0);
  });
});
