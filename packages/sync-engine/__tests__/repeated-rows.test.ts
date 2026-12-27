/**
 * A sync ends, although the cloud answers and its position never reaches the
 * rows that a device sends.
 *
 * The device then has the same rows to send in each round. They wait while the
 * sync goes on with everything that still moves, and a sync in which nothing
 * else moves ends without reading as finished.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDataRecord,
  generateId,
  type DataRecord,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { createSyncEngine } from "../src/sync-engine.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import type {
  ExchangeResult,
  SyncExchangeRequest,
  SyncExchangeResponse,
  SyncTransport,
} from "../src/types.js";
import type { FailingObjectStorageAdapter } from "./sync-test-harness/failure-injection.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import { answerOfOlderCloud } from "./sync-test-harness/older-cloud.js";
import { buildSide } from "./sync-test-harness/side.js";
import { uploaderClockFor } from "./sync-test-harness/uploader-clock.js";

type Exchange = SyncTransport["exchange"];
type Side = Awaited<ReturnType<typeof buildSide>>;

const APP_ID = "photos";
const PAGE = 10;
/** Rounds one sync may take before the test calls it endless. */
const ROUND_LIMIT = 200;

/** The rows that a mock database holds, to undo a write as a lost edit does. */
const rowsOf = (side: Side) => (side.db as unknown as { store: Map<StarkeepId, DataRecord> }).store;

/** A device and an earlier version of the cloud on Drive's channel, with the rows that each push carried. */
async function world() {
  let t = 0;
  const wallClock = () => t++;
  const local = await buildSide({ role: "local", nodeId: "L", wallClock, appId: APP_ID });
  const cloud = await buildSide({ role: "cloud", nodeId: "C", wallClock, appId: APP_ID });
  const syncState = createMemorySyncStateStore();
  /** The IDs of the rows in each push, one entry for each request that held rows. */
  const pushes: string[][] = [];
  const cloudNow = createInProcessSyncTransport({
    databaseAdapter: cloud.db,
    clock: cloud.clock,
    objectStorage: cloud.storage,
    syncCommonRecords: true,
  });
  // A newer cloud sends the edit that the device missed, and nothing repeats.
  const inner: SyncTransport = {
    exchange: async (request) => answerOfOlderCloud(request, await cloudNow.exchange(request)),
  };
  /** What the network and the cloud make of one exchange. */
  const wire = {
    requests: 0,
    answer: (_push: number, exchange: Exchange, request: SyncExchangeRequest) => exchange(request),
  };
  const transport = {
    async exchange(request) {
      wire.requests += 1;
      const records = request.records ?? [];
      if (records.length > 0) pushes.push(records.map((r) => r.id));
      return wire.answer(records.length > 0 ? pushes.length : 0, inner.exchange, request);
    },
  } as SyncTransport;
  const engine = createSyncEngine({
    localDatabaseAdapter: local.db,
    localObjectStorage: local.storage,
    remoteObjectStorage: cloud.storage,
    transport,
    clock: local.clock,
    syncState,
    uploaderTimers: uploaderClockFor(local),
    maxItems: PAGE,
  });

  /** A record of `author` in the store of `side`, with a file when `withFile` is set. */
  async function record(side: Side, author = side.nodeId, withFile = false): Promise<StarkeepId> {
    const id = generateId() as StarkeepId;
    const key = withFile ? `common-data/image/${id}` : "";
    if (withFile) await side.storage.put(key, new Uint8Array(8));
    const base = createDataRecord(
      {
        type: "image/jpeg",
        originAppId: APP_ID,
        contentHash: `sha256:${id}`,
        objectStorageKey: key,
        mimeType: "image/jpeg",
        sizeBytes: withFile ? 8 : 0,
      },
      side.clock,
    );
    await side.db.put({ ...base, id, updatedAt: { ...base.updatedAt, nodeId: author } });
    return id;
  }

  /**
   * The device misses an edit of its own newest row: another device edited the
   * row, the cloud holds the edit, and this device's position passed it.
   */
  async function missEdit(): Promise<StarkeepId> {
    await record(local);
    const id = await record(local);
    await engine.sync();
    const old = structuredClone(rowsOf(local).get(id))!;
    const edited = { ...old, updatedAt: { ...cloud.clock.now(), nodeId: "P" } };
    await cloud.db.put(edited);
    await engine.sync();
    rowsOf(local).set(id, old);
    pushes.length = 0;
    wire.requests = 0;
    return id;
  }

  /** The device can store no file, so each download fails. */
  function failDownloads(matches: (key: string) => boolean = () => true): void {
    (local.storage as FailingObjectStorageAdapter).installRule({
      matches,
      recov: "persistent",
      label: "a file that never downloads",
    });
  }

  return { local, cloud, engine, syncState, wire, pushes, record, missEdit, failDownloads };
}

