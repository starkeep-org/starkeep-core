/** How a change is cut when the cloud's database refuses it for its size. */
import { describe, expect, it } from "vitest";
import type { HLCTimestamp, RecordLabel, StarkeepId } from "@starkeep/protocol-primitives";
import type { BatchOptions, DatabaseAdapter } from "@starkeep/storage-adapter";
import { MAX_CHANGE_ROWS, storeChange } from "../src/store-change.js";

const at: HLCTimestamp = { wallTime: 1_000, counter: 0, nodeId: "phone" };
const labels = (count: number): RecordLabel[] =>
  Array.from({ length: count }, (_, i) => ({
    recordId: "photo" as StarkeepId,
    appId: "photos",
    key: "album",
    value: `v${i}`,
    recordType: "image/jpeg",
    nodeId: at.nodeId,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
  }));

/** A database that answers a transaction of more than `limit` rows with `message`. */
function database(limit: number, message: string) {
  const tries: { rows: number; options?: BatchOptions }[] = [];
  const db = {
    async batch(operations, options) {
      const stored = operations.flatMap((o) => (o.type === "putLabels" ? o.labels : []));
      const rows = stored.length + operations.filter((o) => o.type !== "putLabels").length;
      tries.push({ rows, options });
      if (rows > limit) throw Object.assign(new Error(message), { code: "54000" });
      return { stored: true, labels: stored };
    },
  } as Pick<DatabaseAdapter, "batch"> as DatabaseAdapter;
  return { db, tries };
}
const push = (db: DatabaseAdapter, count: number) => {
  const metadata = { recordId: "photo" as StarkeepId, width: 640 };
  return storeChange(db, {
    operations: [{ type: "putMetadata", recordType: "image/jpeg", row: metadata }],
    labels: labels(count),
    at: { records: [at], labels: [at] },
  });
};

describe("a change that the database refuses for its size", () => {
  it.each(["transaction row limit exceeded", "transaction size limit 10mb exceeded"])(
    "is stored in smaller parts, and only the last one raises the marks: %s",
    async (message) => {
      const { db, tries } = database(700, message);
      const result = await push(db, MAX_CHANGE_ROWS - 1);
      expect(result.stored).toBe(true);
      expect(result.labels).toEqual(labels(MAX_CHANGE_ROWS - 1));
      const holdBack = { holdBack: at };
      expect(tries).toEqual([
        { rows: 2_500, options: { raise: { records: [at], labels: [at] } } },
        { rows: 1_250, options: holdBack },
        { rows: 625, options: holdBack },
        { rows: 625, options: holdBack },
        { rows: 625, options: holdBack },
        { rows: 625, options: { raise: { records: [at], labels: [at] } } },
      ]);
    },
  );

  it("fails after a few tries when not even one row fits", async () => {
    const { db, tries } = database(0, "transaction size limit 10mb exceeded");
    await expect(push(db, MAX_CHANGE_ROWS - 1)).rejects.toThrow("size limit");
    expect(tries).toHaveLength(13);
  });

  // The mark of the earlier time would rise with the first part.
  it.each([10, MAX_CHANGE_ROWS + 1])(
    "fails after one try when %i labels have several times",
    async (count) => {
      const { db, tries } = database(5, "transaction size limit 10mb exceeded");
      const [first, ...rest] = labels(count);
      const earlier = { ...first!, updatedAt: { ...at, wallTime: 999 } };
      await expect(
        storeChange(db, { operations: [], labels: [earlier, ...rest], at: { labels: [at] } }),
      ).rejects.toThrow("size limit");
      expect(tries).toHaveLength(1);
    },
  );

  // The database gives the same code for all its limits.
  it("fails after one try for another limit", async () => {
    const { db, tries } = database(0, "transaction age limit of 300s exceeded");
    await expect(push(db, 10)).rejects.toThrow("age limit");
    expect(tries).toHaveLength(1);
  });

  // No smaller part can hold such a value, so only the metadata can still go.
  it.each([
    "key size too large",
    "maximum row size exceeded",
    "maximum column size exceeded",
    "datatype limit greater than 1048576 bytes not supported for text",
  ])("is tried once more without its metadata, and in no smaller part: %s", async (message) => {
    const { db, tries } = database(0, message);
    await expect(push(db, 10)).rejects.toThrow(message);
    expect(tries.map((t) => t.rows)).toEqual([11, 10]);
  });
});
