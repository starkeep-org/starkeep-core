/**
 * The responder's walk over its files, against the plain form of the same walk
 * in `sync-test-harness/whole-page-walk.ts`.
 *
 * Every device reads the bytes watermark as "these uploads are done", so the
 * mark must never pass a file that the cloud lacks. The walk looks at each
 * author's first file before it reads a page of rows, and it must move the mark
 * as a walk over whole pages does, exchange for exchange, until it has read as
 * many pages as one exchange may.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compareHLC,
  createDataRecord,
  serializeHLC,
  type HLCTimestamp,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import {
  createInProcessSyncTransport,
  createMemoryByteCoverageStore,
  type ByteWalkReport,
} from "../src/transports/in-process-transport.js";
import type { FileRowSources } from "../src/file-rows.js";
import type { ScanCapableApplier, Watermarks } from "../src/types.js";
import { FILE_RECORDS_TABLE } from "./sync-test-harness/index.js";
import { buildSide } from "./sync-test-harness/side.js";
import { wholePageWalk } from "./sync-test-harness/whole-page-walk.js";

const APP = "photos";

/** A small generator with a seed (mulberry32), so that a library can run again. */
function randomOf(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    chance: (p: number) => next() < p,
    /** A whole number from `low` to `high`. */
    between: (low: number, high: number) => low + Math.floor(next() * (high - low + 1)),
  };
}

type FileState =
  | "held"
  /** Held in an archive class: storage still answers that the object exists. */
  | "archived"
  | "missing"
  /** Marked as kept out of the cloud, which holds no object for it. */
  | "declined";

/**
 * One library on one channel, and the exchanges until its mark rests. Compares
 * both walks after each exchange, and returns what the library covered.
 */