/** The cloud answers for all its tables and keeps no row, as if none ever came. */
const keepsNoRow = (hasMore: boolean): SyncExchangeResponse => ({
  records: [],
  labels: [],
  appSyncableRows: [],
  responderWatermarks: {},
  responderByteWatermarks: {},
  hasMore,
});

afterEach(() => vi.useRealTimers());

describe("rows that the cloud's position never reaches", () => {
  it("do not keep a sync going beside a file that never downloads", async () => {
    const w = await world();
    const missed = await w.missEdit();
    await w.record(w.cloud, "P", true);
    w.failDownloads();

    let last: ExchangeResult | undefined;
    const first = await w.engine.sync({
      maxRounds: ROUND_LIMIT,
      onRound: (round) => (last = round),
    });

    // One round that pulls, the shipment, and one repeat of it.
    expect(first).toMatchObject({ rounds: 3, complete: false, stalled: true });
    expect(w.pushes).toEqual([[missed], [missed]]);
    expect(last).toMatchObject({ blocked: true, refusedAuthors: ["L"] });

    // The next sync tries again, and ends the same way.
    const second = await w.engine.sync({ maxRounds: ROUND_LIMIT });
    expect(second).toMatchObject({ rounds: 3, complete: false, stalled: true });
    expect(w.pushes).toHaveLength(4);

    // A single round belongs to no sync, and sends what it has.
    await w.engine.exchange();
    expect(w.pushes).toHaveLength(5);
  });

  it("do not keep a sync going when the cloud keeps no row of a long upload", async () => {
    const w = await world();
    for (let i = 0; i < 3 * PAGE; i += 1) await w.record(w.local);
    w.wire.answer = async () => keepsNoRow(false);

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    expect(result).toMatchObject({ complete: false, stalled: true });
    // The device's look through its own files takes one round more.
    expect(result.rounds).toBe(4);
    expect(w.pushes).toHaveLength(2);
    expect(w.pushes[1]).toEqual(w.pushes[0]);
  });

  it("do not keep a sync going when the cloud keeps no row and always has more", async () => {
    const w = await world();
    await w.record(w.local);
    w.wire.answer = async () => keepsNoRow(true);

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    expect(result).toMatchObject({ rounds: 3, complete: false, stalled: true });
  });

  it("do not keep a slow sync going when they fill more pages than one wait lasts", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const w = await world();
    for (let i = 0; i < 6 * PAGE; i += 1) await w.record(w.local, `W${i}`);
    w.wire.answer = async () => {
      vi.advanceTimersByTime(10_000);
      return keepsNoRow(false);
    };

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    // The first page's wait ends before the last page went out.
    expect(result).toMatchObject({ complete: false, stalled: true });
    expect(result.rounds).toBeLessThan(20);
  });
});

