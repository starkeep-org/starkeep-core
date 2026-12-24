import { describe, expect, it } from "vitest";
import {
  compareHLC,
  createDataRecord,
  createHLCClock,
  type DataRecord,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import { mergeRecord } from "../src/merge-record.js";

const at = (wallTime: number, nodeId = "a"): HLCTimestamp => ({ wallTime, counter: 0, nodeId });

function copy(over: Partial<DataRecord>): DataRecord {
  const base = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: "ab".repeat(32),
      objectStorageKey: "common-data/image/ab/x",
      mimeType: "image/jpeg",
      sizeBytes: 1,
    },
    createHLCClock({ nodeId: "a", wallClockFunction: () => 1 }),
  );
  return { ...base, createdAt: at(1), updatedAt: at(1), ...over };
}

const deletion = (time: number, over: Partial<DataRecord> = {}): DataRecord =>
  copy({ deletedAt: at(time), updatedAt: at(time), ...over });

/** Merge in both orders, as two sides that hold one copy each do. */
function both(a: DataRecord, b: DataRecord) {
  const clock = () => createHLCClock({ nodeId: "merger", wallClockFunction: () => 1_000 });
  return [mergeRecord(a, b, clock()), mergeRecord(b, a, clock())];
}

describe("mergeRecord", () => {
  it("lets the right copy win in both orders, and settles", () => {
    const cases: Array<[string, DataRecord, DataRecord, "deleted" | "live", number]> = [
      ["a later automatic write", deletion(10), copy({ updatedAt: at(20) }), "deleted", 1],
      ["an earlier change", deletion(10), copy({ updatedAt: at(5) }), "deleted", 1],
      ["a restore", deletion(10), copy({ updatedAt: at(20), version: 2 }), "live", 2],
      [
        "a restore older than the deletion's new change time",
        deletion(10, { updatedAt: at(30, "cloud") }),
        copy({ updatedAt: at(20), version: 2 }),
        "live",
        2,
      ],
      [
        "a deletion after a restore",
        deletion(30),
        copy({ updatedAt: at(20), version: 2 }),
        "deleted",
        2,
      ],
      ["added again", deletion(10), copy({ createdAt: at(20), updatedAt: at(20) }), "live", 1],
      [
        "added again, older than the deletion's new change time",
        deletion(10, { version: 3, updatedAt: at(30, "cloud") }),
        copy({ createdAt: at(20), updatedAt: at(20) }),
        "live",
        3,
      ],
      [
        "an automatic write that lost the restore's number",
        copy({ updatedAt: at(20), version: 2 }),
        copy({ updatedAt: at(30) }),
        "live",
        2,
      ],
    ];
    for (const [name, a, b, state, version] of cases) {
      for (const merged of both(a, b)) {
        const { row } = merged;
        expect(row.deletedAt === null ? "live" : "deleted", name).toBe(state);
        expect(row.version, name).toBe(version);
        // The row never carries a time that names another content.
        for (const source of [a, b]) {
          if (compareHLC(row.updatedAt, source.updatedAt) === 0) expect(row, name).toEqual(source);
          else expect(compareHLC(row.updatedAt, source.updatedAt), name).toBeGreaterThan(0);
        }
        // Neither copy changes the result when it arrives again.
        for (const source of [a, b]) {
          const clock = createHLCClock({ nodeId: "other", wallClockFunction: () => 2_000 });
          expect(mergeRecord(row, source, clock), name).toMatchObject({ row, from: "held" });
          const back = mergeRecord(source, row, clock);
          expect(back.row, name).toEqual(row);
        }
      }
    }
  });

  it("keeps the time of a deletion that wins", () => {
    for (const { row } of both(deletion(10), copy({ updatedAt: at(20) }))) {
      expect(row.deletedAt).toEqual(at(10));
      expect(row.updatedAt.nodeId).toBe("merger");
    }
  });

  it("takes the later of two deletions, and the newer copy of one deletion", () => {
    const early = deletion(10, { updatedAt: at(40, "cloud") });
    for (const { row } of both(early, deletion(12))) expect(row.deletedAt).toEqual(at(12));
    // One deletion under two change times. A new time on each side would send
    // it back and forth without end.
    for (const { row } of both(early, deletion(10))) expect(row).toEqual(early);
  });

  it("writes nothing for a copy it already holds", () => {
    const row = copy({ updatedAt: at(20) });
    const clock = createHLCClock({ nodeId: "merger" });
    expect(mergeRecord(row, row, clock)).toEqual({ row, from: "held", write: false });
    expect(mergeRecord(row, copy({ updatedAt: at(5) }), clock).write).toBe(false);
  });

  it("gives a new change time above both copies, also with a clock that runs behind", () => {
    const clock = createHLCClock({ nodeId: "slow", wallClockFunction: () => 1 });
    const { row } = mergeRecord(deletion(10), copy({ updatedAt: at(9_000) }), clock);
    expect(compareHLC(row.updatedAt, at(9_000))).toBeGreaterThan(0);
  });
});
