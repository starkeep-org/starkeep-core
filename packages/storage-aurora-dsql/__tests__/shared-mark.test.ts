/**
 * The mark of a set: whether a computer that reads by it gets every entry, and
 * how large it grows (STA-463).
 *
 * Many containers write. A transaction can end up to five minutes after the
 * entry got its time, the clocks of two containers differ by up to two seconds,
 * and a time can run up to five minutes ahead.
 */
import { serializeHLC } from "@starkeep/protocol-primitives";
import { describe, expect, it } from "vitest";
import {
  nextMark,
  parseMark,
  serializeMark,
  type SharedMark,
} from "../src/app-syncable/shared-mark.js";

const MINUTE = 60_000;
const time = (wallTime: number, nodeId = "cloud-a", counter = 0) =>
  serializeHLC({ wallTime, counter, nodeId });

/** Numbers that a failure can repeat (mulberry32). */
function numbers(seed: number) {
  let a = seed;
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

/** Whether the cloud sends an entry of this time under the mark. */
const lacks = (mark: SharedMark, at: string) =>
  at > mark.f && !mark.n.some((k) => k.slice(18) === at.slice(18) && at <= k);

function run(seed: number, page: number, steps: number) {
  const pick = numbers(seed);
  interface Container {
    readonly id: string;
    readonly skew: number;
    wallTime: number;
    counter: number;
    busy: boolean;
  }
  const containers: Container[] = [];
  const landed: string[] = [];
  let open: { at: string; ends: number; by: Container }[] = [];
  const got = new Set<string>();
  let now = 1_800_000_000_000;
  let mark: SharedMark = { f: "", n: [] };
  let largest = 0;

  const read = () => {
    const owed = landed.filter((at) => lacks(mark, at)).sort();
    const sent = owed.slice(0, page);
    for (const at of sent) got.add(at);
    const wall = now + pick(4001) - 2000;
    const text = serializeMark(
      new Map([["todos", nextMark(mark, sent, owed.length > page, wall)]]),
    );
    largest = Math.max(largest, text.length);
    // The next container may be two seconds behind the one that made the mark.
    mark = parseMark(text, wall - 4000).get("todos")!;
    return owed.length > page;
  };
  const land = (all = false) => {
    for (const one of open.filter((o) => all || o.ends <= now)) {
      landed.push(one.at);
      one.by.busy = false;
    }
    open = open.filter((o) => o.by.busy);
  };
  for (let step = 0; step < steps; step += 1) {
    now += [200, 2000, 30_000, 4 * MINUTE, 60 * MINUTE][pick(5)]!;
    land();
    for (let writes = pick(3); writes > 0 && open.length < 10; writes -= 1) {
      const idle = containers.filter((c) => !c.busy);
      let by = idle[pick(Math.max(1, idle.length))];
      if (!by || pick(5) === 0) {
        const id = `cloud-2026/12/29/[$LATEST]${String(containers.length).padStart(32, "0")}`;
        by = { id, skew: pick(4001) - 2000, wallTime: 0, counter: 0, busy: false };
        containers.push(by);
      }
      const ahead = pick(10) === 0 ? now + pick(5 * MINUTE) : 0;
      const wallTime = Math.max(by.wallTime, now + by.skew, ahead);
      by.counter = wallTime === by.wallTime ? by.counter + 1 : 0;
      by.wallTime = wallTime;
      by.busy = true;
      const ends = now + (pick(5) === 0 ? pick(5 * MINUTE) : pick(500));
      open.push({ at: time(wallTime, by.id, by.counter), ends, by });
    }
    if (pick(2) === 0) read();
  }
  now += 5 * MINUTE;
  land(true);
  while (read());
  read();
  return { missed: landed.filter((at) => !got.has(at)).length, written: landed.length, largest };
}

describe("the mark of a set", () => {
  it("misses no entry in 3,000 runs, and stays below 2 KB", () => {
    let written = 0;
    for (let seed = 1; seed <= 3000; seed += 1) {
      const one = run(seed, 1 + (seed % 40), 60);
      expect(one.missed, `run ${seed}`).toBe(0);
      expect(one.largest, `run ${seed}`).toBeLessThan(2048);
      written += one.written;
    }
    expect(written).toBeGreaterThan(100_000);
  });

  it("stays small after many containers", () => {
    const long = run(3, 1000, 20_000);
    expect(long.missed).toBe(0);
    expect(long.largest).toBeLessThan(2048);
  }, 60_000);

  it("counts as none when the cloud cannot have made it", () => {
    const now = 1_800_000_000_000;
    const good: SharedMark = { f: time(now - 1), n: [time(now + MINUTE)] };
    const text = (table: unknown, v: unknown = 1) =>
      JSON.stringify({ v, tables: { todos: table, results: good } });
    expect(parseMark(text(good), now).get("todos")).toEqual(good);
    for (const wrong of [
      null,
      7,
      [],
      {},
      { ...good, f: 1 },
      { ...good, f: "yesterday" },
      { ...good, f: "'; drop table" },
      { ...good, f: time(now + 1) },
      { ...good, n: "all" },
      { ...good, n: ["x"] },
      { ...good, n: Array.from({ length: 1001 }, () => time(now)) },
    ]) {
      const parsed = parseMark(text(wrong), now);
      expect(parsed.get("todos"), JSON.stringify(wrong)?.slice(0, 80)).toBeUndefined();
      expect(parsed.get("results")).toEqual(good);
    }
    for (const whole of [null, 5, "", "{", "5", "null", "[]", '{"v":1}', text(good, 2)]) {
      expect(parseMark(whole, now).size, String(whole)).toBe(0);
    }
  });
});
