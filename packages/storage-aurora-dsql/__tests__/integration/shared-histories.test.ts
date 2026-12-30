/**
 * Every short history of shared entries on computers, and a fixed list of longer
 * ones (STA-463): all copies end alike, the last allowed action wins each field,
 * nobody sees a refused value, and each refused action stands in a list.
 *
 * `SHARED_HISTORIES_DEPTH` raises the length of the short ones. Two actions take
 * about a minute, and each action more takes about 15 times as long.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createDatabasePool } from "../pglite-pool.js";
import { SETS, World, everyHistory, longHistory, type Wrong } from "../shared-histories.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const DEPTH = Number(process.env["SHARED_HISTORIES_DEPTH"] ?? 2);
const LONG = Number(process.env["SHARED_HISTORIES_LONG"] ?? 60);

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
const shortest = (wrong: readonly Wrong[]) =>
  [...wrong].sort((a, b) => a.history.length - b.history.length).slice(0, 5);

describe.each(Object.entries(SETS))("shared entries: %s", (name, set) => {
  it(`end alike after every history of up to ${DEPTH} actions (APP-DATA-986, APP-DATA-987)`, async () => {
    const world = await World.open(await takeDatabase(), set.rule, set.offsets);
    const started = Date.now();
    const { histories, wrong } = await everyHistory(world, set, DEPTH);
    if (DEPTH > 2) {
      const seconds = Math.round((Date.now() - started) / 1000);
      process.stdout.write(
        JSON.stringify({ name, histories, wrong: wrong.length, seconds }) + "\n",
      );
    }
    expect(shortest(wrong)).toEqual([]);
    expect(histories).toBeGreaterThan(50);
  }, 7_200_000);

  it(`end alike after ${LONG} longer histories`, async () => {
    const world = await World.open(await takeDatabase(), set.rule, set.offsets);
    const start = await world.save();
    const wrong: Wrong[] = [];
    for (let seed = 1; seed <= LONG; seed += 1) {
      await world.load(start);
      const pick = numbers(seed);
      const one = await longHistory(world, set, 5 + pick(16), pick);
      if (one) wrong.push(one);
    }
    expect(shortest(wrong)).toEqual([]);
  }, 7_200_000);
});
