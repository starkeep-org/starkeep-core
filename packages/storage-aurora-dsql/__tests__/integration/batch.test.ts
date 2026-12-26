/**
 * What `batch` does on Aurora DSQL alone: the database reports a conflict only
 * at COMMIT, the connection can end before COMMIT answers, and one transaction
 * changes at most 3,000 rows. PGlite does none of this, so the client here
 * plays the conflict and the lost connection, and the limit's test reads the
 * statements. `batch-conformance.test.ts` holds what every store promises.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  type DataRecord,
  type RecordLabel,
} from "@starkeep/protocol-primitives";
import { StorageError, type BatchOperation } from "@starkeep/storage-adapter";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { createCloudSchema } from "../pg-cloud-schema.js";

let pg: PGlite;
let db: AuroraDsqlDatabaseAdapter;
let statements: string[];
/** Runs instead of the next COMMIT, which then answers with a conflict. */
let otherWriter: (() => Promise<void>) | null;
const clock = createHLCClock({ nodeId: "phone" });
const cloud = createHLCClock({ nodeId: "tablet" });

async function connect(query: PGlite["query"]): Promise<AuroraDsqlDatabaseAdapter> {
  const adapter = new AuroraDsqlDatabaseAdapter(
    { hostname: "pglite", region: "local" },
    {
      createClient: async () =>
        guardNodeWatermarks({
          async query(text, values) {
            const result = await query(text, values as unknown[] | undefined);
            return { rows: result.rows as Record<string, unknown>[] };
          },
          async end() {},
        }),
    },
    "member",
  );
  await adapter.init();
  return adapter;
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await createCloudSchema(pg);
  const direct = pg.query.bind(pg);
  db = await connect((async (text: string, values?: unknown[]) => {
    statements.push(text);
    if (text === "COMMIT" && otherWriter) {
      const write = otherWriter;
      otherWriter = null;
      await direct("ROLLBACK");
      await write();
      throw Object.assign(new Error("change conflicts with another transaction"), {
        code: "OC000",
      });
    }
    return direct(text, values);
  }) as PGlite["query"]);
});
beforeEach(() => {
  statements = [];
  otherWriter = null;
});
afterAll(async () => {
  await pg.close();
});

let n = 0;
function photo(): DataRecord {
  return createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: String(++n).padStart(64, "0"),
      objectStorageKey: `common-data/image/aa/${n}`,
      mimeType: "image/jpeg",
      sizeBytes: 1,
    },
    clock,
  );
}

function labels(record: DataRecord, count: number): RecordLabel[] {
  const updatedAt = clock.now();
  return Array.from({ length: count }, (_, i) => ({
    recordId: record.id,
    appId: "photos",
    key: "tag",
    value: String(i),
    recordType: record.type,
    createdAt: updatedAt,
    updatedAt,
    nodeId: updatedAt.nodeId,
    deletedAt: null,
  }));
}

describe("batch, when COMMIT reports a conflict", () => {
  it("repeats the whole transaction, and names each label once", async () => {
    const record = photo();
    const three = labels(record, 3);
    otherWriter = async () => {};
    const result = await db.batch([
      { type: "put", record },
      { type: "putLabels", labels: three },
    ]);
    expect(result.stored).toBe(true);
    expect(result.labels).toHaveLength(3);
    expect(statements.filter((s) => s === "BEGIN")).toHaveLength(2);
    expect(
      statements.filter((s) => s.startsWith('insert into "common_data"."records"')),
    ).toHaveLength(2);
    expect((await db.getLabelsByRecordIds([record.id])).get(record.id)).toHaveLength(3);
    expect((await db.getLabelNodeWatermarks())["phone"]).toEqual(three[0]!.updatedAt);
  });

  it("stores nothing when the other writer changed the guarded photo", async () => {
    const read = photo();
    await db.put(read);
    const theirs = { ...read, version: 2, updatedAt: cloud.now() };
    const other = await connect(pg.query.bind(pg));
    otherWriter = () => other.put(theirs);
    const result = await db.batch([
      { type: "putLabels", labels: labels(read, 3) },
      {
        type: "putSnapshot",
        record: { ...read, updatedAt: clock.now() },
        replaces: read.updatedAt,
      },
    ]);
    expect(result).toEqual({ stored: false, labels: [] });
    expect(await db.get(read.id)).toEqual(theirs);
    expect(await db.getLabelsByRecordIds([read.id])).toEqual(new Map());
  });
});

