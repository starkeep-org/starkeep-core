/**
 * Random histories of an app's rows leave a device through requests that are cut
 * at a small limit, and the device never counts a row as sent that the cloud
 * lacks.
 *
 * The device writes rows of random sizes to two tables, and some rows share one
 * time. It writes while the cloud works and between two requests. Requests and
 * answers get lost, the cloud refuses requests and stores only a part of others,
 * syncs stop halfway, and the device restarts. Some rows are too large for every
 * request until a later edit. A second writer stores rows in the cloud, and the
 * cloud loses rows of both, so the device sends rows of the second writer as well.
 *
 * After each sync the test compares the position that the device noted with the
 * rows of the cloud. A sync that ends leaves the two equal at once. Every third
 * history runs beside a cloud that limits no answer, as an earlier release. Half
 * of the histories hold short rows only, so that the limit of rows cuts and not
 * the limit of bytes. A failure names the seed of its history.
 */
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { compareHLC, deserializeHLC } from "@starkeep/protocol-primitives";
import { bytesInReply } from "../../../sync-engine/src/answer-size.js";
import { SyncRefusedError } from "../../../sync-engine/src/index.js";
import { TABLES, createWorld, type Device, type Table, type World } from "../answer-size-world.js";

const actual = await vi.importActual<typeof import("../../../sync-engine/src/answer-size.js")>(
  "../../../sync-engine/src/answer-size.js",
);
const LIMIT = 20_000;
/** The limit of an answer, in its proportion to the one of a request. */
const ANSWER_LIMIT = (LIMIT * actual.MAX_ANSWER_BYTES) / actual.MAX_REQUEST_BYTES;
/** What the function takes, in the proportion of 6 MB to the limit of a request. */
const FUNCTION_LIMIT = (LIMIT * 6 * 1024 * 1024) / actual.MAX_REQUEST_BYTES;
const cloud = vi.hoisted(() => ({ earlier: false }));
vi.mock("../../../sync-engine/src/answer-size.js", async (original) => ({
  ...(await original<object>()),
  MAX_REQUEST_BYTES: 20_000,
  get MAX_ANSWER_BYTES() {
    return cloud.earlier ? Number.MAX_SAFE_INTEGER : ANSWER_LIMIT;
  },
}));

const pg = new PGlite();
afterAll(() => pg.close());
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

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
const met = {
  cutByBytes: 0,
  cutByRows: 0,
  alone: 0,
  tooLarge: 0,
  refused: 0,
  lostRequests: 0,
  lostAnswers: 0,
  storedInPart: 0,
  writesDuringRequests: 0,
  losses: 0,
  rowsOfAnother: 0,
  endedSyncs: 0,
  restarts: 0,
};
const FAULT = /the connection broke|the cloud refused|413/;

/** Makes the cloud of `w` load and send whole tables, as a release before the limit of answers. */
const makeEarlier = (w: World) => {
  cloud.earlier = true;
  w.changeApplier((applier) =>
    Object.assign(applier, { measureSince: undefined, readThrough: undefined }),
  );
};

