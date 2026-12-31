/**
 * The size of one answer of the cloud. An app's long rows reach a device in as
 * many answers as they need, because the cloud loads and sends only what fits.
 *
 * PGlite runs the statements. The cloud tier runs them on Aurora DSQL, behind
 * the function whose limit the world of these tests stands in for.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { serializeHLC, type HLCTimestamp } from "@starkeep/protocol-primitives";
import { MAX_ANSWER_BYTES } from "../../../sync-engine/src/answer-size.js";
import type { AppSyncableRowEntry, SyncExchangeRequest } from "../../../sync-engine/src/index.js";
import {
  createWorld,
  replyBytes,
  type Device,
  type Table,
  type World,
} from "../answer-size-world.js";

const pg = new PGlite();
afterAll(() => pg.close());

let w: World;
beforeEach(async () => {
  w = await createWorld(pg);
});
afterEach(() => vi.restoreAllMocks());

const equalToCloud = async (device: Device) => {
  for (const table of ["albums", "photos"] as const) {
    const held = device.rows(table);
    const stored = await w.cloudRows(table);
    expect(held.length).toBe(stored.length);
    // No diff of megabytes when a text differs.
    expect(JSON.stringify(held) === JSON.stringify(stored)).toBe(true);
  }
};

/** Whether the cloud kept the limit in each statement and each answer. One row alone may pass it. */
const expectWithinLimit = () => {
  const several = w.seen.loads.filter(({ rows }) => rows > 1).map(({ bytes }) => bytes);
  expect(Math.max(0, ...several)).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
  const answers = w.seen.answers.filter(({ rows }) => rows.length > 1);
  expect(Math.max(0, ...answers.map(({ rows }) => replyBytes(rows)))).toBeLessThanOrEqual(
    MAX_ANSWER_BYTES,
  );
};

const idsOf = (rows: readonly AppSyncableRowEntry[]) => rows.map((r) => r.row!["id"]);
const ask = (request: Partial<SyncExchangeRequest> = {}) =>
  w.answer({ watermarks: {}, limit: 1_000, ...request });
/** The position of a caller that stored `rows`, which come in the order of their times. */
const after = (rows: readonly AppSyncableRowEntry[], from = {}) => ({
  ...from,
  ...Object.fromEntries(rows.map((r) => [r.timestamp.nodeId, r.timestamp])),
});
const measures = (table: Table) => (text: string) =>
  text.includes("octet_length(") && text.includes(`app__${table}"`);
const loads = (table: Table) => (text: string) =>
  text.startsWith("select * from") && text.includes(`app__${table}"`);

describe("an app's long entries", () => {
  /** 1,000 entries, each with a text of `letters(i)` letters, reach a new computer. */
  const reachesNewComputer = async (letters: (i: number) => number): Promise<void> => {
    await w.fill(w.clockOf("phone"), 1_000, (i) => "x".repeat(letters(i)));
    const laptop = await w.createDevice("laptop");

    expect(await laptop.engine.sync()).toMatchObject({ complete: true, stalled: false });

    await equalToCloud(laptop);
    expectWithinLimit();
  };

  it("[SYNC-1050] all reach a new computer with 8,000 letters each", async () => {
    await reachesNewComputer(() => 8_000);
  }, 120_000);

  it("[SYNC-1050] all reach a new computer with 60,000 letters each", async () => {
    await reachesNewComputer(() => 60_000);
  }, 120_000);

  it("[SYNC-1050] all reach a new computer as short texts and very long ones", async () => {
    await reachesNewComputer((i) => (i % 100 === 0 ? 900_000 : 40));
  }, 120_000);

  it("[SYNC-1051] do not hold back a new entry of the computer", async () => {
    await w.fill(w.clockOf("phone"), 1_000, () => "x".repeat(60_000));
    const laptop = await w.createDevice("laptop");
    await laptop.add("mine", "from the laptop");

    await laptop.engine.sync();

    const other = await w.createDevice("desktop");
    await other.engine.sync();
    expect(other.rows("albums").map((r) => r.title)).toEqual(["from the laptop"]);
  }, 120_000);

  it("[SYNC-1052] hold back no other entry, also with the longest texts that the cloud stores", async () => {
    const phone = w.clockOf("phone");
    // Aurora DSQL takes 1 MiB in one text and 2 MiB in one row.
    const text = "x".repeat(1_000_000);
    await w.store(phone.now(), [{ table: "albums", id: "longest", title: text, note: text }]);
    await w.fill(phone, 20, (i) => `entry ${i}`);
    const laptop = await w.createDevice("laptop");

    expect(await laptop.engine.sync()).toMatchObject({ complete: true });

    await equalToCloud(laptop);
    expectWithinLimit();
  });

  it("[SYNC-1053] count as rows to download in a check, not as missing, while they arrive", async () => {
    await w.fill(w.clockOf("phone"), 1_000, () => "x".repeat(8_000));
    const laptop = await w.createDevice("laptop");
    await laptop.engine.exchange({ push: false });
    const arrived = laptop.rows("photos").length;
    expect(arrived).toBeGreaterThan(0);

    const found = await laptop.engine.verify();

    expect(found).toMatchObject({
      settled: false,
      missingLocally: 0,
      missingAtPeer: 0,
      pendingDownload: 1_000 - arrived,
    });
    expect(await laptop.engine.checkNow()).toMatchObject({
      settled: true,
      missingLocally: 0,
      missingAtPeer: 0,
    });
    await equalToCloud(laptop);
  });

  it("[SYNC-1054] reach a computer that sends what the first release sent", async () => {
    await w.fill(w.clockOf("phone"), 1_000, () => "x".repeat(60_000));
    const laptop = await w.createDevice("laptop", {
      request: ({ watermarks, records, labels, appSyncableRows, limit, maxBytes }) => ({
        watermarks,
        ...(records ? { records } : {}),
        ...(labels ? { labels } : {}),
        ...(appSyncableRows ? { appSyncableRows } : {}),
        limit,
        maxBytes,
      }),
    });
    await laptop.add("mine", "from the laptop");

    expect(await laptop.engine.sync()).toMatchObject({ complete: true });

    await equalToCloud(laptop);
    expectWithinLimit();
  }, 120_000);
});