describe("beside rows that the cloud's position never reaches, a sync goes on with", () => {
  it("a download of many files", async () => {
    const w = await world();
    const missed = await w.missEdit();
    const files: StarkeepId[] = [];
    for (let i = 0; i < 6 * PAGE; i += 1) files.push(await w.record(w.cloud, "P", true));

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    for (const id of files) {
      expect(await w.local.storage.has(`common-data/image/${id}`)).toBe(true);
    }
    expect(w.pushes).toEqual([[missed], [missed]]);
    expect(result).toMatchObject({ complete: false, stalled: true });
  });

  it("a newer row of the same writer, in the next round", async () => {
    const w = await world();
    const missed = await w.missEdit();
    for (let i = 0; i < 10 * PAGE; i += 1) await w.record(w.cloud, "P");
    let added: StarkeepId | undefined;
    let pushedBefore = 0;

    // The device writes during request 6, while the repeated row waits.
    w.wire.answer = async (_push, exchange, request) => {
      if (w.wire.requests === 6) {
        pushedBefore = w.pushes.length;
        added = await w.record(w.local);
      }
      return exchange(request);
    };

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    expect(pushedBefore).toBe(2);
    expect(w.pushes.slice(2)).toEqual([[missed, added]]);
    // The cloud's position passed the repeated row with the new one.
    expect(result).toMatchObject({ complete: true, stalled: false });
  });

  it("a newer row of the same writer, after three syncs that each repeated the old one", async () => {
    const w = await world();
    await w.missEdit();
    for (const refusedAuthors of [undefined, undefined, ["L"]]) {
      for (let row = 0; row < 3 * PAGE; row += 1) await w.record(w.cloud, "P");
      const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });
      expect(result.complete).toBe(false);
      expect(result.refusedAuthors).toEqual(refusedAuthors);
    }
    const added = await w.record(w.local);

    expect(await w.engine.sync({ maxRounds: ROUND_LIMIT })).toMatchObject({ complete: true });
    expect(await w.cloud.db.get(added)).not.toBeNull();
  });

  it("a newer row of the same writer that lands while a round reads the tables", async () => {
    const w = await world();
    const missed = await w.missEdit();
    for (let i = 0; i < 10 * PAGE; i += 1) await w.record(w.cloud, "P");
    let added: StarkeepId | undefined;
    let marksRead = false;
    const readMarks = w.local.db.getNodeWatermarks.bind(w.local.db);
    w.local.db.getNodeWatermarks = async () => {
      const marks = await readMarks();
      marksRead = w.wire.requests === 5;
      return marks;
    };
    const scan = w.local.db.querySince.bind(w.local.db);
    w.local.db.querySince = async (...args) => {
      if (marksRead) added ??= await w.record(w.local);
      return scan(...args);
    };

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    // The round that read the row cannot send it yet. The next round does.
    expect(w.pushes).toEqual([[missed], [missed], [missed, added]]);
    expect(result).toMatchObject({ complete: true, stalled: false });
  });

  it("each newer row once, when the cloud keeps none of them", async () => {
    const w = await world();
    const ids = [await w.record(w.local)];
    for (let i = 0; i < 10 * PAGE; i += 1) await w.record(w.cloud, "P");
    w.wire.answer = async (_push, exchange, request) => {
      if (w.wire.requests === 6 || w.wire.requests === 9) ids.push(await w.record(w.local));
      return exchange({ ...request, records: [] });
    };

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    const [first, second, third] = ids;
    expect(w.pushes).toEqual([[first], [first], [first, second], [first, second, third]]);
    expect(result).toMatchObject({ complete: false, stalled: true });
  });

  it("the rows of a second writer, also when the repeated rows are older and fill a page", async () => {
    const w = await world();
    // Each row of L has a label, so L alone has more than a page to send.
    for (let i = 0; i < 2 * PAGE; i += 1) {
      const recordId = await w.record(w.local);
      const label = { recordId, appId: APP_ID, key: "faces", value: "mine" };
      await w.local.db.upsertLabels([
        { ...label, recordType: "image/jpeg", hlc: w.local.clock.now() },
      ]);
    }
    const second: StarkeepId[] = [];
    for (let i = 0; i < 5 * PAGE; i += 1) second.push(await w.record(w.local, "S"));
    // The cloud's position never names L, and the cloud keeps the rows of S.
    w.wire.answer = async (_push, exchange, request) => {
      const response = await exchange(request);
      const { L: _never, ...rest } = response.responderWatermarks;
      return { ...response, responderWatermarks: rest };
    };

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    for (const id of second) expect(await w.cloud.db.get(id)).not.toBeNull();
    expect(result).toMatchObject({ complete: false, stalled: true });
    expect(result.rounds).toBeLessThan(20);
  });

  it.each(["drops them without a word", "refuses their writers by name"])(
    "the rows of another writer, when the rows of several writers fill the page and the cloud %s",
    async (how) => {
      const w = await world();
      for (let i = 0; i < PAGE; i += 1) await w.record(w.local, `W${i}`);
      const kept = await w.record(w.local, "S");
      w.wire.answer = async (_push, exchange, request) => {
        const authors = new Set((request.records ?? []).map((r) => r.updatedAt.nodeId));
        const records = (request.records ?? []).filter((r) => r.updatedAt.nodeId === "S");
        const response = await exchange({ ...request, records });
        authors.delete("S");
        return how.startsWith("drops") ? response : { ...response, haltedAuthors: [...authors] };
      };

      const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

      expect(await w.cloud.db.get(kept)).not.toBeNull();
      expect(result).toMatchObject({ complete: false, stalled: true });
      expect(result.rounds).toBeLessThan(10);
    },
  );

  it("a repair that the cloud fails to store for a while, in the next sync", async () => {
    const w = await world();
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await w.record(w.local));
    await w.engine.sync();
    rowsOf(w.cloud).delete(ids[1]!);
    await w.engine.verify();
    let failing = true;
    w.wire.answer = async (push, exchange, request) => {
      if (push === 0 || !failing) return exchange(request);
      return { ...(await exchange({ ...request, records: [] })), haltedAuthors: ["L"] };
    };
    for (let i = 0; i < 4 * PAGE; i += 1) await w.record(w.cloud, "P");
    w.pushes.length = 0;

    const refused = await w.engine.sync({ maxRounds: ROUND_LIMIT });
    expect(refused).toMatchObject({
      applied: 4 * PAGE,
      complete: false,
      repairError: "the peer stopped at a row of the repair",
    });
    expect(w.pushes).toHaveLength(1);

    failing = false;
    const taken = await w.engine.sync({ maxRounds: ROUND_LIMIT });
    expect(taken).toMatchObject({ complete: true, stalled: false });
    expect(await w.cloud.db.get(ids[1]!)).not.toBeNull();
  });

  it("the same rows, once the cloud keeps them again during a long download", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"], now: 10_000_000 });
    const w = await world();
    const waiting: StarkeepId[] = [];
    for (let i = 0; i < 3 * PAGE; i += 1) waiting.push(await w.record(w.local));
    for (let i = 0; i < 12 * PAGE; i += 1) await w.record(w.cloud, "P");
    // For its first three pushes the cloud keeps nothing.
    w.wire.answer = (push, exchange, request) =>
      exchange(push === 0 || push > 3 ? request : { ...request, records: [] });

    const result = await w.engine.sync({
      maxRounds: ROUND_LIMIT,
      onRound: (_round, rounds) => {
        vi.advanceTimersByTime(10_000);
        // The computer's clock goes back an hour while the rows wait.
        if (rounds === 4) vi.setSystemTime(Date.now() - 3_600_000);
      },
    });

    expect(result).toMatchObject({ complete: true, stalled: false });
    for (const id of waiting) expect(await w.cloud.db.get(id)).not.toBeNull();
  });
});

