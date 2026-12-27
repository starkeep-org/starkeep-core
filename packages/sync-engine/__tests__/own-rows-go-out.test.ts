/**
 * Two promises rank above every missed edit, whatever the cloud's answers hold:
 * a device's own new rows go out, and each sync ends.
 *
 * The device missed edits of its older rows, so it offers older versions, and
 * the cloud's own new rows fill each answer. More rows of the device follow the
 * missed edits than one push takes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { serializeHLC, type HLCTimestamp } from "@starkeep/protocol-primitives";
import { MAX_ANSWER_BYTES } from "../src/transports/winning-versions.js";
import type { SyncExchangeResponse } from "../src/types.js";
import {
  APP_ID,
  PAGE,
  settle,
  world,
  type Side,
  type World,
} from "./sync-test-harness/repair-world.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const SYNCS = 12;
/** Every sync here ends long before. */
const ROUNDS = 40;
const LARGE = "x".repeat(MAX_ANSWER_BYTES / 4);

const by = (side: Side, nodeId: string): HLCTimestamp => ({ ...side.clock.now(), nodeId });

async function write(side: Side, id: string, at: HLCTimestamp, payload: string): Promise<void> {
  await side.applier.apply({
    appId: APP_ID,
    table: "test_rows",
    op: "insert",
    where: { id },
    row: { id, payload, updated_at: serializeHLC(at), deleted_at: null },
    timestamp: at,
  });
}

async function missedEdits(): Promise<World> {
  const w = await world("app");
  await w.appRow();
  const ids = ["m0", "m1", "m2"];
  for (const id of ids) await write(w.local, id, w.local.clock.now(), "first");
  await settle(w);
  for (const id of ids) {
    await write(w.local, id, w.local.clock.now(), "own");
    const at = by(w.cloud, "P");
    await write(w.cloud, id, at, "edited");
    await w.syncState.setWatermarks({ ...(await w.syncState.getWatermarks()), P: at });
  }
  for (let i = 0; i < PAGE + 2; i += 1) await w.appRow();
  return w;
}

/** What the network or the cloud does to the answer of one exchange, counted from 1 in each sync. */
type Answer = (exchange: number, answer: SyncExchangeResponse) => SyncExchangeResponse;
const LOST = "the answer got lost";
const lost = () => {
  throw new Error(LOST);
};
const answers: Record<string, Answer> = {
  "all answers arrive": (_, answer) => answer,
  "the third answer of each sync gets lost": (n, answer) => (n === 3 ? lost() : answer),
  "the second answer of each sync gets lost": (n, answer) => (n === 2 ? lost() : answer),
  "the cloud reports a part of its positions": (n, answer) =>
    n % 2 === 0 ? { ...answer, coverageComplete: false } : answer,
};

describe.each(Object.keys(answers))("beside full answers, when %s", (name) => {
  describe.each([
    ["stores", 40],
    ["cannot store", 6],
  ])("and this device %s the cloud's new rows", (stores, large) => {
    it.each([
      [0, 0],
      [0, 4],
      [31_000, 0],
      [31_000, 4],
    ])("with rounds of %i ms and %i changes in each sync", async (roundMs, changes) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const w = await missedEdits();
      for (let i = 0; i < large; i += 1) await write(w.cloud, `z${i}`, by(w.cloud, "Z"), LARGE);
      if (stores === "cannot store") {
        const apply = w.local.applier.apply.bind(w.local.applier);
        vi.spyOn(w.local.applier, "apply").mockImplementation(async (entry, ...rest) => {
          if (entry.row?.["payload"] === LARGE) throw new Error("no such column");
          return apply(entry, ...rest);
        });
      }
      let exchanges = 0;
      let changed = 0;
      const engine = w.start(PAGE, {
        transport: {
          async exchange(request) {
            now += roundMs;
            exchanges += 1;
            if (exchanges > 1 && exchanges <= 1 + changes) {
              await write(w.cloud, `y${(changed += 1)}`, by(w.cloud, "Y"), "small");
            }
            return answers[name]!(exchanges, await w.transport.exchange(request));
          },
        },
      });

      const waiting: string[][] = [];
      for (let i = 0; i < SYNCS; i += 1) {
        await w.appRow();
        exchanges = 0;
        const done = await engine.sync({ maxRounds: ROUNDS }).catch((err: Error) => {
          if (err.message !== LOST) throw err;
          return null;
        });
        expect(exchanges).toBeLessThan(ROUNDS);
        waiting.push(await w.missingInCloud());
        // A sync that ends by itself leaves nothing here.
        if (done) expect(waiting.at(-1)).toEqual([]);
        // A lost answer ends a sync early, and its rows go out within the next three.
        const before = waiting.at(-4) ?? [];
        expect(waiting.at(-1)!.filter((row) => before.includes(row))).toEqual([]);
      }
    });
  });
});