describe("the limit of one answer", () => {
  it.each([
    // The function sends a quotation mark as four bytes, and the store counts two.
    ["quotation marks", 100, '"'.repeat(60_000)],
    ["letters of two bytes", 100, "é".repeat(60_000)],
    ["an emoji", 100, "🏔".repeat(30_000)],
    ["nothing at all", 3_000, ""],
  ])(
    "holds for texts of %s",
    async (_name, count, text) => {
      await w.fill(w.clockOf("phone"), count, () => text);
      const laptop = await w.createDevice("laptop");

      expect(await laptop.engine.sync()).toMatchObject({ complete: true });

      await equalToCloud(laptop);
      expectWithinLimit();
    },
    60_000,
  );

  it("lets a row that alone passes it travel by itself, and the next answer brings the rest", async () => {
    const phone = w.clockOf("phone");
    // Five quarters of the limit in the reply, where a quotation mark takes four bytes.
    const text = '"'.repeat((MAX_ANSWER_BYTES * 5) / 32);
    await w.store(phone.now(), [{ table: "albums", id: "first", title: "a" }]);
    await w.store(phone.now(), [{ table: "photos", id: "large", title: text, note: text }]);
    await w.fill(phone, 3, () => "behind", { table: "albums" });

    const answers = [];
    let watermarks = {};
    for (let more = true; more; ) {
      const answer = await ask({ watermarks });
      answers.push(idsOf(answer.appSyncableRows ?? []));
      watermarks = after(answer.appSyncableRows ?? [], watermarks);
      more = answer.hasMore;
    }

    expect(replyBytes({ text, note: text })).toBeGreaterThan(MAX_ANSWER_BYTES);
    expect(answers).toEqual([["first"], ["large"], ["row-00000", "row-00001", "row-00002"]]);
  });

  it("holds for a store that cannot measure", async () => {
    w.changeApplier((applier) =>
      Object.assign(applier, { measureSince: undefined, readThrough: undefined }),
    );
    await w.fill(w.clockOf("phone"), 300, () => "x".repeat(20_000));
    const laptop = await w.createDevice("laptop");

    expect(await laptop.engine.sync()).toMatchObject({ complete: true });

    await equalToCloud(laptop);
    expect(w.seen.answers.length).toBeGreaterThan(1);
    expect(Math.max(...w.seen.answers.map(({ rows }) => replyBytes(rows)))).toBeLessThanOrEqual(
      MAX_ANSWER_BYTES,
    );
  });
});

