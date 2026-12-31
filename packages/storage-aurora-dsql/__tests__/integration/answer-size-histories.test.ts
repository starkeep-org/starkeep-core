/**
 * Random histories of an app's rows reach a device through answers that are cut
 * at a small limit, and no answer lifts the device's position over a row that
 * it leaves out.
 *
 * Up to three writers of unequal activity fill two tables with rows of random
 * sizes. Some rows share one time, also across the tables. Rows land and change
 * between two requests and between two statements of one answer, statements
 * fail, answers get lost, and syncs stop halfway. After each answer the test
 * looks for a row below the new position that the answer lacks. A check at a
 * random moment may name no row as missing. A sync that ends leaves the device
 * equal to the cloud at once.
 *
 * Half of the histories hold short rows only, so that the limit of rows cuts and
 * not the limit of bytes. A failure names the seed of its history.
 */
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { compareHLC, deserializeHLC, type HLCTimestamp } from "@starkeep/protocol-primitives";
import { bytesInReply } from "../../../sync-engine/src/answer-size.js";
import { TABLES, createWorld, type Device, type Table, type World } from "../answer-size-world.js";

const LIMIT = vi.hoisted(() => 20_000);
vi.mock("../../../sync-engine/src/answer-size.js", async (original) => ({
  ...(await original<object>()),
  MAX_ANSWER_BYTES: LIMIT,
}));

const pg = new PGlite();
afterAll(() => pg.close());
beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));

const HISTORIES = 60;

function seeded(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What the histories went through, so that a run without cuts counts as a failure. */
const met = { cuts: 0, rowsDuringAnswers: 0, failed: 0, lost: 0, checks: 0, alone: 0 };

async function history(seed: number): Promise<string[]> {
  const random = seeded(seed);
  const pick = (n: number) => Math.floor(random() * n);
  const w: World = await createWorld(pg);
  const writers = ["phone", "tablet", "desktop"].slice(0, 1 + pick(3)).map((id) => w.clockOf(id));
  const [busiest, albums] = [random(), random()];
  const shortOnly = seed % 2 === 0;
  const text = () => {
    const kind = shortOnly ? 0 : random();
    const length = kind < 0.5 ? pick(200) : kind < 0.9 ? pick(6_000) : pick(40_000);
    return ["x", '"', "é"][pick(3)]!.repeat(length);
  };
  const ids: { table: Table; id: string }[] = [];
  /** Stores new rows and changes some that another writer may have stored. */
  const write = async (times: number) => {
    for (let i = 0; i < times; i += 1) {
      const writer = writers[random() < busiest ? 0 : pick(writers.length)]!;
      const changed = new Map<string, { table: Table; id: string; title: string }>();
      for (let more = pick(7) === 0 ? 1 + pick(4) : 1; more > 0; more -= 1) {
        const old = ids.length > 0 && pick(5) === 0 ? ids[pick(ids.length)]! : null;
        const place = old ?? {
          table: random() < albums ? TABLES[0] : TABLES[1],
          id: `row-${String(ids.length).padStart(4, "0")}`,
        };
        if (!old) ids.push(place);
        changed.set(place.id, { ...place, title: text() });
      }
      await w.store(writer.now(), [...changed.values()]);
    }
  };

  const faults: string[] = [];
  const fault = (what: string) => void faults.push(`seed ${seed}: ${what}`);
  /** Whether a row landed since the current sync began. */
  let landed = false;
  let quiet = false;
  let most = 0;
  const device: Device = await w.createDevice("laptop", {
    request: (request) => ({ ...request, limit: request.limit === 0 ? 0 : (most = 3 + pick(40)) }),
    async answer(answer, { watermarks }) {
      const rows = answer.appSyncableRows ?? [];
      if (answer.hasMore && rows.length > 0) met.cuts += 1;
      const times = new Set(rows.map((r) => JSON.stringify(r.timestamp)));
      const bytes = rows.reduce((sum, row) => sum + bytesInReply(row), 0);
      if (bytes > LIMIT) met.alone += 1;
      if (times.size > 1 && bytes > LIMIT) fault(`an answer of ${bytes} bytes`);
      if (times.size > 1 && rows.length > most) fault(`an answer of ${rows.length} rows`);

      const position: Record<string, HLCTimestamp> = {};
      for (const { timestamp } of rows) {
        const held = position[timestamp.nodeId];
        if (!held || compareHLC(timestamp, held) > 0) position[timestamp.nodeId] = timestamp;
      }
      const sent = new Set(rows.map((r) => `${r.table} ${r.row!["id"] as string}`));
      for (const table of TABLES) {
        for (const row of await w.cloudRows(table)) {
          const at = deserializeHLC(row.updated_at);
          const [from, to] = [watermarks[at.nodeId], position[at.nodeId]];
          const passed = to && compareHLC(at, to) <= 0 && !(from && compareHLC(at, from) <= 0);
          if (passed && !sent.has(`${table} ${row.id}`)) fault(`an answer passes ${row.id}`);
        }
      }
      if (quiet) return;
      if (ids.length < 90 && pick(5) === 0) {
        landed = true;
        await write(1 + pick(3));
      }
      if (pick(12) === 0) {
        met.lost += 1;
        throw new Error("the answer got lost");
      }
    },
  });
  w.hooks.before = async (statement) => {
    // Between two statements that read the tables, as another container writes.
    if (quiet || !/^select .*app__(albums|photos)"/.test(statement)) return;
    if (pick(15) === 0) {
      met.failed += 1;
      throw new Error("the table does not answer");
    }
    if (pick(12) > 0 || ids.length >= 90) return;
    landed = true;
    met.rowsDuringAnswers += 1;
    await write(1 + pick(2));
  };

  const compare = async (when: string) => {
    for (const table of TABLES) {
      const [held, stored] = [device.rows(table), await w.cloudRows(table)];
      if (JSON.stringify(held) !== JSON.stringify(stored)) fault(`${table} differs ${when}`);
    }
  };
  const check = async (when: string) => {
    const wasQuiet = quiet;
    quiet = true;
    met.checks += 1;
    const { missingLocally, missingAtPeer } = await device.engine.verify();
    if (missingLocally + missingAtPeer > 0) {
      fault(`a check ${when} misses ${missingLocally} here and ${missingAtPeer} there`);
    }
    quiet = wasQuiet;
  };

  await write(5 + pick(60));
  for (let i = 1 + pick(3); i > 0; i -= 1) await device.add(`mine-${i}`, text());
  for (let sync = 0; sync < 12; sync += 1) {
    landed = false;
    try {
      const { complete } = await device.engine.sync({ maxRounds: pick(3) === 0 ? 2 : 1_000 });
      if (complete && !landed) await compare("at the end of a sync");
    } catch (error) {
      if (!/the answer got lost|the table does not answer/.test((error as Error).message))
        throw error;
    }
    if (pick(3) === 0) await check("between two syncs");
    if (pick(3) === 0) await write(pick(3));
  }
  quiet = true;
  const last = await device.engine.sync();
  if (!last.complete) fault("the last sync did not end");
  await compare("at the end");
  await check("at the end");
  return faults;
}

it("no answer passes a row that it leaves out, and no check names one as missing", async () => {
  const faults: string[] = [];
  for (let seed = 1; seed <= HISTORIES; seed += 1) faults.push(...(await history(seed)));
  expect(faults).toEqual([]);
  for (const count of Object.values(met)) expect(count).toBeGreaterThan(10);
}, 180_000);
