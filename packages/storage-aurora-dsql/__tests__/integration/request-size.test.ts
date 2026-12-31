/**
 * The size of one request of a device. An app's long rows leave a device in as
 * many requests as they need, because the cloud's function takes at most 6 MB.
 *
 * PGlite stands in for Aurora DSQL, and a refusal with the status 413 for the
 * function. `e2e-aws/src/answer-size-steps.ts` sends the rows to a real cloud.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { createWorld, type Device, type World } from "../answer-size-world.js";

const pg = new PGlite();
afterAll(() => pg.close());

let w: World;
beforeEach(async () => {
  w = await createWorld(pg);
});
afterEach(() => vi.restoreAllMocks());

/** Whether two devices show the same rows. No diff of megabytes when a text differs. */
const expectSameRows = (one: Device, other: Device) => {
  for (const table of ["albums", "photos"] as const) {
    expect(other.rows(table).length).toBe(one.rows(table).length);
    expect(JSON.stringify(other.rows(table)) === JSON.stringify(one.rows(table))).toBe(true);
  }
};

describe("an app's long entries", () => {
  /** 1,000 entries of an import, each with a text of `letters(i)` letters, reach another computer. */
  const leave = async (letters: (i: number) => number): Promise<void> => {
    const laptop = await w.createDevice("laptop");
    for (let i = 0; i < 1_000; i += 1) await laptop.add(`row-${i}`, "x".repeat(letters(i)));

    expect(await laptop.engine.sync()).toMatchObject({ complete: true, stalled: false });

    const desktop = await w.createDevice("desktop");
    await desktop.engine.sync();
    expect(desktop.rows("albums")).toHaveLength(1_000);
    expectSameRows(laptop, desktop);
    expect(w.seen.requests.filter(({ refused }) => refused)).toEqual([]);
  };

  // STA-637
  it.fails(
    "[SYNC-1060] all leave a computer with 8,000 letters each",
    async () => {
      await leave(() => 8_000);
    },
    120_000,
  );

  // STA-637
  it.fails(
    "[SYNC-1060] all leave a computer with 60,000 letters each",
    async () => {
      await leave(() => 60_000);
    },
    120_000,
  );

  // STA-637
  it.fails(
    "[SYNC-1060] all leave a computer as short texts and very long ones",
    async () => {
      await leave((i) => (i % 100 === 0 ? 900_000 : 40));
    },
    120_000,
  );
});