describe("the reads of one answer", () => {
  const reads = () => w.seen.statements.filter((text) => /app__(albums|photos)"/.test(text)).length;

  it.each([
    ["no row", 0, 0],
    ["one row", 1, 2],
    ["1,000 short rows", 1_000, 7],
  ])("for %s", async (_name, count, expected) => {
    const phone = w.clockOf("phone");
    const held = phone.now();
    await w.store(held, [{ table: "photos", id: "held", title: "held" }]);
    await w.fill(phone, count, () => "x".repeat(200), { prefix: "new" });

    const answer = await ask({ watermarks: { phone: held } });

    expect(answer.appSyncableRows).toHaveLength(count);
    expect(answer.hasMore).toBe(false);
    expect(reads()).toBe(expected);
  });
});

describe("the position of a device", () => {
  /** Runs `act` once, before the first statement that `matches`. */
  const once = (matches: (text: string) => boolean, act: () => Promise<void> | void) => {
    let done = false;
    w.hooks.before = async (text) => {
      if (done || !matches(text)) return;
      done = true;
      await act();
    };
  };

  it("passes no row that changes between the measuring and the loading", async () => {
    const phone = w.clockOf("phone");
    await w.fill(phone, 5, (i) => `entry ${i}`);
    once(loads("photos"), () =>
      w.store(phone.now(), [{ table: "photos", id: "row-00002", title: "changed" }]),
    );
    const laptop = await w.createDevice("laptop");

    await laptop.engine.sync();
    expect(laptop.rows("photos").map((r) => r.id)).toEqual([
      "row-00000",
      "row-00001",
      "row-00003",
      "row-00004",
    ]);

    await laptop.engine.sync();
    await equalToCloud(laptop);
  });

  it.each([
    ["measured", measures],
    ["loaded", loads],
  ])("passes no row of a table that cannot be %s", async (_name, matches) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const phone = w.clockOf("phone");
    // The table that fails holds the older rows, and the answer reads it first.
    await w.fill(phone, 3, () => "older", { table: "albums" });
    await w.fill(phone, 3, () => "newer", { table: "photos" });
    await w.fill(w.clockOf("tablet"), 3, () => "of another writer", { prefix: "tablet" });
    once(matches("albums"), () => {
      throw new Error("the table does not answer");
    });

    const answer = await ask();

    expect(idsOf(answer.appSyncableRows ?? [])).toEqual([
      "tablet-00000",
      "tablet-00001",
      "tablet-00002",
    ]);
    expect(answer.hasMore).toBe(true);
    const laptop = await w.createDevice("laptop");
    await laptop.engine.sync();
    await equalToCloud(laptop);
  });

  it("stays below rows that a request with a limit of zero leaves", async () => {
    await w.fill(w.clockOf("phone"), 3, () => "x");

    expect(await ask({ limit: 0 })).toMatchObject({ appSyncableRows: [], hasMore: true });
    expect(w.seen.statements.filter((text) => /app__photos"/.test(text))).toEqual([]);
  });

  it("never divides the rows of one time, also where the limit falls between two tables", async () => {
    const phone = w.clockOf("phone");
    // Five rows fit into an answer, and six do not.
    const text = "x".repeat((MAX_ANSWER_BYTES * 7) / 40);
    await w.fill(phone, 4, () => text);
    const at: HLCTimestamp = phone.now();
    await w.store(at, [
      { table: "albums", id: "one", title: text },
      { table: "photos", id: "two", title: text },
    ]);

    const first = await ask();
    expect(idsOf(first.appSyncableRows!)).toEqual([
      "row-00000",
      "row-00001",
      "row-00002",
      "row-00003",
    ]);
    const second = await ask({ watermarks: after(first.appSyncableRows!) });
    expect(idsOf(second.appSyncableRows!).sort()).toEqual(["one", "two"]);
    expect([first.hasMore, second.hasMore]).toEqual([true, false]);
  });
});

describe("a full answer to a push that lost", () => {
  it("leaves the version out, reports a position below it, and brings it after the rows", async () => {
    const phone = w.clockOf("phone");
    const pushed = w.clockOf("laptop").now();
    const won = phone.now();
    // The rows fill one answer and a half.
    const letters = (MAX_ANSWER_BYTES * 3) / 200;
    await w.store(won, [{ table: "albums", id: "contested", title: "y".repeat(letters) }]);
    await w.fill(phone, 100, () => "x".repeat(letters));
    const push = (watermarks: SyncExchangeRequest["watermarks"]) =>
      ask({
        watermarks,
        takesWinningVersions: true,
        appSyncableRows: [
          {
            timestamp: pushed,
            appId: "app",
            table: "albums",
            op: "insert",
            row: { id: "contested", title: "older", updated_at: serializeHLC(pushed) },
          },
        ],
      });

    // The caller's position lies above the version, so no scan brings it.
    const full = await push({ phone: won });
    expect(idsOf(full.appSyncableRows!)).not.toContain("contested");
    expect(full.hasMore).toBe(true);
    const reported = full.responderWatermarks["laptop"];
    expect(reported === undefined || serializeHLC(reported) < serializeHLC(pushed)).toBe(true);

    const last = await push(after(full.appSyncableRows!));
    expect(idsOf(last.appSyncableRows!)).toContain("contested");
    expect(last.hasMore).toBe(false);
    expect(
      new Set([...full.appSyncableRows!, ...last.appSyncableRows!].map((r) => r.row!["id"])).size,
    ).toBe(101);
  });
});
