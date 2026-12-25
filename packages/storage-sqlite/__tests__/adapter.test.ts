import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  createHLCClock,
  createDataRecord,
  createStarkeepId,
  type CreateDataRecordInput,
} from "@starkeep/protocol-primitives";
import { SqliteDatabaseAdapter } from "../src/adapter.js";
import { nodeSqliteDriver } from "../src/node-driver.js";

// Every DataRecord is now file-backed; tests must supply the file fields.
function baseInput(over: Partial<CreateDataRecordInput> = {}): CreateDataRecordInput {
  return {
    type: "@test/photo",
    originAppId: "test",
    contentHash: `sha256:${Math.random().toString(36).slice(2)}`,
    objectStorageKey: `common-data/@test/photo/ab/${Math.random().toString(36).slice(2)}`,
    mimeType: "image/jpeg",
    sizeBytes: 1024,
    ...over,
  };
}

describe("SqliteDatabaseAdapter", () => {
  let adapter: SqliteDatabaseAdapter;
  const clock = createHLCClock({ nodeId: "test", wallClockFunction: () => 1000 });

  beforeEach(async () => {
    adapter = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
    await adapter.init();
  });

  afterEach(async () => {
    await adapter.close();
  });

  describe("lifecycle", () => {
    it("should report healthy after init", async () => {
      expect(await adapter.healthCheck()).toBe(true);
    });

    it("should report unhealthy after close", async () => {
      await adapter.close();
      expect(await adapter.healthCheck()).toBe(false);
    });
  });

  describe("put / get", () => {
    it("should store and retrieve a data record", async () => {
      const record = createDataRecord(
        baseInput({ contentHash: "sha256:abc", originalFilename: "sunset.jpg" }),
        clock,
      );
      await adapter.put(record);

      const retrieved = await adapter.get(record.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.id).toBe(record.id);
      expect(retrieved!.kind).toBe("data");
      expect(retrieved!.type).toBe("@test/photo");
      expect(retrieved!.originalFilename).toBe("sunset.jpg");
      expect(retrieved!.contentHash).toBe("sha256:abc");
      expect(retrieved!.mimeType).toBe("image/jpeg");
      expect(retrieved!.sizeBytes).toBe(1024);
    });

    it("should return null for non-existent ID", async () => {
      const id = createStarkeepId("01ARZ3NDEKTSV4RRFFQ69G5FAV");
      expect(await adapter.get(id)).toBeNull();
    });

    it("should upsert on put with same ID", async () => {
      const record = createDataRecord(baseInput(), clock);
      await adapter.put(record);

      const updated = { ...record, version: 2 };
      await adapter.put(updated);

      const retrieved = await adapter.get(record.id);
      expect(retrieved!.version).toBe(2);
    });
  });

  describe("node watermarks", () => {
    it("populates node_id on put and delete, and getNodeWatermarks reports per-node MAX", async () => {
      const clockA = createHLCClock({
        nodeId: "node-a",
        wallClockFunction: (() => {
          let t = 2000;
          return () => t++;
        })(),
      });
      const clockB = createHLCClock({
        nodeId: "node-b",
        wallClockFunction: (() => {
          let t = 3000;
          return () => t++;
        })(),
      });
      await adapter.put(createDataRecord(baseInput(), clockA));
      const latestA = createDataRecord(baseInput(), clockA);
      await adapter.put(latestA);
      const recB = createDataRecord(baseInput(), clockB);
      await adapter.put(recB);

      const watermarks = await adapter.getNodeWatermarks();
      expect(watermarks["node-a"]).toEqual(latestA.updatedAt);
      expect(watermarks["node-b"]).toEqual(recB.updatedAt);

      // A tombstone re-stamps updated_at with the deleting node — node_id
      // must follow, or the watermark would attribute the delete to the
      // original author.
      const tombstoneHlc = clockB.now();
      await adapter.delete(latestA.id, tombstoneHlc);
      const after = await adapter.getNodeWatermarks();
      expect(after["node-b"]).toEqual(tombstoneHlc);
    });
  });

  describe("delete", () => {
    it("should soft-delete a record (tombstone)", async () => {
      const record = createDataRecord(baseInput(), clock);
      await adapter.put(record);
      const ts = clock.now();
      await adapter.delete(record.id, ts);
      const got = await adapter.get(record.id);
      expect(got).not.toBeNull();
      expect(got!.deletedAt).toEqual(ts);
      expect(got!.updatedAt).toEqual(ts);
    });

    it("should not throw when deleting non-existent record", async () => {
      const id = createStarkeepId("01ARZ3NDEKTSV4RRFFQ69G5FAV");
      await expect(adapter.delete(id, clock.now())).resolves.not.toThrow();
    });
  });

  describe("query", () => {
    it("should filter by type", async () => {
      await adapter.put(createDataRecord(baseInput({ type: "@test/photo" }), clock));
      await adapter.put(createDataRecord(baseInput({ type: "@test/video" }), clock));

      const result = await adapter.query({ type: "@test/photo" });
      expect(result.records).toHaveLength(1);
      expect(result.records[0].type).toBe("@test/photo");
    });

    it("should support eq filter", async () => {
      await adapter.put(createDataRecord(baseInput({ originalFilename: "a.jpg" }), clock));
      await adapter.put(createDataRecord(baseInput({ originalFilename: "b.jpg" }), clock));

      const result = await adapter.query({
        filters: [{ field: "originalFilename", operator: "eq", value: "b.jpg" }],
      });
      expect(result.records).toHaveLength(1);
      expect(result.records[0].originalFilename).toBe("b.jpg");
    });

    // The label-filter test that used to sit here was the only thing in the
    // tree that ever filtered on `records.label`. Its successor is the
    // reverse-label query in labels.test.ts, which is a different shape (a
    // seek on a separate table's index, not a column predicate) and is
    // covered there.

    it("should support like filter", async () => {
      await adapter.put(createDataRecord(baseInput({ type: "@test/photo-jpeg" }), clock));
      await adapter.put(createDataRecord(baseInput({ type: "@test/video-mp4" }), clock));

      const result = await adapter.query({
        filters: [{ field: "type", operator: "like", value: "photo" }],
      });
      expect(result.records).toHaveLength(1);
    });

    it("should support sorting", async () => {
      await adapter.put(createDataRecord(baseInput({ type: "@test/b" }), clock));
      await adapter.put(createDataRecord(baseInput({ type: "@test/a" }), clock));

      const result = await adapter.query({
        sort: [{ field: "type", direction: "asc" }],
      });
      expect(result.records[0].type).toBe("@test/a");
      expect(result.records[1].type).toBe("@test/b");
    });

    it("should support descending sort", async () => {
      await adapter.put(createDataRecord(baseInput({ type: "@test/a" }), clock));
      await adapter.put(createDataRecord(baseInput({ type: "@test/b" }), clock));

      const result = await adapter.query({
        sort: [{ field: "type", direction: "desc" }],
      });
      expect(result.records[0].type).toBe("@test/b");
    });

    it("should support limit and cursor pagination", async () => {
      for (let i = 0; i < 5; i++) {
        await adapter.put(createDataRecord(baseInput({ type: "@test/item" }), clock));
      }

      const page1 = await adapter.query({ limit: 2 });
      expect(page1.records).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBeTruthy();

      const page2 = await adapter.query({ limit: 2, cursor: page1.nextCursor! });
      expect(page2.records).toHaveLength(2);
      expect(page2.hasMore).toBe(true);

      const page3 = await adapter.query({ limit: 2, cursor: page2.nextCursor! });
      expect(page3.records).toHaveLength(1);
      expect(page3.hasMore).toBe(false);
    });
  });

  describe("batch", () => {
    it("should apply multiple operations atomically", async () => {
      const record1 = createDataRecord(baseInput({ type: "@test/a" }), clock);
      const record2 = createDataRecord(baseInput({ type: "@test/b" }), clock);
      await adapter.put(record1);

      const ts = clock.now();
      await adapter.batch([
        { type: "put", record: record2 },
        { type: "delete", id: record1.id, hlc: ts },
      ]);

      const r1 = await adapter.get(record1.id);
      expect(r1).not.toBeNull();
      expect(r1!.deletedAt).toEqual(ts);
      expect(await adapter.get(record2.id)).not.toBeNull();
    });

    it("has ended its transaction when the call returns, before anybody awaits it", async () => {
      const record = createDataRecord(baseInput(), clock);
      const result = adapter.batch([{ type: "put", record }]);
      // Refused inside a transaction: every caller shares this connection.
      const raw = adapter.getRawDatabase();
      raw.exec("BEGIN");
      raw.exec("ROLLBACK");
      expect((await result).stored).toBe(true);
      expect(await adapter.get(record.id)).not.toBeNull();
    });

    it("says that the disk is full, and stores nothing of the batch", async () => {
      const record = createDataRecord(baseInput(), clock);
      const raw = adapter.getRawDatabase();
      const size = raw.prepare("PRAGMA page_count").get() as { page_count: number };
      raw.exec(`PRAGMA max_page_count = ${size.page_count + 4}`);
      const hlc = clock.now();
      const target = { recordId: record.id, appId: "test", key: "k", recordType: record.type, hlc };
      // One label for each operation: after such a statement, SQLite ends the transaction itself.
      const labels = Array.from({ length: 1_000 }, (_, i) => ({
        type: "upsertLabels" as const,
        labels: [{ ...target, value: String(i) }],
      }));
      await expect(adapter.batch([{ type: "put", record }, ...labels])).rejects.toThrow(
        "database or disk is full",
      );
      expect(await adapter.get(record.id)).toBeNull();
      expect((await adapter.queryLabels({})).labels).toEqual([]);
    });

    it("stores more labels than one statement of SQLite can carry", async () => {
      const record = createDataRecord(baseInput(), clock);
      const hlc = clock.now();
      const target = { recordId: record.id, appId: "test", recordType: record.type };
      const values = Array.from({ length: 7_000 }, (_, i) => String(i));
      const result = await adapter.batch([
        {
          type: "putLabels",
          labels: values.map((value) => ({
            ...target,
            key: "synced",
            value,
            createdAt: hlc,
            updatedAt: hlc,
            nodeId: hlc.nodeId,
            deletedAt: null,
          })),
        },
        {
          type: "upsertLabels",
          labels: values.map((value) => ({ ...target, key: "local", value, hlc })),
        },
      ]);
      expect(result.labels).toHaveLength(7_000);
      const stored = (await adapter.getLabelsByRecordIds([record.id])).get(record.id);
      expect(stored).toHaveLength(14_000);
    });
  });

  describe("transaction", () => {
    it("should commit on success", async () => {
      const record = createDataRecord(baseInput({ type: "@test/a" }), clock);
      await adapter.transaction(async (transaction) => {
        await transaction.put(record);
      });
      expect(await adapter.get(record.id)).not.toBeNull();
    });

    it("should rollback on error", async () => {
      const record = createDataRecord(baseInput({ type: "@test/a" }), clock);
      await adapter.put(record);

      await expect(
        adapter.transaction(async (transaction) => {
          await transaction.delete(record.id, clock.now());
          throw new Error("boom");
        }),
      ).rejects.toThrow();

      expect(await adapter.get(record.id)).not.toBeNull();
    });
  });

  describe("metadata", () => {
    it("stores and retrieves a per-type metadata row", async () => {
      const record = createDataRecord(baseInput({ type: "image" }), clock);
      await adapter.put(record);
      await adapter.putMetadata("image/jpeg", {
        recordId: record.id,
        width: 1920,
        height: 1080,
        captured_at: "2024-01-01T10:00:00",
      });

      const row = await adapter.getMetadata("image", record.id);
      expect(row).not.toBeNull();
      expect(row!["width"]).toBe(1920);
      expect(row!["height"]).toBe(1080);
      expect(row!["captured_at"]).toBe("2024-01-01T10:00:00");
    });

    it("upserts only the columns it is given", async () => {
      // The semantics the metadata ride-along depends on: a sync round carries
      // a deliberately partial row (null columns are stripped before sending),
      // so a second write naming one column must not erase the first.
      const record = createDataRecord(baseInput({ type: "image" }), clock);
      await adapter.put(record);
      await adapter.putMetadata("image/jpeg", { recordId: record.id, width: 1920, height: 1080 });
      await adapter.putMetadata("image/jpeg", { recordId: record.id, thumb_hash: "TH" });

      const row = (await adapter.getMetadata("image", record.id))!;
      expect(row["width"]).toBe(1920);
      expect(row["height"]).toBe(1080);
      expect(row["thumb_hash"]).toBe("TH");
    });

    // SQLite binds no booleans and stores a declared one as an integer, so both
    // halves of the conversion have to be in the adapter or a `boolean` metadata
    // column throws on write and reads back as 1 while DSQL reads it as true.
    // `exif_present` is the first such column; before it, nothing exercised this.
    it("round-trips a boolean metadata column as a boolean", async () => {
      const record = createDataRecord(baseInput({ type: "image" }), clock);
      await adapter.put(record);
      await adapter.putMetadata("image/jpeg", { recordId: record.id, exif_present: true });
      expect((await adapter.getMetadata("image", record.id))!["exif_present"]).toBe(true);

      // False is the value the column exists for — "a reader looked and this
      // file carries nothing" — and 0 must not read back as a missing answer.
      await adapter.putMetadata("image/jpeg", { recordId: record.id, exif_present: false });
      expect((await adapter.getMetadata("image", record.id))!["exif_present"]).toBe(false);

      const batch = await adapter.getMetadataByIds("image", [record.id]);
      expect(batch.get(record.id)!["exif_present"]).toBe(false);
    });

    it("deleteMetadata removes the row", async () => {
      const record = createDataRecord(baseInput({ type: "image" }), clock);
      await adapter.put(record);
      await adapter.putMetadata("image/jpeg", { recordId: record.id, width: 1, height: 1 });
      await adapter.deleteMetadata("image", record.id);
      expect(await adapter.getMetadata("image", record.id)).toBeNull();
    });
  });
});