describe("batch, with several new photos", () => {
  const added = (record: DataRecord, metadata: object = {}): BatchOperation[] => [
    { type: "putSnapshot", record, replaces: null },
    { type: "putMetadata", recordType: record.type, row: { recordId: record.id, ...metadata } },
  ];
  const inserts = () => statements.filter((s) => s.startsWith("insert into"));

  it("stores the photos in one statement, and metadata with the same columns in another", async () => {
    const records = Array.from({ length: 400 }, photo);
    const result = await db.batch(records.flatMap((r, i) => added(r, { width: i, height: 2 })));
    expect(result.stored).toBe(true);
    // The third one raises the mark.
    expect(inserts()).toHaveLength(3);
    const stored = await db.getMetadataByIds(
      "image",
      records.map((r) => r.id),
    );
    records.forEach((r, i) => expect(stored.get(r.id)).toMatchObject({ width: i, height: 2 }));
    expect(await db.get(records[399]!.id)).toEqual(records[399]);
    expect((await db.getNodeWatermarks())["phone"]).toEqual(records[399]!.updatedAt);
  });

  it("keeps the metadata of a photo and a video with the same columns apart", async () => {
    const [image, video] = [photo(), { ...photo(), type: "video/mp4", mimeType: "video/mp4" }];
    const size = { width: 4, height: 3 };
    expect((await db.batch([...added(image, size), ...added(video, size)])).stored).toBe(true);
    expect(await db.getMetadata("image", image.id)).toMatchObject(size);
    expect(await db.getMetadata("video", video.id)).toMatchObject(size);
  });

  it("stores more photos than one statement takes", async () => {
    const records = Array.from({ length: 1_100 }, photo);
    const operations = records.map(
      (record): BatchOperation => ({ type: "putSnapshot", record, replaces: null }),
    );
    expect((await db.batch(operations)).stored).toBe(true);
    expect(inserts()).toHaveLength(3);
    for (const { id } of [records[0]!, records[999]!, records[1_000]!, records[1_099]!]) {
      expect(await db.get(id)).not.toBeNull();
    }
  });

  it("stores nothing when it holds one of the photos already", async () => {
    const [first, held, last] = [photo(), photo(), photo()];
    await db.put(held);
    const result = await db.batch([first, held, last].flatMap((r) => added(r, { width: 1 })));
    expect(result).toEqual({ stored: false, labels: [] });
    expect(await db.get(first.id)).toBeNull();
    expect(await db.get(last.id)).toBeNull();
    expect(await db.getMetadata("image", held.id)).toBeNull();
  });

  it("keeps the order of two metadata writes of one photo", async () => {
    const record = photo();
    const [put, metadata] = added(record, { width: 1 });
    const later = { recordId: record.id, width: 2 };
    const again: BatchOperation = { type: "putMetadata", recordType: record.type, row: later };
    expect((await db.batch([put!, metadata!, again])).stored).toBe(true);
    expect(await db.getMetadata("image", record.id)).toMatchObject({ width: 2 });
  });
});

describe("batch, when the connection ends during COMMIT", () => {
  it("rejects with that error and repeats nothing, because the batch can be stored", async () => {
    const record = photo();
    const sent: string[] = [];
    let ended = false;
    const store = await connect((async (text: string, values?: unknown[]) => {
      sent.push(text);
      if (ended) throw new Error("Client has encountered a connection error and is not queryable");
      const result = await pg.query(text, values);
      if (text !== "COMMIT") return result;
      ended = true;
      throw new Error("Connection terminated unexpectedly");
    }) as PGlite["query"]);
    const batch = store.batch([
      { type: "put", record },
      { type: "putLabels", labels: labels(record, 3) },
    ]);
    await expect(batch).rejects.toThrow("Connection terminated unexpectedly");
    expect(sent.filter((s) => s === "BEGIN")).toHaveLength(1);
    expect(await db.get(record.id)).toEqual(record);
    expect((await db.getLabelsByRecordIds([record.id])).get(record.id)).toHaveLength(3);
  });
});

