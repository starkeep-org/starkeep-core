/** The schedule and the record of the checks that nobody asks for, without an engine. */
import { describe, expect, it } from "vitest";
import type { DigestBucket } from "@starkeep/storage-adapter";
import {
  CHECK_REQUEST,
  REPAIR_AGAIN_MS,
  afterJudged,
  afterMoving,
  currentRecord,
  firstRecord,
  isDue,
  repairsDue,
  repairsInBudget,
  spansOfRepair,
  startCheck,
  type CheckRecord,
  type Judged,
} from "../src/check-schedule.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 27);
const half = () => 0.5;

const span = (bucket: string, nodeId = "L", count = 1): DigestBucket => ({
  nodeId,
  bucket,
  count,
  scope: "photos.albums",
});
const found = (part: Partial<Judged> = {}): Judged => ({
  localRows: 100,
  peerRows: 100,
  missing: { up: [], down: [] },
  repaired: { up: [], down: [] },
  spent: 0,
  ...part,
});
const loss = (...up: DigestBucket[]) =>
  found({ missing: { up, down: [] }, repaired: { up, down: [] } });
const first = () => firstRecord(NOW, half);
const text = (record: CheckRecord) => JSON.stringify(record);

describe("when a check is due", () => {
  it("is within 20 hours after the first start", () => {
    expect(firstRecord(NOW, () => 0).dueAt).toBe(NOW);
    expect(first().dueAt).toBe(NOW + 10 * HOUR);
    expect(isDue(first(), NOW + 10 * HOUR - 1)).toBe(false);
    expect(isDue(first(), NOW + 10 * HOUR)).toBe(true);
  });

  it.each([
    { rows: 50_000, days: 7 },
    { rows: 50_001, days: 30 },
  ])("is $days days and up to 20 hours after a check of $rows rows", ({ rows, days }) => {
    for (const side of ["localRows", "peerRows"] as const) {
      const record = afterJudged(first(), NOW, found({ [side]: rows }), half);
      expect(record.dueAt).toBe(NOW + days * DAY + 10 * HOUR);
    }
  });

  it("is within 20 hours after an update that asks for a check, and once", () => {
    const old = { ...afterJudged(first(), NOW, found(), half), request: CHECK_REQUEST - 1 };
    const updated = currentRecord(text(old), NOW + HOUR, half);
    expect(updated.dueAt).toBe(NOW + 11 * HOUR);
    expect(currentRecord(text(updated), NOW + 2 * HOUR, half)).toEqual(updated);
  });

  it("does not move back for an update when it is due sooner", () => {
    const old = { ...first(), dueAt: NOW + HOUR, request: CHECK_REQUEST - 1 };
    expect(currentRecord(text(old), NOW, half).dueAt).toBe(NOW + HOUR);
  });

  it("is one day after a check that started a repair, and then a week later", () => {
    const repaired = afterJudged(first(), NOW, loss(span("00001")), half);
    expect(repaired.dueAt).toBe(NOW + DAY);
    const same = found({ missing: { up: [span("00001")], down: [] } });
    const seen = afterJudged(repaired, NOW + DAY, same, half);
    expect(seen.dueAt).toBe(NOW + DAY + 7 * DAY + 10 * HOUR);
  });

  it("is at the next sync up to five times while changes move, and then after one pause for each check", () => {
    let record = first();
    const hours = [];
    for (let check = 1; check <= 12; check += 1) {
      // A new process reads the record before each check.
      record = afterMoving(startCheck(currentRecord(text(record), NOW, half), NOW), NOW);
      hours.push((record.dueAt - NOW) / HOUR);
    }
    expect(hours).toEqual([0, 0, 0, 0, 1, 2, 4, 8, 16, 20, 20, 20]);

    // A check that judged starts the quick tries and the pauses anew.
    record = afterJudged(record, NOW, found(), half);
    for (let check = 1; check <= 5; check += 1) record = afterMoving(record, NOW);
    expect(record.dueAt).toBe(NOW + HOUR);
  });

  it.each([1, 8, 16])(
    "judges again within eight days when somebody writes for %i hours a day",
    (hours) => {
      for (let hour = 0; hour < 24; hour += 0.5) {
        // Before that, somebody wrote without a break for some days, as in a first upload.
        for (let busy = 0; busy <= 6; busy += 1) {
          const writes = (at: number) =>
            at < NOW + busy * DAY || (at - NOW - hour * HOUR + DAY) % DAY < hours * HOUR;
          let record = firstRecord(NOW, () => 0);
          let judged = NOW + busy * DAY;
          while (record.dueAt < NOW + 60 * DAY) {
            const now = record.dueAt + MINUTE;
            record = startCheck(record, now);
            if (writes(now)) {
              record = afterMoving(record, now);
              continue;
            }
            record = afterJudged(record, now, found(), () => 0);
            // The time between two judged checks, or since the busy days.
            expect(now - judged).toBeLessThan(8 * DAY);
            judged = now;
          }
          expect(NOW + 60 * DAY - judged).toBeLessThan(8 * DAY);
        }
      }
    },
  );

  it("is an hour after a check without an answer, then twice as long, up to a day", () => {
    let record = first();
    const hours = [];
    for (let check = 0; check < 7; check += 1) {
      record = startCheck(record, NOW);
      hours.push((record.dueAt - NOW) / HOUR);
    }
    expect(hours).toEqual([1, 2, 4, 8, 16, 24, 24]);
    // An answer starts the wait anew.
    expect(startCheck(afterMoving(record, NOW), NOW).dueAt).toBe(NOW + HOUR);
    expect(startCheck(afterJudged(record, NOW, found(), half), NOW).dueAt).toBe(NOW + HOUR);
  });
});

