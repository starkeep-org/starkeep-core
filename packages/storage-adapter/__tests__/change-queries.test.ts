/** The rules of `collectChanges` that a store cannot show by itself. */
import { describe, expect, it } from "vitest";
import {
  createDataRecord,
  type DataRecord,
  type HLCTimestamp,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { collectChanges } from "../src/database/change-queries.js";

const at = (nodeId: string, wallTime: number): HLCTimestamp => ({ nodeId, wallTime, counter: 0 });

function record(id: string, updatedAt: HLCTimestamp, deleted = false): DataRecord {
  const base = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: id,
      objectStorageKey: id,
      sizeBytes: 1,
    },
    { now: () => updatedAt, send: () => updatedAt, receive: () => updatedAt },
  );
  return { ...base, id: id as StarkeepId, deletedAt: deleted ? updatedAt : null };
}

describe("collectChanges", () => {
  it("keeps the newest state of a record that two writers' scans both return", async () => {
    // Writer b deletes the record after writer a's scan and before its own.
    const rows: Record<string, DataRecord[]> = {
      a: [record("r", at("a", 5))],
      b: [record("r", at("b", 9), true)],
    };
    const page = await collectChanges(
      {},
      10,
      async () => ({ a: at("a", 5), b: at("b", 9) }),
      async (scan) => rows[scan.nodeId]!,
    );
    expect(page.records).toEqual([rows["b"]![0]]);
  });

  it("starts the next question at the marks it read before the scans", async () => {
    const landed = [record("one", at("a", 5))];
    const page = await collectChanges(
      {},
      10,
      async () => ({ a: at("a", 5) }),
      async () => {
        // The writer stores another row while the scan runs.
        landed.push(record("two", at("a", 6)));
        return landed;
      },
    );
    expect(page.records.map((r) => r.id)).toEqual(["one", "two"]);
    expect(page.marks).toEqual({ a: at("a", 5) });
  });

  it("keeps a writer that the store no longer holds a row of", async () => {
    const page = await collectChanges(
      { gone: at("gone", 3) },
      10,
      async () => ({ a: at("a", 5) }),
      async () => [record("one", at("a", 5))],
    );
    expect(page.marks).toEqual({ gone: at("gone", 3), a: at("a", 5) });
  });

  it("never lowers a mark to a store that is behind the value", async () => {
    const page = await collectChanges(
      { a: at("a", 9) },
      10,
      async () => ({ a: at("a", 5) }),
      async () => expect.unreachable("nothing is newer than the value"),
    );
    expect(page).toEqual({ records: [], hasMore: false, marks: { a: at("a", 9) } });
  });
});