async function history(seed: number): Promise<string[]> {
  const random = seeded(seed);
  const pick = (n: number) => Math.floor(random() * n);
  cloud.earlier = false;
  const w: World = await createWorld(pg);
  if (seed % 3 === 0) makeEarlier(w);
  const phone = w.clockOf("phone");
  const shortOnly = seed % 2 === 0;
  const text = () => {
    const kind = shortOnly ? 0 : random();
    const length = kind < 0.5 ? pick(200) : kind < 0.9 ? pick(6_000) : pick(40_000);
    return ["x", '"', "é"][pick(3)]!.repeat(length);
  };
  const faults: string[] = [];
  const fault = (what: string) => void faults.push(`seed ${seed}: ${what}`);
  const ids: { table: Table; id: string }[] = [];
  const place = () => {
    const made = { table: TABLES[pick(2)]!, id: `row-${String(ids.length).padStart(4, "0")}` };
    ids.push(made);
    return made;
  };

  /** Whether a row landed since the current sync began. */
  let landed = false;
  let quiet = false;
  let storedInPart = false;
  const maxItems = 3 + pick(40);
  const key = (row: { table: string; id: string }) => `${row.table} ${row.id}`;
  /** Rows that the cloud lost, until it has them again. The device cannot know of them. */
  const lostRows = new Set<string>();

  const device: Device = await w.createDevice("laptop", {
    maxItems,
    functionLimit: FUNCTION_LIMIT,
    request(request) {
      const rows = request.appSyncableRows ?? [];
      const times = new Set(rows.map((r) => JSON.stringify(r.timestamp)));
      met.rowsOfAnother += rows.filter((r) => r.timestamp.nodeId === "phone").length;
      if (times.size > 1 && rows.length > maxItems) fault(`a request of ${rows.length} rows`);
      if (rows.length === 0 || quiet) return request;
      if (pick(14) === 0) {
        met.lostRequests += 1;
        throw new Error("the connection broke");
      }
      if (pick(14) === 0) {
        met.refused += 1;
        throw new SyncRefusedError("the cloud refused the request");
      }
      if (times.size === 1 || pick(8) > 0) return request;
      met.storedInPart += 1;
      storedInPart = true;
      // An app's rows never share a time in Starkeep, so a cloud that stops
      // never divides the rows of one.
      const last = [...rows].sort((a, b) => compareHLC(a.timestamp, b.timestamp))[
        pick(rows.length - 1)
      ]!.timestamp;
      const upToLast = rows.filter((r) => compareHLC(r.timestamp, last) <= 0);
      return { ...request, appSyncableRows: upToLast };
    },
    async answer() {
      const inPart = storedInPart;
      storedInPart = false;
      if (quiet) return;
      if (ids.length < 120 && pick(6) === 0) await write();
      if (inPart || pick(10) === 0) {
        if (!inPart) met.lostAnswers += 1;
        throw new Error("the connection broke");
      }
    },
  });
  /** One change of the device: new and edited rows that share one time. */
  const write = async () => {
    landed = true;
    const at = device.now();
    const changed = new Set<string>();
    for (let more = pick(7) === 0 ? 1 + pick(4) : 1; more > 0; more -= 1) {
      const old = ids.length > 0 && pick(4) === 0 ? ids[pick(ids.length)]! : null;
      if (old && device.rows(old.table).some((r) => r.id === old.id) && !changed.has(key(old))) {
        changed.add(key(old));
        await device.change(old.id, text(), old.table, at);
      } else {
        const { table, id } = place();
        changed.add(key({ table, id }));
        await device.add(id, text(), table, at);
      }
    }
  };
  w.hooks.before = async (statement) => {
    // While the cloud stores a request and reads its answer.
    if (quiet || ids.length >= 120 || !/app__(albums|photos)"/.test(statement)) return;
    if (pick(60) > 0) return;
    met.writesDuringRequests += 1;
    await write();
  };

  /** Each row that the device counts as sent is in the cloud, in this version or a newer one. */
  const compareNoted = async (when: string) => {
    const noted = await device.sentUpTo();
    for (const table of TABLES) {
      const stored = new Map((await w.cloudRows(table)).map((r) => [r.id, r.updated_at]));
      for (const id of stored.keys()) lostRows.delete(key({ table, id }));
      for (const { id, updated_at } of device.rows(table)) {
        const at = deserializeHLC(updated_at);
        const upTo = noted[at.nodeId];
        if (!upTo || compareHLC(at, upTo) > 0 || lostRows.has(key({ table, id }))) continue;
        const there = stored.get(id);
        if (!there || compareHLC(deserializeHLC(there), at) < 0)
          fault(`${id} counts as sent ${when}`);
      }
    }
  };
  const compare = async (when: string) => {
    for (const table of TABLES) {
      const [held, stored] = [device.rows(table), await w.cloudRows(table)];
      if (JSON.stringify(held) !== JSON.stringify(stored)) fault(`${table} differs ${when}`);
    }
  };
  const check = async () => {
    const wasQuiet = quiet;
    quiet = true;
    const found = await device.engine.verify();
    quiet = wasQuiet;
    return found;
  };

  for (let i = 5 + pick(40); i > 0; i -= 1) await write();
  for (let sync = 0; sync < 12; sync += 1) {
    landed = false;
    if (pick(4) === 0) {
      met.restarts += 1;
      device.restart();
    }
    try {
      const { complete } = await device.engine.sync({ maxRounds: pick(3) === 0 ? 2 : 1_000 });
      if (complete && !landed && lostRows.size === 0) {
        met.endedSyncs += 1;
        await compare("at the end of a sync");
      }
    } catch (error) {
      if (!FAULT.test((error as Error).message)) throw error;
    }
    storedInPart = false;
    await compareNoted(`after sync ${sync}`);
    if (lostRows.size === 0 && pick(4) === 0) {
      const found = await check();
      if (found.missingAtPeer + found.missingLocally > 0)
        fault("a check names a row without a loss");
    }
    if (pick(2) === 0) for (let i = pick(8); i > 0; i -= 1) await write();
    if (pick(3) === 0) {
      const { table, id } = place();
      await w.store(phone.now(), [{ table, id, title: text() }]);
    }
    if (pick(6) === 0) {
      const table = TABLES[pick(2)]!;
      const stored = await w.cloudRows(table);
      const from = pick(stored.length + 1);
      // The device sends again only what it holds.
      const here = new Set(device.rows(table).map((r) => r.id));
      const gone = stored.slice(from, from + 1 + pick(6)).filter((r) => here.has(r.id));
      if (gone.length > 0) met.losses += 1;
      await w.lose(
        table,
        gone.map((r) => r.id),
      );
      for (const { id } of gone) lostRows.add(key({ table, id }));
    }
    if (lostRows.size > 0 && pick(3) === 0) await check();
  }

  quiet = true;
  // The person shortens the entries that no request can carry, also as the five
  // rows of one time.
  for (const table of TABLES) {
    for (const row of device.rows(table)) {
      if (bytesInReply(row) > LIMIT / 5) await device.change(row.id, "short", table);
    }
  }
  for (let i = 0; i < 4; i += 1) {
    await device.engine.sync();
    await check();
  }
  const last = await device.engine.sync();
  if (!last.complete) fault("the last sync did not end");
  await compare("at the end");

  for (const { bytes, rows, refused } of w.seen.requests) {
    if (rows.length === 0) continue;
    const times = new Set(rows.map((r) => JSON.stringify(r.timestamp)));
    const size = rows.reduce((sum, row) => sum + bytesInReply(row), 0);
    if (times.size > 1 && size > LIMIT) fault(`a request of ${size} bytes`);
    if (refused && times.size > 1) fault(`the function refused ${bytes} bytes of several times`);
    if (size > LIMIT) met.alone += 1;
    if (refused) met.tooLarge += 1;
    if (size > LIMIT / 2 && size <= LIMIT) met.cutByBytes += 1;
    if (rows.length === maxItems) met.cutByRows += 1;
  }
  return faults;
}

it("[SYNC-1062] long entries leave a computer for a cloud of an earlier release", async () => {
  const w = await createWorld(pg);
  makeEarlier(w);
  const laptop = await w.createDevice("laptop", { functionLimit: FUNCTION_LIMIT });
  for (let i = 0; i < 100; i += 1) await laptop.add(`row-${i}`, "x".repeat(8_000));

  expect(await laptop.engine.sync()).toMatchObject({ complete: true });

  expect(await w.cloudRows("albums")).toEqual(laptop.rows("albums"));
  expect(w.seen.requests.some(({ refused }) => refused)).toBe(false);
});

it("no row counts as sent before the cloud has it, and each reaches the cloud", async () => {
  const faults: string[] = [];
  for (let seed = 1; seed <= HISTORIES; seed += 1) faults.push(...(await history(seed)));
  expect(faults).toEqual([]);
  for (const [what, count] of Object.entries(met)) expect(count, what).toBeGreaterThan(10);
}, 180_000);