describe("which spans a check may repair", () => {
  it("leaves a span alone for 30 days, in its direction and table", () => {
    const record = afterJudged(first(), NOW, loss(span("00001")), half);
    const before = repairsDue(record, NOW + REPAIR_AGAIN_MS - 1);
    expect(before("up", span("00001"))).toBe(false);
    expect(before("down", span("00001"))).toBe(true);
    expect(before("up", span("00002"))).toBe(true);
    expect(before("up", span("00001", "other"))).toBe(true);
    expect(before("up", { ...span("00001"), scope: "photos.stories" })).toBe(true);
    expect(repairsDue(record, NOW + REPAIR_AGAIN_MS)("up", span("00001"))).toBe(true);
  });

  it("waits anew after a repair that a person asked for", () => {
    const once = afterJudged(first(), NOW, loss(span("00001")), half);
    const later = NOW + REPAIR_AGAIN_MS - DAY;
    const twice = afterJudged(once, later, loss(span("00001")), half);
    expect(twice.repairs).toHaveLength(1);
    expect(repairsDue(twice, NOW + REPAIR_AGAIN_MS)("up", span("00001"))).toBe(false);
  });

  it("takes a damaged span between two due ones along, and no span outside", () => {
    const missing = ["00001", "00002", "00003", "00004"].map((bucket) => span(bucket));
    const other = span("00002", "other");
    const due = new Set(["00002", "00004"]);
    expect(
      spansOfRepair([...missing, other], (s) => s.nodeId === "L" && due.has(s.bucket)),
    ).toEqual(missing.slice(1));
    expect(spansOfRepair(missing, () => false)).toEqual([]);
  });

  it("counts the whole channel as repaired above 500 spans", () => {
    const spans = (count: number) =>
      Array.from({ length: count }, (_, i) => span(i.toString(16).padStart(5, "0")));
    const kept = afterJudged(first(), NOW, loss(...spans(500)), half);
    expect(kept.repairs).toHaveLength(500);
    expect(kept.allRepairedAt).toBeUndefined();
    const one = afterJudged(first(), NOW, loss(...spans(501)), half);
    expect(one.repairs).toEqual([]);
    expect(repairsDue(one, NOW + DAY)("down", span("fffff"))).toBe(false);
    expect(repairsDue(one, NOW + REPAIR_AGAIN_MS)("down", span("fffff"))).toBe(true);
    // The mark survives the check of the next day, and goes once it is old.
    const next = afterJudged(one, NOW + DAY, found(), half);
    expect(next.allRepairedAt).toBe(NOW);
    const old = afterJudged(one, NOW + REPAIR_AGAIN_MS, found(), half);
    expect(old).not.toHaveProperty("allRepairedAt");
  });
});