describe("a transfer that works runs to its end", () => {
  it("an upload whose rows the cloud stores under its own name", async () => {
    const w = await world();
    for (let i = 0; i < 6 * PAGE; i += 1) await w.record(w.local);
    // As a merge does. The cloud's position for the device then never moves, and
    // the rows still go one page after the other.
    const batch = w.cloud.db.batch.bind(w.cloud.db);
    w.cloud.db.batch = (operations, options) =>
      batch(
        operations.map((o) =>
          o.type === "putSnapshot"
            ? { ...o, record: { ...o.record, updatedAt: w.cloud.clock.now() } }
            : o,
        ),
        options,
      );

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    expect(result).toMatchObject({ shipped: 6 * PAGE, complete: true, stalled: false });
    expect(await w.cloud.db.getNodeWatermarks()).not.toHaveProperty("L");
  });

  it("a first upload of many pages", async () => {
    const w = await world();
    for (let i = 0; i < 30 * PAGE; i += 1) await w.record(w.local);

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    expect(result).toMatchObject({ rounds: 31, shipped: 30 * PAGE, complete: true });
  });

  it("a repair towards the cloud, of rows that the cloud lost below its position", async () => {
    const w = await world();
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 12 * PAGE; i += 1) ids.push(await w.record(w.local));
    await w.engine.sync();
    for (const id of ids.slice(0, 9 * PAGE)) rowsOf(w.cloud).delete(id);
    await w.engine.verify();

    const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });

    expect(result).toMatchObject({ complete: true, stalled: false });
    for (const id of ids) expect(await w.cloud.db.get(id)).not.toBeNull();
  });

  it("an upload after four lost answers and four answers of 503", async () => {
    const w = await world();
    for (let i = 0; i < 3 * PAGE; i += 1) await w.record(w.local);
    w.wire.answer = async (push, exchange, request) => {
      if (push >= 1 && push <= 4) throw new Error("/sync/exchange failed: 503");
      const response = await exchange(request);
      // The rows arrived, and the device does not learn it.
      if (push >= 5 && push <= 8) throw new Error("the connection closed");
      return response;
    };

    let failed = 0;
    for (;;) {
      try {
        const result = await w.engine.sync({ maxRounds: ROUND_LIMIT });
        expect(result).toMatchObject({ complete: true, stalled: false });
        expect(result.refusedAuthors).toBeUndefined();
        break;
      } catch {
        failed += 1;
      }
    }
    expect(failed).toBeGreaterThanOrEqual(6);
    expect((await w.cloud.db.query({})).records).toHaveLength(3 * PAGE);
  });
});
