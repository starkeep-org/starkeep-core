/**
 * The size of one answer of the cloud. An app's long rows reach a device in as
 * many answers as they need, because the cloud loads and sends only what fits.
 *
 * PGlite runs the statements. The cloud tier runs them on Aurora DSQL, behind
 * the function whose limit the world of these tests stands in for.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { createWorld, type Device, type World } from "../answer-size-world.js";

const pg = new PGlite();
afterAll(() => pg.close());

let w: World;
beforeEach(async () => {
  w = await createWorld(pg);
});

const equalToCloud = async (device: Device) => {
  for (const table of ["albums", "photos"] as const) {
    const held = device.rows(table);
    const stored = await w.cloudRows(table);
    expect(held.length).toBe(stored.length);
    // No diff of megabytes when a text differs.
    expect(JSON.stringify(held) === JSON.stringify(stored)).toBe(true);
  }
};

describe("an app's long entries", () => {
  // STA-589
  it.fails.each([
    ["8,000 letters each", () => 8_000],
    ["60,000 letters each", () => 60_000],
    ["short texts and very long ones", (i: number) => (i % 100 === 0 ? 900_000 : 40)],
  ])(
    "[SYNC-1050] all reach a new computer: %s",
    async (_name, letters) => {
      await w.fill(w.clockOf("phone"), 1_000, (i) => "x".repeat(letters(i)));
      const laptop = await w.createDevice("laptop");

      expect(await laptop.engine.sync()).toMatchObject({ complete: true, stalled: false });

      await equalToCloud(laptop);
    },
    120_000,
  );

  // STA-589
  it.fails(
    "[SYNC-1051] do not hold back a new entry of the computer",
    async () => {
      await w.fill(w.clockOf("phone"), 1_000, () => "x".repeat(60_000));
      const laptop = await w.createDevice("laptop");
      await laptop.add("mine", "from the laptop");

      await laptop.engine.sync();

      const other = await w.createDevice("desktop");
      await other.engine.sync();
      expect(other.rows("albums").map((r) => r.title)).toEqual(["from the laptop"]);
    },
    120_000,
  );
});