describe("what the record says", () => {
  it("names the last check and the last ten differences", () => {
    let record = first();
    for (let day = 0; day < 12; day += 1) {
      record = afterJudged(record, NOW + day * DAY, loss(span("00001", "L", day + 1)), half);
    }
    expect(record.differences.map((d) => d.missingAtPeer)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(record.last).toEqual({
      at: NOW + 11 * DAY,
      localRows: 100,
      peerRows: 100,
      missingLocally: 0,
      missingAtPeer: 12,
    });
  });

  it("leaves it to the next check whether a repair helped", () => {
    const a = span("00001");
    const b = span("00002");
    const repaired = afterJudged(first(), NOW, loss(a), half);
    expect(repaired.differences).toEqual([{ at: NOW, missingLocally: 0, missingAtPeer: 1 }]);
    const verdict = (later: Judged) =>
      afterJudged(repaired, NOW + DAY, later, half).differences[0]!.repaired;
    expect(verdict(found())).toBe(true);
    expect(verdict(loss(a))).toBe(false);
    // Another span is another loss.
    expect(verdict(loss(b))).toBe(true);
  });

  it("calls a difference that no check repaired unrepaired while anything is missing", () => {
    const same = found({ missing: { up: [span("00001")], down: [] } });
    const seen = afterJudged(first(), NOW, same, half);
    expect(afterJudged(seen, NOW + DAY, same, half).differences[0]!.repaired).toBe(false);
    expect(afterJudged(seen, NOW + DAY, found(), half).differences[0]!.repaired).toBe(true);
  });
});

/** A record with every field set. */
const full = (): CheckRecord => ({
  ...afterJudged(first(), NOW, loss(span("00001")), half),
  allRepairedAt: NOW - DAY,
  spent: [{ at: NOW - DAY, rows: 5 }],
  stops: {
    up: {
      L: { tries: [NOW - HOUR], newest: "00000000000a:0000:L", position: "000000000001:0000:L" },
    },
    down: { C: { tries: [NOW - HOUR], newest: "00000000000a:0000:C" } },
  },
});

describe("a stored record", () => {
  it("reads back as it was", () => {
    expect(currentRecord(text(full()), NOW, half)).toEqual(full());
  });

  it("counts as none when it was cut off at any place", () => {
    const whole = text(full());
    for (let length = 0; length < whole.length; length += 1) {
      expect(currentRecord(whole.slice(0, length), NOW, half)).toEqual(first());
    }
  });

  it.each(["null", "[]", "{}", "7", '"check"', "true"])(
    "counts as none when it is %s",
    (stored) => {
      expect(currentRecord(stored, NOW, half)).toEqual(first());
    },
  );

  it("counts as none without any one of its required fields, or with a wrong one", () => {
    const record = full() as unknown as Record<string, unknown>;
    for (const field of Object.keys(record)) {
      if (field !== "last" && field !== "allRepairedAt") {
        const { [field]: _gone, ...rest } = record;
        expect(currentRecord(JSON.stringify(rest), NOW, half), `without ${field}`).toEqual(first());
      }
      const wrong = { ...record, [field]: "soon" };
      expect(currentRecord(JSON.stringify(wrong), NOW, half), `wrong ${field}`).toEqual(first());
    }
  });

  it("counts as none when it plans the next check for a day that no check plans", () => {
    const far = { ...full(), dueAt: NOW + 32 * DAY };
    expect(currentRecord(text(far), NOW, half)).toEqual(first());
  });
});

describe("the budget of the repairs that nobody asked for", () => {
  /** A writer with ten rows in each of 100 spans, and the pages hold 50 rows. */
  const bucketOf = (i: number) => (0x10000 + i).toString(16);
  const rowsOf = (nodeId: string, spans: number) =>
    Array.from({ length: spans }, (_, i) => span(bucketOf(i), nodeId, 10));
  const held = { up: rowsOf("L", 100), down: rowsOf("L", 100) };
  const lost = (...at: number[]) => ({ up: at.map((i) => span(bucketOf(i))), down: [] });
  const spentAt = (...entries: { at: number; rows: number }[]): CheckRecord => ({
    ...first(),
    spent: entries,
  });

  it("counts the rows of the spans and one page after them, up to the writer's newest row", () => {
    const choose = repairsInBudget(first(), NOW, 50);
    expect(choose(lost(10), held).spent).toBe(60);
    expect(choose(lost(10, 20), held).spent).toBe(160);
    expect(choose(lost(98), held).spent).toBe(20);
    expect(choose(lost(0, 99), held).spent).toBe(1000);
    expect(choose(lost(), held).spent).toBe(0);
  });

  it("holds a repair back until it fits, and takes no other one in the meantime", () => {
    const missing = { up: lost(0, 99).up, down: [span(bucketOf(3), "C")] };
    const sides = { up: held.up, down: rowsOf("C", 5) };
    const none = { repaired: { up: [], down: [] }, spent: 0 };
    const record = spentAt({ at: NOW - 30 * DAY + 1, rows: 1 });
    expect(repairsInBudget(record, NOW, 50)(missing, sides)).toEqual(none);
    // The larger one first, and the other one once there is room again.
    expect(repairsInBudget(record, NOW + 1, 50)(missing, sides)).toEqual({
      repaired: { up: missing.up, down: [] },
      spent: 1000,
    });
  });

  it("is the larger of the two sides", () => {
    const missing = { up: [], down: [span(bucketOf(0), "C"), span(bucketOf(99), "C")] };
    const few = rowsOf("L", 5);
    const down = repairsInBudget(first(), NOW, 50)(missing, { up: few, down: rowsOf("C", 100) });
    expect(down).toEqual({ repaired: missing, spent: 1000 });
    const up = repairsInBudget(first(), NOW, 50)(lost(0, 99), { up: held.up, down: few });
    expect(up.spent).toBe(1000);
  });

  it("goes to a side that waited before one that had its repair", () => {
    // Neither side ever gets better, and the budget has room for one of them.
    const missing = { up: lost(0, 99).up, down: [span(bucketOf(0), "C"), span(bucketOf(19), "C")] };
    const sides = { up: held.up, down: rowsOf("C", 20) };
    let record = first();
    const turns: string[] = [];
    for (let now = NOW; now < NOW + 150 * DAY; now += DAY) {
      if (!isDue(record, now)) continue;
      const chosen = repairsInBudget(record, now, 50)(missing, sides);
      for (const side of ["up", "down"] as const)
        if (chosen.spent && chosen.repaired[side].length) turns.push(side);
      record = afterJudged(record, now, found({ missing, ...chosen }), half);
    }
    expect(turns).toEqual(["up", "down", "up", "down", "up"]);
  });

  it("counts a turn for one writer in one direction only", () => {
    const ends = (author: string) => [span(bucketOf(0), author), span(bucketOf(19), author)];
    const listed = afterJudged(first(), NOW - DAY, loss(span(bucketOf(50))), half);
    const none = { up: [], down: [] };

    // The same writer in the other direction. The budget has 1,000 rows.
    const other = { up: lost(0, 99).up, down: ends("L") };
    const sides = { up: held.up, down: rowsOf("L", 20) };
    expect(repairsInBudget(listed, NOW, 50)(other, sides)).toEqual({
      repaired: { ...none, down: other.down },
      spent: 200,
    });

    // Another writer in the same direction. The budget has 1,200 rows, and 200 are gone.
    const record = { ...listed, spent: [{ at: NOW - DAY, rows: 200 }] };
    const both = { up: [...lost(0, 99).up, ...ends("C")], down: [] };
    const up = [...held.up, ...rowsOf("C", 20)];
    expect(repairsInBudget(record, NOW, 50)(both, { up, down: [] })).toEqual({
      repaired: { ...none, up: ends("C") },
      spent: 200,
    });
  });

  it("goes to the largest repair in the end, although a small one comes back every few days", () => {
    const sides = { up: held.up, down: rowsOf("C", 20) };
    let record = first();
    let small = 0;
    let large: number | undefined;
    for (let day = 0; day < 80 && large === undefined; day += 1) {
      const now = NOW + day * DAY;
      if (!isDue(record, now)) continue;
      const missing = {
        up: day < 5 ? [] : lost(0, 99).up,
        down: [span(bucketOf(day % 20), "C")],
      };
      const chosen = repairsInBudget(record, now, 50)(missing, sides);
      if (chosen.repaired.down.length > 0) small += 1;
      if (chosen.repaired.up.length > 0) large = day;
      record = afterJudged(record, now, found({ missing, ...chosen }), half);
    }
    expect(small).toBeGreaterThan(0);
    expect(large).toBeLessThanOrEqual(39);
  });

  it("has room for two full pages in a small channel", () => {
    const sides = { up: rowsOf("L", 5), down: rowsOf("L", 5) };
    const choose = (rows: number) => repairsInBudget(spentAt({ at: NOW, rows }), NOW, 50);
    expect(choose(50)(lost(0), sides).spent).toBe(50);
    expect(choose(51)(lost(0), sides).spent).toBe(0);
  });

  it("starts each repair that fits, and keeps what it spends for 30 days", () => {
    const missing = { up: lost(10).up, down: [span(bucketOf(3), "C")] };
    const sides = { up: held.up, down: rowsOf("C", 5) };
    const { repaired, spent } = repairsInBudget(first(), NOW, 50)(missing, sides);
    expect(repaired).toEqual(missing);
    expect(spent).toBe(80);
    let record = afterJudged(first(), NOW, found({ spent }), half);
    record = afterJudged(record, NOW + DAY, found(), half);
    expect(record.spent).toEqual([{ at: NOW, rows: 80 }]);
    expect(afterJudged(record, NOW + 30 * DAY, found(), half).spent).toEqual([]);
  });
});

describe("a clock that changes", () => {
  it("keeps every wait when it goes back a year", () => {
    const back = NOW - 365 * DAY;
    const record = currentRecord(text(full()), back, half);
    const age = (r: CheckRecord) => ({
      due: r.dueAt - r.savedAt,
      last: r.savedAt - r.last!.at,
      differences: r.differences.map(({ at }) => r.savedAt - at),
      repairs: r.repairs.map(({ at }) => r.savedAt - at),
      spent: r.spent.map(({ at }) => r.savedAt - at),
      all: r.savedAt - r.allRepairedAt!,
      up: r.savedAt - r.stops.up["L"]!.tries[0]!,
      down: r.savedAt - r.stops.down["C"]!.tries[0]!,
    });
    expect(record.savedAt).toBe(back);
    expect(age(record)).toEqual(age(full()));
    // The next check still knows which difference its repair belongs to.
    const next = afterJudged(record, back + DAY, loss(span("00001")), half);
    expect(next.differences[0]!.repaired).toBe(false);
  });

  it("starts one check when it jumps ahead a year, and none for that when it comes back", () => {
    const checked = afterJudged(first(), NOW, found(), half);
    const ahead = NOW + 365 * DAY;
    expect(isDue(currentRecord(text(checked), ahead, half), ahead)).toBe(true);
    const again = { ...afterJudged(checked, ahead, found(), half), savedAt: ahead };
    const back = currentRecord(text(again), NOW + HOUR, half);
    expect(back.dueAt).toBe(NOW + HOUR + 7 * DAY + 10 * HOUR);
  });
});
