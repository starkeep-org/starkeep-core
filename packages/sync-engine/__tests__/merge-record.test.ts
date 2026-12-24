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
  return { ...base, createdAt: at(1), liveSince: at(1), updatedAt: at(1), ...over };
}

const deletion = (time: number, over: Partial<DataRecord> = {}): DataRecord =>
  copy({ deletedAt: at(time), updatedAt: at(time), ...over });
const restore = (time: number, over: Partial<DataRecord> = {}): DataRecord =>
  copy({ liveSince: at(time), updatedAt: at(time), ...over });
/** A copy that older code wrote, which says nothing of a restore. */
function older(record: DataRecord): DataRecord {
  const { liveSince: _, ...rest } = record;
  return rest;
}

const clockAt = (wallTime: number) =>
  createHLCClock({ nodeId: "merger", wallClockFunction: () => wallTime });

/** Merge in both orders, as two sides that hold one copy each do. */
const both = (a: DataRecord, b: DataRecord) => [
  mergeRecord(a, b, clockAt(1_000)),
  mergeRecord(b, a, clockAt(1_000)),
];
const state = (row: DataRecord) => (row.deletedAt === null ? "live" : "deleted");

describe("mergeRecord", () => {
  it("lets the member's last action win in both orders, and settles", () => {
    const cases: Array<[string, DataRecord, DataRecord, "deleted" | "live"]> = [
      ["a later automatic write", deletion(10), copy({ updatedAt: at(20) }), "deleted"],
      ["an earlier change", deletion(10), copy({ updatedAt: at(5) }), "deleted"],
      ["a restore", deletion(10), restore(20), "live"],
      [
        "a restore older than the deletion's new change time",
        deletion(10, { updatedAt: at(30, "cloud") }),
        restore(20),
        "live",
      ],
      ["a deletion after a restore", deletion(30), restore(20), "deleted"],
      [
        "a deletion after a restore that an automatic write followed",
        deletion(30),
        restore(20, { updatedAt: at(40) }),
        "deleted",
      ],
      [
        "a restore after the second of two deletions",
        deletion(30, { liveSince: at(20) }),
        restore(40, { version: 2 }),
        "live",
      ],
      [
        "a record of older code that a deletion had not heard of",
        deletion(10),
        older(copy({ updatedAt: at(5) })),
        "deleted",
      ],
      [
        "a write of older code after the deletion, which may be a restore",
        deletion(10),
        older(copy({ updatedAt: at(20) })),
        "live",
      ],
      [
        "a deletion of older code, and an earlier restore",
        older(deletion(30)),
        restore(20),
        "deleted",
      ],
      ["a deletion of older code, and a later restore", older(deletion(10)), restore(20), "live"],
    ];
    for (const [name, a, b, expected] of cases) {
      for (const { row } of both(a, b)) {
        expect(state(row), name).toBe(expected);
        // The row never carries a time that names another state of the record.
        for (const source of [a, b]) {
          if (compareHLC(row.updatedAt, source.updatedAt) === 0) {
            expect(row, name).toEqual({ ...source, liveSince: row.liveSince });
          } else expect(compareHLC(row.updatedAt, source.updatedAt), name).toBeGreaterThan(0);
        }
        // Neither copy changes the result when it arrives again.
        for (const source of [a, b]) {
          expect(mergeRecord(row, source, clockAt(2_000)), name).toEqual({ row, write: false });
          expect(mergeRecord(source, row, clockAt(2_000)).row, name).toMatchObject({
            deletedAt: row.deletedAt,
            updatedAt: row.updatedAt,
          });
        }
      }
    }
  });

  it("gives three copies one state, in whichever order they arrive", () => {
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ] as const;
    const times = [10, 20, 30, 40];
    const copies = [
      copy({ updatedAt: at(45) }),
      ...times.flatMap((time) => [deletion(time, { liveSince: at(time - 5) }), restore(time + 2)]),
    ];
    for (const a of copies)
      for (const b of copies)
        for (const c of copies) {
          const results = orders.map((order) => {
            const [x, y, z] = order.map((i) => [a, b, c][i]!) as [
              DataRecord,
              DataRecord,
              DataRecord,
            ];
            const clock = clockAt(1_000);
            const { liveSince, deletedAt } = mergeRecord(
              mergeRecord(x, y, clock).row,
              z,
              clock,
            ).row;
            return JSON.stringify({ liveSince, deletedAt });
          });
          expect(new Set(results).size).toBe(1);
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
    expect(mergeRecord(row, row, clockAt(1_000))).toEqual({ row, write: false });
    expect(mergeRecord(row, copy({ updatedAt: at(5) }), clockAt(1_000)).write).toBe(false);
  });

  it("fills in the time that older code left out, without a new change time", () => {
    // An old cloud drops the field from every row. A new time for each row
    // would send the whole library back and forth without end.
    const incoming = older(copy({ updatedAt: at(20) }));
    expect(mergeRecord(copy({}), incoming, clockAt(1_000))).toEqual({
      row: { ...incoming, liveSince: at(20) },
      write: true,
    });
    expect(mergeRecord(incoming, copy({}), clockAt(1_000)).write).toBe(false);
  });

  it("gives a new change time above both copies, also with a clock that runs behind", () => {
    const { row } = mergeRecord(deletion(10), copy({ updatedAt: at(9_000) }), clockAt(1));
    expect(compareHLC(row.updatedAt, at(9_000))).toBeGreaterThan(0);
  });
});