async function compareWalks(seed: number, options: { appChannel: boolean; large: boolean }) {
  const random = randomOf(seed);
  const cloud = await buildSide({ role: "cloud", nodeId: "cloud", wallClock: () => 1, appId: APP });
  const files = new Map<string, FileState>();
  const hlcOfKey = new Map<string, HLCTimestamp>();
  const seen = { deleted: 0, equalTimes: 0, failures: 0, declined: 0, rows: 0 };

  let nextId = 0;
  const addRow = async (hlc: HLCTimestamp, deleted: boolean, state: FileState) => {
    const id = `r${nextId++}`;
    const key = `files/${id}`;
    if (!deleted) {
      files.set(key, state);
      hlcOfKey.set(key, hlc);
    }
    if (state === "declined") seen.declined += 1;
    if (deleted) seen.deleted += 1;
    seen.rows += 1;
    const deletedAt = deleted ? hlc : null;
    if (options.appChannel) {
      cloud.appRows.set(`${APP}::${FILE_RECORDS_TABLE}::${id}`, {
        id,
        object_storage_key: key,
        content_hash: id,
        size_bytes: 1,
        updated_at: serializeHLC(hlc),
        node_id: hlc.nodeId,
        deleted_at: deletedAt && serializeHLC(deletedAt),
      });
      return;
    }
    const record = createDataRecord(
      {
        type: "image/jpeg",
        originAppId: APP,
        contentHash: id,
        objectStorageKey: key,
        mimeType: "image/jpeg",
        sizeBytes: 1,
      },
      cloud.clock,
    );
    await cloud.db.put({ ...record, id: id as StarkeepId, updatedAt: hlc, deletedAt });
  };

  // Authors differ in how many rows they hold, and in how many of those are
  // deletions or lack a file.
  const authors = Array.from({ length: random.between(1, options.large ? 3 : 6) }, (_, i) => {
    const deletions = [0, 0.1, 0.5, 0.97][random.between(0, 3)]!;
    const missing = options.large ? 0.002 : [0, 0.03, 0.3][random.between(0, 2)]!;
    return { nodeId: `n${i}`, wallTime: 1_000 * i, deletions, missing };
  });
  const write = async (author: (typeof authors)[number], count: number) => {
    for (let left = count; left > 0; ) {
      author.wallTime += random.between(1, 5);
      const hlc = { wallTime: author.wallTime, counter: 0, nodeId: author.nodeId } as HLCTimestamp;
      const run = Math.min(
        left,
        random.chance(0.2) ? random.between(2, random.chance(0.05) ? 40 : 4) : 1,
      );
      if (run > 1) seen.equalTimes += 1;
      for (let i = 0; i < run; i += 1) {
        const state: FileState = random.chance(author.missing)
          ? "missing"
          : random.chance(0.05)
            ? "declined"
            : random.chance(0.1)
              ? "archived"
              : "held";
        await addRow(hlc, random.chance(author.deletions), state);
      }
      left -= run;
    }
  };
  for (const author of authors) {
    await write(author, options.large ? random.between(300, 1_600) : random.between(0, 45));
  }

  // A question to storage that fails gives both walks the same answer within
  // one exchange, and another one in the next.
  const failureRate = [0, 0.02][random.between(0, 1)]!;
  let failing = new Set<string>();
  const isHeld = async (key: string) => {
    if (failing.has(key)) throw new Error("[test] storage did not answer");
    return files.get(key) === "held" || files.get(key) === "archived";
  };
  cloud.storage.has = isHeld;
  const declinesBlobs = async (keys: readonly string[]) =>
    new Set(keys.filter((key) => files.get(key) === "declined"));

  const applier = cloud.applier as ScanCapableApplier;
  const sources: FileRowSources = options.appChannel
    ? {
        records: null,
        fileTables: [
          {
            appId: APP,
            scanSince: (from, limit) => applier.scanSince(APP, FILE_RECORDS_TABLE, from, limit),
          },
        ],
      }
    : { records: cloud.db, fileTables: [] };
  let report: ByteWalkReport | undefined;
  let held: readonly StarkeepId[] = [];
  const transport = createInProcessSyncTransport({
    databaseAdapter: cloud.db,
    clock: cloud.clock,
    objectStorage: cloud.storage,
    syncCommonRecords: !options.appChannel,
    ...(options.appChannel
      ? { appSyncableSource: { namespaces: cloud.namespaces, applier: cloud.applier } }
      : {}),
    byteCoverage: createMemoryByteCoverageStore(),
    declinesBlobs,
    onWalk: (walk) => void (report = walk),
    onFilesHeld: async (ids) => void (held = ids),
  });

  let mark: Watermarks = {};
  let exchanges = 0;
  /** Exchanges until the mark rests with every question answered. */
  const settle = async () => {
    for (let resting = false; !resting; ) {
      failing = new Set([...files.keys()].filter(() => random.chance(failureRate)));
      if (exchanges % 3 === 2) failing.clear();
      seen.failures += failing.size;
      held = [];
      const { responderByteWatermarks, responderWatermarks } = await transport.exchange({
        watermarks: {},
        limit: 0,
      });
      const old = await wholePageWalk(sources, mark, responderWatermarks, isHeld, declinesBlobs);
      const where = `seed ${seed}, exchange ${exchanges}`;
      expect(responderByteWatermarks, where).toEqual(old.to);
      expect(report!.pins, where).toEqual(old.pins);
      expect([...held].sort(), where).toEqual([...old.passed].sort());
      // The safety property itself, without either walk.
      for (const [key, state] of files) {
        if (state !== "missing") continue;
        const hlc = hlcOfKey.get(key)!;
        const to = responderByteWatermarks![hlc.nodeId];
        expect(to === undefined || compareHLC(to, hlc) < 0, `${where}: ${key} passed`).toBe(true);
      }
      resting = failing.size === 0 && JSON.stringify(old.to) === JSON.stringify(mark);
      mark = old.to;
      exchanges += 1;
    }
  };

  await settle();
  // Some missing files arrive, and the authors write more rows.
  for (const [key, state] of files) {
    if (state === "missing" && random.chance(0.6)) files.set(key, "held");
  }
  for (const author of authors) {
    if (author.wallTime > 0 && random.chance(0.5)) await write(author, random.between(1, 20));
  }
  await settle();
  for (const [key, state] of files) if (state === "missing") files.set(key, "held");
  await settle();
  // With every file there, the mark covers every row.
  expect(mark, `seed ${seed}, at rest`).toEqual(
    options.appChannel
      ? await applier.getNodeWatermarks(APP, FILE_RECORDS_TABLE)
      : await cloud.db.getNodeWatermarks(),
  );
  return { ...seen, authors: authors.length, exchanges };
}