describe("batch, for one part of a change", () => {
  const marks = async () => [await db.getNodeWatermarks(), await db.getLabelNodeWatermarks()];

  it("stores the part without a mark, and the last part raises the marks for all", async () => {
    const before = await marks();
    const record = { ...photo(), updatedAt: clock.now() };
    const own = labels(record, 3).map((l) => ({ ...l, updatedAt: record.updatedAt }));
    const parts: BatchOperation[] = [
      { type: "put", record },
      { type: "putLabels", labels: own.slice(0, 2) },
      { type: "putLabels", labels: own.slice(2) },
    ];
    for (const part of parts) {
      expect((await db.batch([part], { holdBack: record.updatedAt })).stored).toBe(true);
      expect(await marks()).toEqual(before);
    }
    expect((await db.getLabelsByRecordIds([record.id])).get(record.id)).toHaveLength(3);
    expect(statements.filter((s) => s === "COMMIT")).toHaveLength(3);

    // Every row is stored, so this batch only raises the marks.
    await db.batch([], { raise: { records: [record.updatedAt], labels: [record.updatedAt] } });
    const [records, labelMarks] = await marks();
    expect(records!["phone"]).toEqual(record.updatedAt);
    expect(labelMarks!["phone"]).toEqual(record.updatedAt);
  });

  it("raises no mark to a time that no stored row has", async () => {
    const before = await marks();
    const at = clock.now();
    await db.batch([], { raise: { records: [at], labels: [at] } });
    expect(await marks()).toEqual(before);
  });

  it("raises the mark for a row of another time in the part", async () => {
    const [record, other] = [photo(), photo()];
    await db.batch(
      [record, other].map((r) => ({ type: "put", record: r }) as const),
      {
        holdBack: other.updatedAt,
      },
    );
    expect((await db.getNodeWatermarks())["phone"]).toEqual(record.updatedAt);
  });
});

describe("batch, at the limit of 3,000 rows for one transaction", () => {
  it("stores 2,999 labels, which the mark of their writer makes 3,000 rows", async () => {
    const record = photo();
    const result = await db.batch([{ type: "putLabels", labels: labels(record, 2_999) }]);
    expect(result.labels).toHaveLength(2_999);
  });

  it("refuses one row more before the first statement", async () => {
    const record = photo();
    const batch = db.batch([{ type: "putLabels", labels: labels(record, 3_000) }]);
    await expect(batch).rejects.toThrow(StorageError);
    await expect(batch).rejects.toThrow("batch changes 3001 rows with its marks");
    // As the database's own refusal, which `exceedsTransaction` knows by both.
    await expect(batch).rejects.toMatchObject({
      code: "54000",
      message: expect.stringContaining("transaction row limit exceeded"),
    });
    expect(statements).toEqual([]);
  });

  it("counts every named row of a mixed batch, and one mark for each table, type and author", async () => {
    const record = photo();
    const hlc = record.updatedAt;
    const target = { recordId: record.id, appId: "photos", recordType: record.type, hlc };
    // Nine rows of the other operations, and the marks of a record and of the labels.
    const others = 9 + 2;
    const mixed = (count: number) =>
      db.batch([
        { type: "put", record },
        { type: "putMetadata", recordType: record.type, row: { recordId: record.id, width: 1 } },
        { type: "tombstoneMetadata", typeId: record.type, recordId: record.id, hlc },
        { type: "restoreMetadata", typeId: record.type, recordId: record.id },
        { type: "upsertLabels", labels: [{ ...target, key: "set", value: "" }] },
        { type: "replaceLabelValues", replacements: [{ ...target, key: "k", values: ["a", "b"] }] },
        { type: "retractLabels", retractions: [{ ...target, key: "set" }] },
        { type: "delete", id: record.id, hlc },
        { type: "tombstoneLabels", recordId: record.id, hlc },
        { type: "restoreLabels", recordId: record.id, deletedAt: hlc, hlc },
        { type: "putLabels", labels: labels(record, count) },
      ]);
    await expect(mixed(3_001 - others)).rejects.toThrow("batch changes 3001 rows");
    expect(statements).toEqual([]);
    expect((await mixed(3_000 - others)).stored).toBe(true);
  });
});
