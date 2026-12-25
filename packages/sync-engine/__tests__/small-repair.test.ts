/**
 * A repair moves the damaged span and little more, and stops at a refusal.
 *
 * The end of a repair is where a mistake loses a row for good: nothing but the
 * floor names a row below both watermarks. So most of these tests lose rows at
 * every place of a span and of a page.
 */
import { describe, expect, it } from "vitest";
import { ROUND_LIMIT, settle, world, type World } from "./sync-test-harness/repair-world.js";

const DAY = 86_400_000;
/** About ten rows in each span of the check, which covers 3.1 days. */
const SPACED = { stepMs: DAY / 10 };

type Direction = "to the cloud" | "to the device";
const directions: Direction[] = ["to the cloud", "to the device"];

/** An app's rows on both sides, `count` of them over many spans. */
async function appRows(count: number, page: number) {
  const w = await world("app", SPACED);
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) keys.push(await w.appRow());
  await settle(w, w.start(page));
  const missing = (direction: Direction): string[] => {
    const lacks = direction === "to the cloud" ? w.cloud.appRows : w.local.appRows;
    return keys.filter((key) => !lacks.has(key));
  };
  const lose = (direction: Direction, indexes: readonly number[]): void => {
    const side = direction === "to the cloud" ? w.cloud.appRows : w.local.appRows;
    for (const i of indexes) side.delete(keys[i]!);
  };
  const armed = async (direction: Direction) =>
    direction === "to the cloud" ? w.syncState.getRepairFloors() : w.syncState.getInboundFloors();
  return { w, missing, lose, armed };
}

const rowsMoved = (w: World, direction: Direction): number =>
  direction === "to the cloud" ? w.wire.sent.length : w.wire.received;

describe("a repair moves the damaged span and at most one more page", () => {
  it.each(directions)("for one lost row of 3,000, %s", { timeout: 60_000 }, async (direction) => {
    const { w, missing, lose, armed } = await appRows(3000, 100);
    lose(direction, [100]);
    const engine = w.start(100);
    await engine.verify();
    w.wire.received = 0;
    const repair = await engine.sync({ maxRounds: ROUND_LIMIT });
    expect(repair.complete).toBe(true);
    expect(missing(direction)).toEqual([]);
    expect(await armed(direction)).toEqual({});
    expect(rowsMoved(w, direction)).toBeLessThanOrEqual(200);
    expect(await engine.verify()).toMatchObject({ divergentBuckets: 0, missingLocally: 0 });
  });
});

describe("a repair brings back every lost row of the check", () => {
  it.each(directions.flatMap((direction) => [1, 2, 3, 7, 50].map((page) => ({ direction, page }))))(
    "wherever the row lies, $direction, with pages of $page",
    async ({ direction, page }) => {
      const count = 45;
      for (let lost = 0; lost < count; lost += 1) {
        const { w, missing, lose, armed } = await appRows(count, page);
        lose(direction, [lost]);
        const engine = w.start(page);
        await engine.verify();
        await engine.sync();
        expect(missing(direction), `row ${lost}`).toEqual([]);
        expect(await armed(direction), `row ${lost}`).toEqual({});
      }
    },
  );

  it.each(directions)("in several spans, with whole spans between them, %s", async (direction) => {
    const { w, missing, lose, armed } = await appRows(120, 7);
    lose(direction, [3, 4, 55, 100]);
    const engine = w.start(7);
    await engine.verify();
    await engine.sync();
    expect(missing(direction)).toEqual([]);
    expect(await armed(direction)).toEqual({});
  });

  it.each(directions)("after a repair that the version before stored, %s", async (direction) => {
    // That version stored no end, so its repair runs up to the newest row.
    const { w, missing, lose, armed } = await appRows(120, 7);
    lose(direction, [3, 55, 100]);
    const floors = { L: { wallTime: 0, counter: 0, nodeId: "L" } };
    if (direction === "to the cloud") await w.syncState.setRepairFloors(floors);
    else await w.syncState.setInboundFloors(floors);
    await w.start(7).sync();
    expect(missing(direction)).toEqual([]);
    expect(await armed(direction)).toEqual({});
  });

  it.each(directions)("in single rounds, %s", async (direction) => {
    const { w, missing, lose, armed } = await appRows(120, 7);
    lose(direction, [3, 55]);
    const engine = w.start(7);
    await engine.verify();
    for (let i = 0; i < 20; i += 1) await engine.exchange();
    expect(missing(direction)).toEqual([]);
    expect(await armed(direction)).toEqual({});
  });
});