const at = (nodeId: string, wallTime: number) => ({ wallTime, counter: 0, nodeId });

/** One row with a file, whose ID and storage key are `<nodeId>-<wallTime>`. */
async function addFile(
  cloud: Awaited<ReturnType<typeof buildSide>>,
  nodeId: string,
  wallTime: number,
) {
  const id = `${nodeId}-${wallTime}`;
  const record = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: APP,
      contentHash: id,
      objectStorageKey: id,
      mimeType: "image/jpeg",
      sizeBytes: 1,
    },
    cloud.clock,
  );
  await cloud.db.put({ ...record, id: id as StarkeepId, updatedAt: at(nodeId, wallTime) });
}

describe("the responder's walk over its files", () => {
  // A failed question warns once for each key.
  beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
  afterEach(() => void vi.restoreAllMocks());

  const totals = async (seeds: number, large: boolean) => {
    const sum: Record<string, number> = {};
    for (let seed = 1; seed <= seeds; seed += 1) {
      const covered = await compareWalks(seed, { appChannel: seed % 2 === 0, large });
      for (const [name, n] of Object.entries(covered)) sum[name] = (sum[name] ?? 0) + n;
    }
    return sum;
  };

  it("moves the mark as a walk over whole pages does, over 300 random libraries", async () => {
    const covered = await totals(300, false);
    for (const [name, n] of Object.entries(covered)) expect(n, name).toBeGreaterThan(100);
  }, 60_000);

  it("moves the mark as a walk over whole pages does, across the border of a page", async () => {
    const covered = await totals(16, true);
    expect(covered["rows"]).toBeGreaterThan(16_000);
  }, 60_000);

  it("reads one author at a time, and passes nothing that a later read did not vouch for", async () => {
    const cloud = await buildSide({
      role: "cloud",
      nodeId: "cloud",
      wallClock: () => 1,
      appId: APP,
    });
    const missing = new Set<string>();
    const add = (nodeId: string, wallTime: number) => addFile(cloud, nodeId, wallTime);
    for (let wallTime = 1; wallTime <= 5; wallTime += 1) {
      await add("a", wallTime);
      await add("b", wallTime);
    }
    cloud.storage.has = async (key) => !missing.has(key);

    /** The rows that each read of the walk returned. */
    let pages: string[][] = [];
    let betweenReads = async () => {};
    const querySince = cloud.db.querySince.bind(cloud.db);
    cloud.db.querySince = async (from, limit) => {
      // The walk's reads alone: the exchange below asks for no rows itself.
      if (limit === 0) return querySince(from, limit);
      if (pages.length === 1) await betweenReads();
      const page = await querySince(from, limit);
      pages.push(page.rows.map((row) => row.id));
      return page;
    };
    const walk = async () => {
      pages = [];
      const transport = createInProcessSyncTransport({
        databaseAdapter: cloud.db,
        clock: cloud.clock,
        objectStorage: cloud.storage,
      });
      return (await transport.exchange({ watermarks: {}, limit: 0 })).responderByteWatermarks;
    };
    const rest = (author: string) => [2, 3, 4, 5].map((wallTime) => `${author}-${wallTime}`);

    expect(await walk()).toEqual({ a: at("a", 5), b: at("b", 5) });
    expect(pages).toEqual([["a-1", "b-1"], rest("a"), rest("b")]);

    // Two missing files arrive after the walk read the rows watermark: one of an
    // author that it reads on for, and one of an author that is new to it.
    betweenReads = async () => {
      for (const key of ["a-6", "c-1"]) missing.add(key);
      await add("a", 6);
      await add("a", 7);
      await add("c", 1);
    };
    expect(await walk()).toEqual({ a: at("a", 5), b: at("b", 5) });
    expect(pages[1]).toEqual([...rest("a"), "a-6", "a-7", "c-1"]);

    betweenReads = async () => {
      throw new Error("[test] the database did not answer");
    };
    expect(await walk()).toEqual({});
  });

  it("reads a limited number of pages for many authors, and still passes every file that is there", async () => {
    const cloud = await buildSide({
      role: "cloud",
      nodeId: "cloud",
      wallClock: () => 1,
      appId: APP,
    });
    // More authors than one walk reads pages.
    const authors = Array.from({ length: 100 }, (_, i) => `n${String(i).padStart(2, "0")}`);
    for (const nodeId of authors) {
      for (const wallTime of [1, 2, 3]) await addFile(cloud, nodeId, wallTime);
    }
    // In the first page of the first walk, in its last page, and at two authors without a page.
    const missing = new Set(["n00-2", "n63-3", "n98-1", "n99-2"]);
    cloud.storage.has = async (key) => !missing.has(key);
    let scans = 0;
    const querySince = cloud.db.querySince.bind(cloud.db);
    cloud.db.querySince = async (from, limit) => {
      if (limit > 0) scans += 1;
      return querySince(from, limit);
    };
    const transport = createInProcessSyncTransport({
      databaseAdapter: cloud.db,
      clock: cloud.clock,
      objectStorage: cloud.storage,
      byteCoverage: createMemoryByteCoverageStore(),
    });
    const walk = async () => {
      scans = 0;
      return (await transport.exchange({ watermarks: {}, limit: 0 })).responderByteWatermarks!;
    };

    const first = await walk();
    // Each author's first timestamp in one scan, and then the pages.
    expect(scans).toBe(1 + 64);
    // Each author's mark rests below its missing file, and an author without a
    // page passes its first timestamp alone.
    const marks = (most: (author: number) => number) =>
      Object.fromEntries(
        authors.flatMap((a, i) => {
          const gap = [1, 2, 3].find((wallTime) => missing.has(`${a}-${wallTime}`)) ?? 4;
          const mark = Math.min(gap - 1, most(i));
          return mark > 0 ? [[a, at(a, mark)]] : [];
        }),
      );
    expect(first).toEqual(marks((i) => (i < 64 ? 3 : 1)));
    await walk();
    expect(await walk()).toEqual(marks(() => 3));
  });

  it("reaches the newest file of an author behind enough busy ones to take every page", async () => {
    const cloud = await buildSide({
      role: "cloud",
      nodeId: "cloud",
      wallClock: () => 1,
      appId: APP,
    });
    cloud.storage.has = async () => true;
    const transport = createInProcessSyncTransport({
      databaseAdapter: cloud.db,
      clock: cloud.clock,
      objectStorage: cloud.storage,
      byteCoverage: createMemoryByteCoverageStore(),
    });
    // As many busy authors as one walk reads pages, and one that sorts after them.
    const busy = Array.from({ length: 64 }, (_, i) => `n${String(i).padStart(2, "0")}`);
    for (let wallTime = 1; wallTime <= 5; wallTime += 1) await addFile(cloud, "z", wallTime);

    // Before each exchange, every busy author writes two files and the last one writes one.
    const behind: number[] = [];
    for (let wallTime = 6; wallTime <= 24; wallTime += 2) {
      for (const nodeId of busy) {
        await addFile(cloud, nodeId, wallTime);
        await addFile(cloud, nodeId, wallTime + 1);
      }
      await addFile(cloud, "z", wallTime);
      const { responderByteWatermarks } = await transport.exchange({ watermarks: {}, limit: 0 });
      behind.push(wallTime - responderByteWatermarks!["z"]!.wallTime);
    }
    expect(behind).toContain(0);
  });
});
