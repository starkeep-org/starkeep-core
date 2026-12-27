/**
 * The check names a loss only when nothing is on its way, and misses no loss.
 *
 * The two sides count at two moments, so a change between them looks like a
 * lost row on one side. These tests put a change at every wait of a check. The
 * opposite fault is worse: a check that explains a real loss away leaves the
 * row lost, so each test with a loss also expects the check to find it.
 */
import { describe, expect, it } from "vitest";
import {
  compareHLC,
  createDataRecord,
  generateId,
  serializeHLC,
  type DataRecord,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { DEFAULT_BUCKET_PREFIX_LENGTH } from "@starkeep/storage-adapter";
import { SyncRefusedError } from "../src/errors.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import type { CheckNowResult, SyncEngineOptions, SyncExchangeRequest } from "../src/types.js";
import type { FailingObjectStorageAdapter } from "./sync-test-harness/failure-injection.js";
import { FILE_RECORDS_TABLE } from "./sync-test-harness/mock-app-source.js";
import { answerOfOlderCloud } from "./sync-test-harness/older-cloud.js";
import {
  APP_ID,
  world,
  type Channel,
  type Fault,
  type Side,
  type World,
} from "./sync-test-harness/repair-world.js";

/** Wider than a span of the check, so each row has a span of its own. */
const SPACED = { stepMs: 4 * 86_400_000 };

const channels: Channel[] = ["drive", "app"];
const sides = ["the device", "the cloud"] as const;
type SideName = (typeof sides)[number];
const cases = channels.flatMap((channel) => sides.map((side) => ({ channel, side })));

/** Calls `wait` before the first and after each step of a store that takes time. */
function withWaits<T extends object>(store: T, wait: () => Promise<void>): T {
  return new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        return result instanceof Promise ? result.then((r) => wait().then(() => r)) : result;
      };
    },
  });
}

/**
 * A device and the cloud that agree on four rows of each side, one per span.
 * `onWait` runs at every wait of the engine and of the cloud, and `onExchange`
 * after every request that the cloud answered.
 */
async function agreed(channel: Channel, spacing: { stepMs: number } = SPACED) {
  const w = await world(channel, spacing);
  const hooks = {
    onWait: async (): Promise<void> => {},
    onExchange: async (_request: SyncExchangeRequest): Promise<void> => {},
    refuse: (_request: SyncExchangeRequest): boolean => false,
    /** Whether the cloud runs a version that keeps newer versions to itself. */
    olderCloud: false,
    /** What the network does to a request. */
    fault: (_request: SyncExchangeRequest): Fault => "none",
  };
  let now = 0;
  /** Lets time pass on the device, a minute by default. */
  const later = (ms = 60_000) => {
    now += ms;
  };
  const wait = () => hooks.onWait();
  const requests: SyncExchangeRequest[] = [];
  /** The rows of all requests and answers since the last reset. */
  const wire = { up: 0, down: 0 };
  const inner = createInProcessSyncTransport({
    databaseAdapter: withWaits(w.cloud.db, wait),
    clock: w.cloud.clock,
    objectStorage: w.cloud.storage,
    syncCommonRecords: channel === "drive",
    ...(channel === "app"
      ? {
          appSyncableSource: {
            namespaces: w.cloud.namespaces,
            applier: withWaits(w.cloud.applier, wait),
          },
        }
      : {}),
  });
  const options: Partial<SyncEngineOptions> = {
    monotonicNow: () => now,
    localDatabaseAdapter: withWaits(w.local.db, wait),
    syncState: withWaits(w.syncState, wait),
    transport: {
      async exchange(request) {
        requests.push(request);
        wire.up += rowsOf(request);
        await wait();
        if (hooks.refuse(request)) throw new SyncRefusedError("/sync/exchange failed: 403");
        const fault = hooks.fault(request);
        if (fault === "refused") throw new Error("/sync/exchange failed: 503");
        const answer = await inner.exchange(request).catch((err: Error) => {
          throw new SyncRefusedError(`/sync/exchange failed: 500 ${err.message}`);
        });
        const response = hooks.olderCloud ? answerOfOlderCloud(request, answer) : answer;
        if (fault === "answer-lost") throw new Error("/sync/exchange failed: 504");
        wire.down += rowsOf(response);
        await hooks.onExchange(request);
        await wait();
        return response;
      },
    },
    ...(channel === "app"
      ? {
          appSyncableSource: {
            namespaces: w.local.namespaces,
            applier: withWaits(w.local.applier, wait),
          },
        }
      : {}),
  };
  /** A new engine over the same stores, as after a restart. */
  const restart = (page = 100) => w.start(page, options);
  const engine = restart();
  const of = (name: SideName): Side => (name === "the device" ? w.local : w.cloud);
  const rows = { "the device": [] as string[], "the cloud": [] as string[] };
  for (let i = 0; i < 4; i += 1) {
    for (const side of sides) rows[side].push(await write(channel, of(side)));
  }
  await engine.sync();
  expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
  requests.length = 0;
  return { w, engine, restart, hooks, requests, wire, rows, of, later };
}

/** Writes a row on one side, or edits the row that `id` names. */
async function write(
  channel: Channel,
  side: Side,
  id: string = generateId(),
  author?: string,
): Promise<string> {
  const by = author ? { nodeId: author } : {};
  if (channel === "app") {
    const timestamp = { ...side.clock.now(), ...by };
    const row = { id, value: "v", updated_at: serializeHLC(timestamp), deleted_at: null };
    await side.applier.apply({
      appId: APP_ID,
      table: "test_rows",
      op: "insert",
      where: { id },
      row,
      timestamp,
    });
    return id;
  }
  const existing = await side.db.get(id as StarkeepId);
  const fresh = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: APP_ID,
      contentHash: `sha256:${id}`,
      objectStorageKey: "",
      mimeType: "image/jpeg",
      sizeBytes: 0,
    },
    side.clock,
  );
  await side.db.put({
    ...(existing ?? { ...fresh, id: id as StarkeepId }),
    updatedAt: { ...fresh.updatedAt, ...by },
  });
  return id;
}

const recordsOf = (side: Side) =>
  (side.db as unknown as { store: Map<string, DataRecord> }).store as Map<string, DataRecord>;

/** Takes a row away from one side, as a defect or a restore would. */
function lose(channel: Channel, side: Side, id: string): void {
  if (channel === "app") side.appRows.delete(`${APP_ID}::test_rows::${id}`);
  else recordsOf(side).delete(id);
}

/** Each row of a side with its version. */
function versions(channel: Channel, side: Side): string[] {
  return channel === "app"
    ? [...side.appRows.values()].map((row) => `${String(row["id"])}@${String(row["updated_at"])}`)
    : [...recordsOf(side).values()].map((r) => `${r.id}@${serializeHLC(r.updatedAt)}`);
}

/** The versions of rows that only one side holds. */
async function lost(w: World, channel: Channel) {
  const here = versions(channel, w.local);
  const there = versions(channel, w.cloud);
  return {
    inCloud: here.filter((v) => !there.includes(v)),
    here: there.filter((v) => !here.includes(v)),
  };
}

/** Makes a side fail to store one row, until the returned function runs. */
function cannotStore(channel: Channel, side: Side, id: string): () => void {
  if (channel === "app") {
    const apply = side.applier.apply;
    side.applier.apply = async function (entry, ...rest) {
      if (entry.row?.["id"] === id) throw new Error("the row does not store");
      return apply.call(side.applier, entry, ...rest);
    };
    return () => void (side.applier.apply = apply);
  }
  const put = side.db.putSnapshot;
  side.db.putSnapshot = async function (record, ...rest) {
    if (record.id === id) throw new Error("the row does not store");
    return put.call(side.db, record, ...rest);
  };
  const batch = side.db.batch;
  side.db.batch = async function (operations, ...rest) {
    if (operations.some((o) => o.type === "putSnapshot" && o.record.id === id)) {
      throw new Error("the row does not store");
    }
    return batch.call(side.db, operations, ...rest);
  };
  return () => {
    side.db.putSnapshot = put;
    side.db.batch = batch;
  };
}

/** A photo by another device that the cloud holds, and whose file this device cannot save. */
async function fileThatNeverDownloads(w: World): Promise<void> {
  const key = "common-data/image/stuck";
  const base = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: APP_ID,
      contentHash: "sha256:stuck",
      objectStorageKey: key,
      mimeType: "image/jpeg",
      sizeBytes: 8,
    },
    w.cloud.clock,
  );
  await w.cloud.storage.put(key, new Uint8Array(8));
  await w.cloud.db.put({ ...base, updatedAt: { ...base.updatedAt, nodeId: "P" } });
  (w.local.storage as FailingObjectStorageAdapter).installRule({
    matches: (name) => name === key,
    recov: "persistent",
    label: "a full disk",
  });
}

const carries = (request: SyncExchangeRequest, id: string) =>
  (request.records ?? []).some((record) => record.id === id) ||
  (request.appSyncableRows ?? []).some((row) => row.row?.["id"] === id);
const rowsOf = (message: Pick<SyncExchangeRequest, "records" | "appSyncableRows">) =>
  (message.records ?? []).length + (message.appSyncableRows ?? []).length;
const isPush = (request: SyncExchangeRequest) => rowsOf(request) > 0;
const named = (found: Pick<CheckNowResult, "missingAtPeer" | "missingLocally">) =>
  found.missingAtPeer + found.missingLocally;

const repairs = async (w: World) => ({
  ...(await w.syncState.getRepairFloors()),
  ...(await w.syncState.getInboundFloors()),
});

const idOf = (version: string) => version.slice(0, version.indexOf("@"));
const timeOf = (version: string) => version.slice(version.indexOf("@") + 1);

/**
 * What the counts of a check can tell: per writer and span, how many rows one
 * side holds more than the other.
 */
function countable(channel: Channel, w: World) {
  const spanOf = (version: string) => {
    const [wallTime, , author] = timeOf(version).split(":");
    return `${author} ${wallTime!.slice(0, DEFAULT_BUCKET_PREFIX_LENGTH)}`;
  };
  const here = versions(channel, w.local).map(spanOf);
  const there = versions(channel, w.cloud).map(spanOf);
  const more = (a: string[], b: string[]) => {
    const count = (from: string[], span: string) => from.filter((s) => s === span).length;
    return new Map(
      [...new Set(a)]
        .map((span) => [span, count(a, span) - count(b, span)] as const)
        .filter(([, extra]) => extra > 0),
    );
  };
  const sum = (extra: Map<string, number>) => [...extra.values()].reduce((a, b) => a + b, 0);
  const [inCloud, onDevice] = [more(here, there), more(there, here)];
  return {
    numbers: { missingAtPeer: sum(inCloud), missingLocally: sum(onDevice) },
    /** The rows of `lost` in a span whose loss the counts show, each with a newer or only version. */
    shown({ inCloud: up, here: down }: { inCloud: string[]; here: string[] }): string[] {
      const newest = (from: string[], other: string[]) =>
        from.filter((v) => !other.some((o) => idOf(o) === idOf(v) && timeOf(o) > timeOf(v)));
      return [
        ...newest(up, down).filter((v) => inCloud.has(spanOf(v))),
        ...newest(down, up).filter((v) => onDevice.has(spanOf(v))),
      ];
    },
  };
}

const countsAsked = (requests: readonly SyncExchangeRequest[]) =>
  requests.filter((r) => r.requestDigest).length;

describe("a change during a check is no loss", () => {
  for (const { channel, side } of cases) {
    for (const change of ["a new row", "an edit of an old row"] as const) {
      it(`${change} on ${side} at each wait, on the ${channel} channel`, async () => {
        let judged = 0;
        let at = 0;
        for (let waits = Infinity; at <= waits; at += 1) {
          const { w, engine, hooks, rows, of } = await agreed(channel);
          let wait = 0;
          hooks.onWait = async () => {
            wait += 1;
            if (wait !== at) return;
            // The oldest row of the other side, so the edit also changes the author.
            const old = rows[side === "the device" ? "the cloud" : "the device"][0];
            await write(channel, of(side), change === "a new row" ? undefined : old);
          };
          const found = await engine.verify();
          waits = wait;
          hooks.onWait = async () => {};
          expect(found, `at wait ${at}`).toMatchObject({
            supported: true,
            missingAtPeer: 0,
            missingLocally: 0,
          });
          expect(await repairs(w), `at wait ${at}`).toEqual({});
          if (found.settled) judged += 1;
          await engine.sync();
          expect(await engine.verify()).toMatchObject({
            settled: true,
            missingAtPeer: 0,
            missingLocally: 0,
          });
        }
        expect(at, "waits of one check").toBeGreaterThan(8);
        expect(judged, "checks that judged").toBeGreaterThan(0);
        expect(judged, "checks that judged").toBeLessThan(at);
      });
    }
  }

  it.each([
    { moment: "after the cloud counted", side: "the cloud" },
    { moment: "after the cloud counted", side: "the device" },
  ] as const)("an edit that reaches $side $moment", async ({ side }) => {
    const { w, engine, hooks, rows, of } = await agreed("drive");
    hooks.onExchange = async () => {
      hooks.onExchange = async () => {};
      await write("drive", of(side), rows["the cloud"][1]);
    };
    expect(await engine.verify()).toMatchObject({
      settled: false,
      missingAtPeer: 0,
      missingLocally: 0,
    });
    expect(await repairs(w)).toEqual({});
  });
});

describe("a real loss beside a change", () => {
  for (const { channel, side } of cases) {
    it(`is found on ${side}, with a change at each wait, on the ${channel} channel`, async () => {
      const lossOf = side === "the device" ? "missingLocally" : "missingAtPeer";
      for (const writer of sides) {
        let at = 0;
        for (let waits = Infinity; at <= waits; at += 1) {
          const { w, engine, hooks, rows, of } = await agreed(channel);
          lose(channel, of(side), rows["the cloud"][1]!);
          let wait = 0;
          hooks.onWait = async () => {
            wait += 1;
            if (wait === at) await write(channel, of(writer), rows["the device"][0]);
          };
          const found = await engine.checkNow();
          waits = Math.min(waits, wait);
          expect(found, `${writer} at wait ${at}`).toMatchObject({
            settled: true,
            missingAtPeer: 0,
            missingLocally: 0,
            [lossOf]: 1,
          });
          await engine.sync();
          expect(await lost(w, channel), `${writer} at wait ${at}`).toEqual({
            inCloud: [],
            here: [],
          });
        }
        expect(at).toBeGreaterThan(8);
      }
    });

    it(`is found on ${side} while a device edits once a second, on the ${channel} channel`, async () => {
      for (let phase = 0; phase < 6; phase += 1) {
        const { w, engine, hooks, rows, of } = await agreed(channel);
        lose(channel, of(side), rows["the cloud"][1]!);
        let exchange = phase;
        // One exchange takes about a sixth of a second here.
        hooks.onExchange = async () => {
          exchange += 1;
          if (exchange % 6 === 0) await write(channel, w.local, rows["the device"][0]);
        };
        const found = await engine.checkNow();
        expect(found, `phase ${phase}`).toMatchObject({ settled: true });
        expect(found.missingLocally + found.missingAtPeer, `phase ${phase}`).toBe(1);
      }
    });
  }

  /**
   * The device misses an edit of its newest row, and an earlier version of the
   * cloud says nothing, so the device offers the old version in every sync. Three syncs in vain stop a writer, and the first three tries of
   * the next check settle nothing, so the check itself stops this one.
   */
  async function stoppedByCheck(channel: Channel, base: Awaited<ReturnType<typeof agreed>>) {
    const { w, engine, hooks, rows, requests } = base;
    hooks.olderCloud = true;
    const newest = rows["the device"].at(-1)!;
    const store: Map<string, unknown> = channel === "app" ? w.local.appRows : recordsOf(w.local);
    const key = channel === "app" ? `${APP_ID}::test_rows::${newest}` : newest;
    const old = structuredClone(store.get(key));
    await write(channel, w.cloud, newest);
    await engine.sync();
    store.set(key, old);
    requests.length = 0;
    hooks.onExchange = async (request) => {
      if (request.requestDigest && countsAsked(requests) <= 3) await write(channel, w.cloud);
    };
  }

  it.each(channels)(
    "comes back after a check whose syncs sent an old version again and again (%s)",
    async (channel) => {
      const base = await agreed(channel);
      const { w, engine, rows, requests, later } = base;
      await stoppedByCheck(channel, base);
      lose(channel, w.cloud, rows["the device"][0]!);
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 2 });
      expect(countsAsked(requests)).toBe(4);
      later();
      expect((await engine.sync()).refusedAuthors).toBeUndefined();
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
      expect(await repairs(w)).toEqual({});
    },
  );

  it.each(channels)(
    "holds back no new row after a check that finds rows missing only here (%s)",
    async (channel) => {
      const base = await agreed(channel, { stepMs: 1 });
      const { w, engine, rows, requests, later } = base;
      await stoppedByCheck(channel, base);
      // The old version and this loss cancel out in the counts of the writer.
      lose(channel, w.local, rows["the device"][1]!);
      const found = await engine.checkNow();
      expect(found).toMatchObject({ settled: true, missingAtPeer: 0, missingLocally: 1 });
      expect(countsAsked(requests)).toBe(4);
      await write(channel, w.local);
      later();
      expect((await engine.sync()).refusedAuthors).toBeUndefined();
      expect((await lost(w, channel)).inCloud).toEqual([]);
    },
  );
});

describe("a check that finds no settled moment", () => {
  it.each(cases)(
    "ends after five tries while $side writes four times a second ($channel)",
    async ({ channel, side }) => {
      const { w, engine, hooks, requests, rows, of } = await agreed(channel);
      // One exchange takes about a quarter of a second here.
      hooks.onExchange = async () => {
        await write(channel, of(side), rows["the device"][0]);
      };
      lose(channel, of(side), rows["the cloud"][1]!);
      const found = await engine.checkNow();
      expect(found).toMatchObject({
        supported: true,
        settled: false,
        missingAtPeer: 0,
        missingLocally: 0,
        pendingUpload: 0,
        pendingDownload: 0,
      });
      expect(countsAsked(requests)).toBe(5);
      expect(await repairs(w)).toEqual({});

      hooks.onExchange = async () => {};
      const atRest = await engine.checkNow();
      expect(atRest.settled).toBe(true);
      expect(atRest.missingLocally + atRest.missingAtPeer).toBe(1);
    },
  );

  it("names what is still to send and to receive when a sync between two tries does not finish", async () => {
    const { w, engine, requests, of } = await agreed("drive");
    for (let i = 0; i < 6; i += 1) for (const side of sides) await write("drive", of(side));
    const small = w.start(2, {
      transport: {
        exchange: async (request) => {
          requests.push(request);
          return createInProcessSyncTransport({
            databaseAdapter: w.cloud.db,
            clock: w.cloud.clock,
            objectStorage: w.cloud.storage,
          }).exchange(request);
        },
      },
    });
    const found = await small.checkNow({ maxRounds: 2 });
    expect(found).toMatchObject({ settled: false, missingAtPeer: 0, missingLocally: 0 });
    expect(found.pendingUpload).toBeGreaterThan(0);
    expect(found.pendingUpload).toBeLessThan(6);
    expect(found.pendingDownload).toBeGreaterThan(0);
    expect(found.pendingDownload).toBeLessThan(6);
    expect(countsAsked(requests)).toBe(2);
    expect(await repairs(w)).toEqual({});
    await engine.sync();
    expect(await engine.checkNow()).toMatchObject({ settled: true, pendingUpload: 0 });
  });

  it("lets the cloud refuse a repair once, and not to its end", async () => {
    const { w, engine, hooks, rows } = await agreed("drive");
    lose("drive", w.cloud, rows["the device"][1]!);
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
    hooks.refuse = (request) =>
      (request.records ?? []).some((record) => record.id === rows["the device"][1]);
    const found = await engine.checkNow();
    expect(found.settled).toBe(false);
    expect(found.lastSync?.repairError).toMatch(/403/);
    expect(Object.values(await w.syncState.getRepairFloors())).toMatchObject([{ refusals: 1 }]);
  });

  it("reports no sync, and what is still to send, when the last sync failed", async () => {
    const { w, engine, hooks, requests } = await agreed("drive");
    await write("drive", w.local);
    hooks.onExchange = async (request) => {
      if (request.requestDigest) await write("drive", w.local);
    };
    // The first sync of the check finishes, and the second meets an outage.
    hooks.fault = (request) =>
      isPush(request) && countsAsked(requests) === 2 ? "refused" : "none";
    const found = await engine.checkNow();
    expect(countsAsked(requests)).toBe(3);
    expect(found.lastSync).toBeUndefined();
    expect(found).toMatchObject({ settled: false, missingAtPeer: 0 });
    expect(found.pendingUpload).toBeGreaterThan(0);
  });

  it("sends nothing and asks twice when the two sides rest", async () => {
    const { engine, requests } = await agreed("drive");
    const found = await engine.checkNow();
    expect(found).toMatchObject({ settled: true, missingAtPeer: 0, missingLocally: 0 });
    expect(found.lastSync).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests.map((r) => r.limit)).toEqual([0, 0]);
    expect(countsAsked(requests)).toBe(1);
  });
});

describe("rows that a sync could not bring across", () => {
  it.each(
    channels.flatMap((channel) =>
      (["refused", "answer-lost"] as const).map((fault) => ({ channel, fault })),
    ),
  )("stay owed after a push that failed ($fault, $channel)", async ({ channel, fault }) => {
    const { w, engine, hooks, later } = await agreed(channel);
    const ids: string[] = [];
    hooks.fault = (request) => (ids.some((id) => carries(request, id)) ? fault : "none");
    // Also after more failures than a row needs to stand still.
    for (let i = 0; i < 4; i += 1) {
      later();
      ids.push(await write(channel, w.local));
      await expect(engine.sync()).rejects.toThrow(/50[34]/);
      const found = await engine.verify();
      expect(found.settled).toBe(false);
      expect(named(found)).toBe(0);
    }
    const found = await engine.checkNow();
    // The first exchange of the next sync shows that the cloud has the rows.
    expect(found).toMatchObject(
      fault === "refused" ? { settled: false, pendingUpload: 4 } : { settled: true },
    );
    expect(named(found)).toBe(0);
    expect(await repairs(w)).toEqual({});
    hooks.fault = () => "none";
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 0 });
    expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
  });

  it.each(channels)("stay owed after a sync that stopped halfway (%s)", async (channel) => {
    const { w, restart } = await agreed(channel);
    const engine = restart(2);
    for (let i = 0; i < 6; i += 1) await write(channel, w.local);
    const signal = { aborted: false };
    const stopped = await engine.sync({
      signal,
      onRound: (round) => {
        if (round.shipped > 0) signal.aborted = true;
      },
    });
    expect(stopped).toMatchObject({ complete: false, shipped: 2 });
    expect(await engine.verify()).toMatchObject({
      settled: false,
      missingAtPeer: 0,
      pendingUpload: 4,
    });
    expect(await repairs(w)).toEqual({});
  });

  it.each(channels)(
    "do not hide an edit that the device missed, also after a restart (%s)",
    async (channel) => {
      const { w, engine, restart, rows, hooks } = await agreed(channel);
      hooks.olderCloud = true;
      // The newest row of its author: the cloud's position for that author falls
      // below the old version, which the device then seems to owe for good.
      const id = rows["the cloud"][3]!;
      const old = structuredClone(
        channel === "app"
          ? w.local.appRows.get(`${APP_ID}::test_rows::${id}`)
          : recordsOf(w.local).get(id),
      )!;
      await write(channel, w.local, id);
      await engine.sync();
      if (channel === "app") {
        w.local.appRows.set(`${APP_ID}::test_rows::${id}`, old as Record<string, unknown>);
      } else recordsOf(w.local).set(id, old as DataRecord);

      for (const start of ["running", "restarted"]) {
        const current = start === "running" ? engine : restart();
        expect((await current.verify()).settled, `${start}, before a sync`).toBe(false);
        expect((await current.sync()).complete).toBe(true);
        expect(await current.verify(), `${start}, after a sync`).toMatchObject({
          settled: true,
          missingAtPeer: 1,
          missingLocally: 1,
        });
        await w.syncState.setRepairFloors({});
        await w.syncState.setInboundFloors({});
      }
      const last = restart();
      expect((await last.checkNow()).missingLocally).toBe(1);
      await last.sync();
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    },
  );

  it.each(channels)("leave no missed edit for the check to find (%s)", async (channel) => {
    const { w, engine, rows } = await agreed(channel);
    const id = rows["the cloud"][3]!;
    const store: Map<string, unknown> = channel === "app" ? w.local.appRows : recordsOf(w.local);
    const key = channel === "app" ? `${APP_ID}::test_rows::${id}` : id;
    const old = structuredClone(store.get(key));
    await write(channel, w.local, id);
    await engine.sync();
    const edited = structuredClone(store.get(key));
    store.set(key, old);

    // The cloud answers the older version with the edit.
    expect((await engine.sync()).complete).toBe(true);
    expect(store.get(key)).toEqual(edited);
    expect(await engine.verify()).toMatchObject({
      settled: true,
      missingAtPeer: 0,
      missingLocally: 0,
    });
  });

  it("do not hide a missed edit while a file does not download", async () => {
    const { w, engine, rows, hooks } = await agreed("drive");
    hooks.olderCloud = true;
    const id = rows["the cloud"][3]!;
    const old = structuredClone(recordsOf(w.local).get(id))!;
    await write("drive", w.local, id);
    await engine.sync();
    recordsOf(w.local).set(id, old);
    await fileThatNeverDownloads(w);
    // The sync would otherwise send the old version again up to its limit.
    expect((await engine.sync({ maxRounds: 5 })).complete).toBe(false);
    expect(await engine.checkNow({ maxRounds: 5 })).toMatchObject({
      settled: true,
      missingAtPeer: 1,
      missingLocally: 1,
    });
    await engine.sync({ maxRounds: 5 });
    expect(await lost(w, "drive")).toEqual({ inCloud: [], here: [] });
  });
});

describe("rows that stand still", () => {
  type Obstacle = "refused with the whole push" | "refused alone" | "not stored here";
  const obstacles: { obstacle: Obstacle; channel: Channel }[] = [
    { obstacle: "refused with the whole push", channel: "drive" },
    { obstacle: "refused with the whole push", channel: "app" },
    { obstacle: "refused alone", channel: "drive" },
    { obstacle: "refused alone", channel: "app" },
    { obstacle: "not stored here", channel: "drive" },
    { obstacle: "not stored here", channel: "app" },
  ];

  it.each(obstacles)(
    "count as missing after three separate tries, and hide no loss ($obstacle, $channel)",
    async ({ obstacle, channel }) => {
      const { w, engine, hooks, rows, later } = await agreed(channel);
      const up = obstacle !== "not stored here";
      const [writer, missing, other, pending] = up
        ? ([w.local, "missingAtPeer", "missingLocally", "pendingUpload"] as const)
        : ([w.cloud, "missingLocally", "missingAtPeer", "pendingDownload"] as const);
      const id = await write(channel, writer);
      let clear = (): void => {
        hooks.refuse = () => false;
      };
      if (obstacle === "refused with the whole push") hooks.refuse = (r) => carries(r, id);
      else clear = cannotStore(channel, up ? w.cloud : w.local, id);
      const sync = () => engine.sync().catch(() => {});
      const moving = { settled: false, missingAtPeer: 0, missingLocally: 0 };

      // Any number of tries within one minute is one try.
      for (let i = 0; i < 4; i += 1) {
        await sync();
        expect(await engine.checkNow(), `at once, ${i}`).toMatchObject({ ...moving, [pending]: 1 });
      }
      later();
      await sync();
      expect(await engine.checkNow(), "second").toMatchObject({ ...moving, [pending]: 1 });
      later();
      const third = { settled: true, [missing]: 1, [other]: 0 };
      expect(await engine.checkNow(), "third").toMatchObject(third);
      expect(await engine.checkNow(), "pressed again").toMatchObject(third);
      // One try of its own cannot know whether the obstacle is over.
      await sync();
      expect(await engine.verify(), "verify()").toMatchObject({ ...moving, [pending]: 1 });

      lose(channel, w.local, rows["the cloud"][1]!);
      lose(channel, w.cloud, rows["the device"][1]!);
      expect(await engine.checkNow(), "with losses").toMatchObject({
        settled: true,
        [missing]: 2,
        [other]: 1,
      });
      await sync();
      expect((await lost(w, channel)).here).toHaveLength(up ? 0 : 1);

      // A new row behind it has no tries of its own, and stands still as well.
      later();
      const behind = await write(channel, writer);
      await sync();
      const all = await lost(w, channel);
      // A device stores the rows behind one that it cannot store. The cloud does not.
      expect(all[up ? "inCloud" : "here"].some((v) => v.startsWith(behind))).toBe(up);
      expect(await engine.checkNow(), "the new row stands still").toMatchObject({
        settled: true,
        missingAtPeer: all.inCloud.length,
        missingLocally: all.here.length,
      });

      // The first check after the end of the obstacle repeats no old answer.
      clear();
      const cleared = await engine.checkNow();
      expect(cleared).toMatchObject({ settled: true, missingAtPeer: 0, missingLocally: 0 });
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
      expect(await repairs(w)).toEqual({});
    },
  );

  it.each(channels)(
    "are not made by a cloud that fails for a few seconds (%s)",
    async (channel) => {
      const { w, engine, hooks } = await agreed(channel);
      for (let i = 0; i < 5; i += 1) await write(channel, w.local);
      let left = 4;
      hooks.refuse = (request) => isPush(request) && left-- > 0;
      for (let i = 0; i < 3; i += 1) await expect(engine.sync()).rejects.toThrow(/403/);
      expect(await engine.checkNow()).toMatchObject({
        settled: false,
        missingAtPeer: 0,
        pendingUpload: 5,
      });
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 0 });
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    },
  );

  it("are not made by a computer that wakes from sleep", async () => {
    const { w, engine, hooks, later } = await agreed("drive");
    await write("drive", w.local);
    hooks.refuse = isPush;
    await engine.sync().catch(() => {});
    later(8 * 3_600_000);
    for (let i = 0; i < 5; i += 1) await engine.sync().catch(() => {});
    expect(await engine.checkNow()).toMatchObject({ settled: false, missingAtPeer: 0 });
  });

  it("count again after an outage, because the obstacle can be over", async () => {
    const { w, engine, hooks, later } = await agreed("drive");
    await write("drive", w.local);
    hooks.refuse = isPush;
    for (let i = 0; i < 3; i += 1) {
      later();
      await engine.sync().catch(() => {});
    }
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
    hooks.refuse = () => false;
    hooks.fault = (request) => (isPush(request) ? "refused" : "none");
    expect(await engine.checkNow()).toMatchObject({ settled: false, missingAtPeer: 0 });
  });

  it.each(channels)(
    "start their count over once the other side took a row (%s)",
    async (channel) => {
      const { w, engine, hooks, later } = await agreed(channel);
      hooks.refuse = isPush;
      for (let round = 0; round < 3; round += 1) {
        await write(channel, w.local);
        for (let i = 0; i < 2; i += 1) {
          later();
          await engine.sync().catch(() => {});
        }
        expect(named(await engine.checkNow()), `round ${round}`).toBe(0);
        hooks.refuse = () => false;
        await engine.sync();
        hooks.refuse = isPush;
      }
    },
  );

  it.each(channels)(
    "are no part of a first upload over a slow connection (%s)",
    { timeout: 60_000 },
    async (channel) => {
      const { w, restart, hooks, later } = await agreed(channel);
      // One row in each push, and one push that arrives in three minutes. The
      // rows of the second writer wait behind the others for all that time.
      const engine = restart(1);
      for (let i = 0; i < 15; i += 1) await write(channel, w.local);
      for (let i = 0; i < 15; i += 1) await write(channel, w.local, generateId(), "P");
      let minute = 0;
      let arrived = false;
      hooks.refuse = (request) => isPush(request) && minute % 3 === 1;
      hooks.fault = (request) => {
        if (!isPush(request)) return "none";
        if (minute % 3 === 2 || arrived) return "refused";
        arrived = true;
        return minute % 2 === 0 ? "answer-lost" : "none";
      };
      let left = (await lost(w, channel)).inCloud.length;
      expect(left).toBe(30);
      for (; left > 0 && minute < 200; minute += 1) {
        arrived = false;
        await engine.sync().catch(() => {});
        const found = await engine.checkNow();
        expect(named(found), `minute ${minute}`).toBe(0);
        left = (await lost(w, channel)).inCloud.length;
        if (left > 0) expect(found.pendingUpload, `minute ${minute}`).toBeGreaterThan(0);
        later();
      }
      expect(left).toBe(0);
      expect(minute).toBeGreaterThan(60);
    },
  );

  it.each(channels)("are no part of a long first download (%s)", async (channel) => {
    const { w, restart, later } = await agreed(channel);
    const engine = restart(1);
    for (let i = 0; i < 15; i += 1) await write(channel, w.cloud);
    for (let i = 0; i < 15; i += 1) await write(channel, w.cloud, generateId(), "P");
    let minutes = 0;
    for (let left = 30; left > 0; left = (await lost(w, channel)).here.length) {
      minutes += 1;
      expect(minutes).toBeLessThanOrEqual(30);
      later();
      await engine.sync({ maxRounds: 1 });
      expect(named(await engine.checkNow({ maxRounds: 1 }))).toBe(0);
    }
    expect(minutes).toBeGreaterThan(10);
  });

  it.each(channels)("are no rows that a refused pull never offered (%s)", async (channel) => {
    const { w, engine, hooks, later } = await agreed(channel);
    // The cloud answers the check, whose requests ask for no row.
    hooks.refuse = (request) => !isPush(request) && request.limit !== 0;
    await write(channel, w.local);
    for (let i = 0; i < 4; i += 1) {
      later();
      await expect(engine.sync()).rejects.toThrow(/403/);
    }
    expect(await engine.checkNow()).toMatchObject({
      settled: false,
      missingAtPeer: 0,
      pendingUpload: 1,
    });
  });

  it.each(channels)("are no rows of a table that a round could not read (%s)", async (channel) => {
    const { w, engine, requests, later } = await agreed(channel);
    const id = await write(channel, w.local);
    // A page of one table does not read. The check reads single rows, and those do.
    const [store, scan] =
      channel === "drive"
        ? ([w.local.db, "queryLabelsSince"] as const)
        : ([w.local.applier, "scanSince"] as const);
    const scans = store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const read = scans[scan]!;
    scans[scan] = async (...args) => {
      const files = args[1] === FILE_RECORDS_TABLE;
      if (args.at(-1) !== 1 && !files) throw new Error("the page does not read");
      return read.apply(store, args);
    };
    for (let i = 0; i < 4; i += 1) {
      later();
      await engine.sync();
    }
    expect(await engine.checkNow()).toMatchObject({
      settled: false,
      missingAtPeer: 0,
      pendingUpload: 1,
    });
    expect(requests.some((request) => carries(request, id))).toBe(false);
    scans[scan] = read;
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 0 });
  });

  it.each(channels)(
    "leave the check its later tries while a member writes (%s)",
    async (channel) => {
      const { w, engine, hooks, requests, later } = await agreed(channel);
      const refused = await write(channel, w.local);
      if (channel === "drive") hooks.refuse = (request) => carries(request, refused);
      else cannotStore(channel, w.cloud, refused);
      for (let i = 0; i < 3; i += 1) {
        later();
        await engine.sync().catch(() => {});
      }
      requests.length = 0;
      let last = 0;
      hooks.onExchange = async (request) => {
        // One change after the counts of each of the first three tries.
        const asked = countsAsked(requests);
        if (!request.requestDigest || asked > 3 || asked === last) return;
        last = asked;
        await write(channel, w.cloud);
      };
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
      expect(countsAsked(requests)).toBe(4);
    },
  );

  it.each(channels)(
    "do not keep a check going after a sync that was cut short (%s)",
    async (channel) => {
      const { w, restart, requests, later } = await agreed(channel);
      const engine = restart(1);
      cannotStore(channel, w.local, await write(channel, w.cloud));
      for (let i = 0; i < 3; i += 1) {
        later();
        await engine.sync();
      }
      for (let i = 0; i < 12; i += 1) await write(channel, w.local);
      requests.length = 0;
      const found = await engine.checkNow({ maxRounds: 3 });
      expect(found).toMatchObject({ settled: false, missingAtPeer: 0, missingLocally: 0 });
      expect(found.pendingUpload).toBeGreaterThan(0);
      expect(countsAsked(requests)).toBe(2);
    },
  );

  it("count although a sync lets them wait for another writer's rows", async () => {
    const { w, restart, later } = await agreed("app");
    const engine = restart(1);
    cannotStore("app", w.cloud, await write("app", w.local));
    for (let i = 0; i < 3; i += 1) {
      for (let row = 0; row < 6; row += 1) await write("app", w.local, generateId(), "P");
      later();
      await engine.sync();
      expect((await lost(w, "app")).inCloud).toHaveLength(1);
    }
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
  });

  it("are not skipped by a repair when the first row of a writer is one of them", async () => {
    const w = await world("app");
    let now = 0;
    const engine = w.start(2, { monotonicNow: () => (now += 60_000) });
    const put = async (id: string, wallTime: number) => {
      const timestamp = { wallTime, counter: 0, nodeId: "P" };
      const row = { id, updated_at: serializeHLC(timestamp), deleted_at: null };
      await w.cloud.applier.apply({
        appId: APP_ID,
        table: "test_rows",
        op: "insert",
        where: { id },
        row,
        timestamp,
      });
    };
    await put("first", 1_000);
    await put("edited", 2_000);
    const clear = cannotStore("app", w.local, "first");
    await engine.sync();
    // The edit waits behind a page. Its old version here makes up for the first
    // row in the counts of their span, so the check sees only the later span.
    await put("between", SPACED.stepMs);
    await put("edited", 2 * SPACED.stepMs);
    for (let i = 0; i < 3; i += 1) await engine.sync();
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 1 });
    await engine.sync();

    clear();
    await engine.sync();
    expect(await lost(w, "app")).toEqual({ inCloud: [], here: [] });
  });

  it("are not skipped by a repair after another device replaced the cloud's only row of the writer", async () => {
    const w = await world("app");
    let now = 0;
    const start = () => w.start(100, { monotonicNow: () => (now += 60_000) });
    const put = async (side: Side, id: string, wallTime: number, nodeId = "L") => {
      const timestamp = { wallTime, counter: 0, nodeId };
      const row = { id, updated_at: serializeHLC(timestamp), deleted_at: null };
      await side.applier.apply({
        appId: APP_ID,
        table: "test_rows",
        op: "insert",
        where: { id },
        row,
        timestamp,
      });
    };
    const engine = start();
    await put(w.local, "edited", 1_000);
    await engine.sync();
    const clear = cannotStore("app", w.cloud, "refused");
    await put(w.local, "refused", 2_000);
    await put(w.local, "later", SPACED.stepMs);
    await put(w.local, "edited", 2 * SPACED.stepMs);
    for (let i = 0; i < 4; i += 1) await engine.sync().catch(() => undefined);
    // The old version in the cloud makes up for the refused row in the counts.
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 2 });

    await put(w.cloud, "edited", 3 * SPACED.stepMs, "P");
    const restarted = start();
    for (let i = 0; i < 2; i += 1) await restarted.sync().catch(() => undefined);
    clear();
    for (let i = 0; i < 3; i += 1) await restarted.sync();
    expect((await lost(w, "app")).inCloud).toEqual([]);
  });

  it("do not use up the refusals of a repair beside them", async () => {
    const { w, engine, hooks, rows, later } = await agreed("app");
    cannotStore("app", w.cloud, await write("app", w.local));
    for (let i = 0; i < 3; i += 1) {
      later();
      await engine.sync();
    }
    const old = rows["the cloud"][1]!;
    lose("app", w.cloud, old);
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 2 });
    hooks.refuse = (request) => carries(request, old);
    expect((await engine.checkNow()).settled).toBe(false);
    expect(await w.syncState.getRepairFloors()).toMatchObject({ C: { refusals: 1 } });
  });
});

describe("a repair beside a row that stands still", () => {
  const ROWS = 300;
  type Obstacle = "refused with the whole push" | "refused alone" | "not stored here";
  const all = channels.flatMap((channel) =>
    (["refused with the whole push", "refused alone", "not stored here"] as const).map(
      (obstacle) => ({ channel, obstacle }),
    ),
  );

  /** 300 rows of one writer within one span, and `stop` for one row of the writer. */
  async function oneSpan(channel: Channel, obstacle: Obstacle) {
    const base = await agreed(channel, { stepMs: 1 });
    const { w, hooks, wire, later } = base;
    const engine = base.restart(1000);
    const up = obstacle !== "not stored here";
    const [writer, reader] = up ? [w.local, w.cloud] : [w.cloud, w.local];
    const ids: string[] = [];
    for (let i = 0; i < ROWS; i += 1) ids.push(await write(channel, writer));
    const sync = () => engine.sync().catch(() => {});
    await sync();
    expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    const stop = (id: string): (() => void) => {
      if (obstacle !== "refused with the whole push") return cannotStore(channel, reader, id);
      hooks.refuse = (request) => carries(request, id);
      return () => {
        hooks.refuse = () => false;
      };
    };
    const minutes = async (count: number) => {
      for (let i = 0; i < count; i += 1) {
        later();
        await sync();
      }
    };
    /** The rows that each of the next five syncs carries in the row's direction. */
    const rowsPerSync = async () => {
      const counts: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        wire.up = wire.down = 0;
        await minutes(1);
        counts.push(up ? wire.up : wire.down);
      }
      return counts;
    };
    /**
     * The rows of the first sync after a check beside waiting rows: the span
     * once, and the waiting rows. The cloud does not know which rows this
     * device cannot store, so it sends those with the span and again after it.
     */
    const onePass = (waiting: number) => ROWS + 4 + (up ? waiting : 2 * waiting);
    const missing = (count: number) => ({
      settled: true,
      missingAtPeer: up ? count : 0,
      missingLocally: up ? 0 : count,
    });
    return {
      ...base,
      engine,
      ids,
      writer,
      reader,
      sync,
      stop,
      minutes,
      rowsPerSync,
      onePass,
      missing,
    };
  }

  it.each(all)("costs one pass of the span for each check ($obstacle, $channel)", async (kind) => {
    const { w, engine, writer, stop, minutes, rowsPerSync, onePass, missing } = await oneSpan(
      kind.channel,
      kind.obstacle,
    );
    const clear = stop(await write(kind.channel, writer));
    await minutes(3);
    expect(await rowsPerSync(), "before the check").toEqual([1, 1, 1, 1, 1]);
    for (let check = 0; check < 3; check += 1) {
      expect(await engine.checkNow(), `check ${check}`).toMatchObject(missing(1));
      expect(await rowsPerSync(), `after check ${check}`).toEqual([onePass(1), 1, 1, 1, 1]);
      expect(await repairs(w), `check ${check}`).toEqual({});
    }
    clear();
    expect(await engine.checkNow()).toMatchObject(missing(0));
  });

  it.each(all)("brings an older loss back and ends ($obstacle, $channel)", async (kind) => {
    const { channel, obstacle } = kind;
    const { w, engine, ids, writer, reader, sync, stop, minutes, rowsPerSync, missing } =
      await oneSpan(channel, obstacle);
    stop(await write(channel, writer));
    await minutes(3);
    lose(channel, reader, ids[100]!);
    expect(await engine.checkNow()).toMatchObject(missing(2));
    await sync();
    const left = await lost(w, channel);
    expect(left.inCloud.length + left.here.length).toBe(1);
    expect(await repairs(w)).toEqual({});
    expect(await rowsPerSync()).toEqual([1, 1, 1, 1, 1]);
    expect(await engine.checkNow()).toMatchObject(missing(1));
  });

  it.each(
    cases.flatMap((where) =>
      ["a new row and an edit", "only an edit"].map((waits) => ({ ...where, waits })),
    ),
  )(
    "brings a loss back that hides behind $waits by $side, on the $channel channel",
    async ({ channel, side, waits }) => {
      const { w, engine, hooks, rows, wire, later } = await agreed(channel, { stepMs: 1 });
      const up = side === "the device";
      const [writer, reader] = up ? [w.local, w.cloud] : [w.cloud, w.local];
      const edited = rows[side][3]!;
      const stuck = waits === "only an edit" ? edited : await write(channel, writer);
      if (up && channel === "drive") hooks.refuse = (request) => carries(request, stuck);
      else cannotStore(channel, reader, stuck);
      // The other side still counts the old version, so the numbers of the two
      // sides differ by one row less than what is lost.
      await write(channel, writer, edited);
      const sync = async () => {
        later();
        await engine.sync().catch(() => {});
      };
      for (let i = 0; i < 3; i += 1) await sync();
      const old = rows[side][1]!;
      lose(channel, reader, old);
      expect((await engine.checkNow()).settled).toBe(true);
      await sync();
      const left = await lost(w, channel);
      expect([...left.inCloud, ...left.here].filter((v) => v.startsWith(old))).toEqual([]);
      expect(await repairs(w)).toEqual({});
      wire.up = wire.down = 0;
      await sync();
      // Only the rows that wait go again.
      expect(up ? wire.up : wire.down).toBe(waits === "only an edit" ? 1 : 2);
    },
  );

  it.each(all)(
    "leaves a newer row of the same writer to its turn ($obstacle, $channel)",
    async ({ channel, obstacle }) => {
      const { w, engine, writer, reader, stop, minutes, rowsPerSync, onePass, missing } =
        await oneSpan(channel, obstacle);
      const clear = stop(await write(channel, writer));
      const behind = await write(channel, writer);
      await minutes(3);
      // A computer stores the rows behind one that it cannot store.
      const stored = obstacle === "not stored here";
      for (let check = 0; check < 3; check += 1) {
        lose(channel, reader, behind);
        expect(await engine.checkNow(), `check ${check}`).toMatchObject(missing(stored ? 1 : 2));
        expect(await rowsPerSync(), `check ${check}`).toEqual([onePass(2), 2, 2, 2, 2]);
        expect(await repairs(w), `check ${check}`).toEqual({});
      }
      clear();
      await minutes(1);
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    },
  );

  it.each(all)(
    "ends after three tries when the lost row itself does not cross ($obstacle, $channel)",
    async ({ channel, obstacle }) => {
      const { w, engine, ids, reader, stop, minutes, rowsPerSync, missing } = await oneSpan(
        channel,
        obstacle,
      );
      lose(channel, reader, ids[100]!);
      const clear = stop(ids[100]!);
      expect(await engine.checkNow()).toMatchObject(missing(1));
      await minutes(4);
      expect(await repairs(w)).toEqual({});
      expect(await rowsPerSync()).toEqual([0, 0, 0, 0, 0]);
      expect(await engine.checkNow()).toMatchObject(missing(1));
      clear();
      await minutes(1);
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    },
  );

  it.each(all.filter(({ obstacle }) => obstacle !== "not stored here"))(
    "ends when the cloud lost its newest row and refuses it ($obstacle, $channel)",
    async ({ channel, obstacle }) => {
      const { w, engine, ids, stop, minutes, rowsPerSync, missing } = await oneSpan(
        channel,
        obstacle,
      );
      const newest = ids.at(-1)!;
      lose(channel, w.cloud, newest);
      const clear = stop(newest);
      expect(await engine.checkNow()).toMatchObject(missing(1));
      // The row waits as an ordinary one as well, so the count starts three tries later.
      await minutes(6);
      expect(await repairs(w)).toEqual({});
      expect(await rowsPerSync()).toEqual([1, 1, 1, 1, 1]);
      expect(await engine.checkNow()).toMatchObject(missing(1));
      clear();
      await minutes(1);
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    },
  );

  it.each(all.filter(({ obstacle }) => obstacle !== "not stored here"))(
    "brings an older row back while the cloud refuses the writer's lost newest one ($obstacle, $channel)",
    async ({ channel, obstacle }) => {
      const { w, engine, ids, stop, minutes, rowsPerSync, missing } = await oneSpan(
        channel,
        obstacle,
      );
      const newest = ids.at(-1)!;
      lose(channel, w.cloud, ids[100]!);
      lose(channel, w.cloud, newest);
      stop(newest);
      expect(await engine.checkNow()).toMatchObject(missing(2));
      await minutes(6);
      expect((await lost(w, channel)).inCloud.map(idOf)).toEqual([newest]);
      expect(await repairs(w)).toEqual({});
      expect(await rowsPerSync()).toEqual([1, 1, 1, 1, 1]);
    },
  );

  it.each(cases)(
    "brings a row back while the cloud refuses the lost newest row by $side ($channel)",
    async ({ channel, side }) => {
      const { w, engine, hooks, rows, later } = await agreed(channel, { stepMs: 1 });
      const newest = rows[side].at(-1)!;
      const other = rows[side === "the device" ? "the cloud" : "the device"][1]!;
      lose(channel, w.cloud, newest);
      hooks.refuse = (request) => carries(request, newest);
      const minutes = async (count: number) => {
        for (let i = 0; i < count; i += 1) {
          later();
          await engine.sync().catch(() => {});
        }
      };
      // The first sync learns that the row is lost, and three more offer it.
      await minutes(4);
      lose(channel, w.cloud, other);
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 2 });
      await minutes(1);
      expect((await lost(w, channel)).inCloud.map(idOf)).toEqual([newest]);
      await minutes(5);
      expect(await repairs(w)).toEqual({});
    },
  );

  it.each(channels)(
    "brings back the newest row that the cloud took, while it refuses the next (%s)",
    async (channel) => {
      const { w, engine, ids, sync, stop, minutes, missing } = await oneSpan(
        channel,
        "refused with the whole push",
      );
      stop(await write(channel, w.local));
      lose(channel, w.cloud, ids.at(-1)!);
      // The cloud reports a lower position now, and refuses both rows together.
      await minutes(3);
      expect(await engine.checkNow()).toMatchObject(missing(2));
      await sync();
      expect((await lost(w, channel)).inCloud).toHaveLength(1);
      expect(await repairs(w)).toEqual({});
    },
  );

  it.each(channels)(
    "brings that row back after one refusal of it, while the cloud refuses the next (%s)",
    async (channel) => {
      const { w, engine, hooks, rows, later } = await agreed(channel, { stepMs: 1 });
      const next = await write(channel, w.local);
      const newest = rows["the device"].at(-1)!;
      const minute = async () => {
        later();
        await engine.sync().catch(() => {});
      };
      hooks.refuse = (request) => carries(request, next);
      for (let i = 0; i < 3; i += 1) await minute();
      lose(channel, w.cloud, newest);
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 2 });
      hooks.refuse = (request) => carries(request, next) || carries(request, newest);
      await minute();
      expect(await repairs(w)).toMatchObject({ L: { refusals: 1 } });
      hooks.refuse = (request) => carries(request, next);
      await minute();
      expect((await lost(w, channel)).inCloud.map(idOf)).toEqual([next]);
      expect(await repairs(w)).toEqual({});
    },
  );

  it.each(all)(
    "goes before that row, which follows in the same sync ($obstacle, $channel)",
    async ({ channel, obstacle }) => {
      const { w, engine, ids, writer, reader, sync, stop, minutes, missing } = await oneSpan(
        channel,
        obstacle,
      );
      const clear = stop(await write(channel, writer));
      await minutes(3);
      lose(channel, reader, ids[100]!);
      expect(await engine.checkNow()).toMatchObject(missing(2));
      clear();
      await sync();
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    },
  );

  it("stays through quick syncs after a restart, and then ends", async () => {
    const { w, engine, restart, rows, later } = await agreed("app", { stepMs: 1 });
    lose("app", w.cloud, rows["the device"][1]!);
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
    cannotStore("app", w.cloud, await write("app", w.local));
    const again = restart();
    for (let i = 0; i < 4; i += 1) expect((await again.sync()).repairError).toBeUndefined();
    // Nobody can tell yet whether the cloud stopped at the repair or behind it.
    expect(Object.keys(await repairs(w))).toEqual(["L"]);
    for (let i = 0; i < 3; i += 1) {
      later();
      await again.sync();
    }
    expect(await repairs(w)).toEqual({});
    expect((await lost(w, "app")).inCloud).toHaveLength(1);
  });

  it.each(channels)("goes on while each try brings some of its rows (%s)", async (channel) => {
    const { w, restart, ids, reader, stop, later } = await oneSpan(channel, "not stored here");
    const engine = restart(10);
    const gone = [50, 100, 150, 200, 250];
    for (const at of gone) lose(channel, reader, ids[at]!);
    expect(await engine.checkNow()).toMatchObject({ missingLocally: gone.length });
    for (const at of gone) {
      // Another row fails at each try.
      const clear = stop(ids[at]!);
      later();
      await engine.sync();
      clear();
    }
    await engine.sync();
    expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    expect(await repairs(w)).toEqual({});
  });

  it.each([
    { channel: "drive", obstacle: "not stored here" },
    { channel: "app", obstacle: "not stored here" },
    { channel: "app", obstacle: "refused alone" },
  ] as const)(
    "outlasts a few seconds in which the lost row does not cross ($obstacle, $channel)",
    async ({ channel, obstacle }) => {
      const { w, engine, ids, writer, reader, sync, stop, minutes, later, missing } = await oneSpan(
        channel,
        obstacle,
      );
      stop(await write(channel, writer));
      await minutes(3);
      lose(channel, reader, ids[100]!);
      expect(await engine.checkNow()).toMatchObject(missing(2));
      const clear = stop(ids[100]!);
      for (let i = 0; i < 4; i += 1) {
        later(2_000);
        await sync();
      }
      clear();
      await sync();
      const left = await lost(w, channel);
      expect(left.inCloud.length + left.here.length).toBe(1);
      expect(await repairs(w)).toEqual({});
    },
  );

  it("ends on Drive's channel when the cloud refuses the lost row and the new one", async () => {
    const { w, engine, ids, hooks, minutes, rowsPerSync, missing } = await oneSpan(
      "drive",
      "refused with the whole push",
    );
    const stuck = await write("drive", w.local);
    hooks.refuse = (request) => carries(request, stuck) || carries(request, ids[100]!);
    await minutes(3);
    lose("drive", w.cloud, ids[100]!);
    expect(await engine.checkNow()).toMatchObject(missing(2));
    await minutes(3);
    expect(await repairs(w)).toEqual({});
    expect(await rowsPerSync()).toEqual([1, 1, 1, 1, 1]);
  });

  it("holds back no other writer's stopped row when the cloud stops at the repair", async () => {
    const { w, engine, rows, later } = await agreed("app", { stepMs: 1 });
    // The cloud still holds the old row, and will not store it again.
    const old = rows["the cloud"][1]!;
    cannotStore("app", w.cloud, old);
    const clear = cannotStore("app", w.cloud, await write("app", w.local));
    for (let i = 0; i < 3; i += 1) {
      later();
      await engine.sync();
    }
    lose("app", w.cloud, old);
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 2 });
    await engine.sync();
    // Only the repair that the cloud stops at is left.
    expect(Object.keys(await repairs(w))).toEqual(["C"]);
    clear();
    await engine.sync();
    const left = (await lost(w, "app")).inCloud;
    expect(left).toHaveLength(1);
    expect(left[0]!.startsWith(old)).toBe(true);
  });

  it.each(
    channels.flatMap((channel) =>
      [["the device"], ["the cloud"], ["the device", "the cloud"]].map((writers) => ({
        channel,
        writers: writers as SideName[],
      })),
    ),
  )(
    "goes through over several pages, past more waiting rows than a page ($writers, $channel)",
    async ({ channel, writers }) => {
      const { w, restart, hooks, rows, later } = await agreed(channel, { stepMs: 1 });
      const engine = restart(3);
      const twenty = async (side: SideName) => {
        for (let i = 0; i < 20; i += 1) {
          rows[side].push(await write(channel, side === "the device" ? w.local : w.cloud));
        }
      };
      await twenty("the device");
      await engine.sync();
      const refused = await write(channel, w.local);
      for (let i = 0; i < 9; i += 1) await write(channel, w.local);
      hooks.refuse = (request) => carries(request, refused);
      // The other writer's rows are newer than the waiting ones.
      await twenty("the cloud");
      for (let i = 0; i < 10; i += 1) {
        later();
        await engine.sync().catch(() => {});
      }
      expect((await lost(w, channel)).here).toEqual([]);
      for (const side of writers) for (const at of [6, 18]) lose(channel, w.cloud, rows[side][at]!);
      expect(await engine.checkNow()).toMatchObject({
        settled: true,
        missingAtPeer: 10 + 2 * writers.length,
      });
      await engine.sync().catch(() => {});
      expect((await lost(w, channel)).inCloud).toHaveLength(10);
      expect(await repairs(w)).toEqual({});
    },
  );
});

describe("a repair that the cloud refuses", () => {
  it.each(channels)(
    "waits, and each check from the third on names the loss (%s)",
    async (channel) => {
      const { w, engine, hooks, rows, later } = await agreed(channel);
      const refused = rows["the cloud"][1]!;
      lose(channel, w.cloud, refused);
      lose(channel, w.cloud, rows["the device"][1]!);
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 2 });
      hooks.refuse = (request) => carries(request, refused);
      for (let check = 1; check <= 7; check += 1) {
        later();
        const found = await engine.checkNow();
        expect(found, `check ${check}`).toMatchObject(
          check < 3
            ? { settled: false, missingAtPeer: 0, pendingUpload: 1 }
            : { settled: true, missingAtPeer: 1, pendingUpload: 0 },
        );
        // The other writer's row is back after the first sync.
        expect((await lost(w, channel)).inCloud, `check ${check}`).toHaveLength(1);
      }
      hooks.refuse = () => false;
      await engine.sync();
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    },
  );

  it("stands still also when new rows go across at each sync", async () => {
    const { w, engine, hooks, rows, later } = await agreed("app");
    const old = rows["the cloud"][1]!;
    lose("app", w.cloud, old);
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
    // A 503 ends no repair, so this one waits for as long as its page is too slow.
    hooks.fault = (request) => (carries(request, old) ? "refused" : "none");
    for (let check = 1; check <= 5; check += 1) {
      later();
      const added = await write("app", w.local);
      await engine.sync();
      const found = await engine.checkNow();
      expect(found, `check ${check}`).toMatchObject(
        check < 3 ? { settled: false, pendingUpload: 1 } : { settled: true, missingAtPeer: 1 },
      );
      expect((await lost(w, "app")).inCloud.some((v) => v.startsWith(added))).toBe(false);
    }
  });
});

it("a cloud without counts gives no answer to the check", async () => {
  const { w, rows } = await agreed("drive");
  lose("drive", w.cloud, rows["the device"][1]!);
  const inner = createInProcessSyncTransport({
    databaseAdapter: w.cloud.db,
    clock: w.cloud.clock,
    objectStorage: w.cloud.storage,
  });
  let asked = 0;
  const engine = w.start(100, {
    transport: {
      exchange: async (request) => {
        asked += 1;
        const { digest: _digest, ...answer } = await inner.exchange(request);
        return answer;
      },
    },
  });
  expect(await engine.checkNow()).toMatchObject({
    supported: false,
    settled: false,
    missingAtPeer: 0,
  });
  expect(asked).toBe(1);
  expect(await repairs(w)).toEqual({});
});

/** A small seeded generator, so a failing run repeats. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("random losses and changes", () => {
  /** What stays wrong for a whole run, beside the losses and the changes. */
  const single = [
    "a file that never downloads",
    "a row that the device cannot store",
    "a row that the cloud refuses",
    "a cloud that fails for a few seconds",
  ] as const;
  type Trouble = (typeof single)[number];
  const runs: readonly (readonly Trouble[])[] = [
    [],
    ...single.map((one) => [one]),
    ...single.flatMap((one, i) => single.slice(i + 1).map((two) => [one, two])),
  ];
  const SEEDS = { from: 1, count: 100 };
  /** Each change in a span of its own, several in one span, and all in one. */
  const spacings = [SPACED, { stepMs: 12 * 3_600_000 }, { stepMs: 1 }];

  it.each(
    channels.flatMap((channel) =>
      runs
        // An app's own rows here carry no files.
        .filter((run) => channel === "drive" || !run.includes("a file that never downloads"))
        .map((run) => ({ channel, run, trouble: run.join(" and ") || "nothing else" })),
    ),
  )(
    "every loss at rest is found, and a change never counts as one ($channel, beside $trouble)",
    { timeout: 120_000 },
    async ({ channel, run }) => {
      const totals = { losses: 0, foundBesideChanges: 0, moving: 0 };
      for (let seed = SEEDS.from; seed < SEEDS.from + SEEDS.count; seed += 1) {
        const spacing = spacings[seed % spacings.length]!;
        const { w, engine, hooks, rows, of, later } = await agreed(channel, spacing);
        const next = random(seed);
        const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
        const ids = () => [...rows["the device"], ...rows["the cloud"]];
        // STA-542: a sync can repeat one row beside a file that does not
        // download, up to its limit on rounds.
        const options = { maxRounds: 12 };
        const sync = () => engine.sync(options).catch(() => {});

        // Rows that never cross. They are lost, and nothing repairs them.
        let notStored: string | undefined;
        let refused: string | undefined;
        let failing = 0;
        const stick = async () => {
          if (run.includes("a file that never downloads")) await fileThatNeverDownloads(w);
          if (run.includes("a row that the device cannot store")) {
            notStored = await write(channel, w.cloud);
            cannotStore(channel, w.local, notStored);
          }
          if (run.includes("a row that the cloud refuses")) {
            refused = await write(channel, w.local);
            cannotStore(channel, w.cloud, refused);
          }
        };
        hooks.refuse = (request) => isPush(request) && failing-- > 0;

        /** Takes a row away, or puts an older version of the row back. */
        const loseOne = async () => {
          const side = of(pick(sides));
          const id = pick(ids());
          if (channel === "drive" && next() < 0.4) {
            const older = structuredClone(recordsOf(side).get(id));
            await write(channel, of(pick(sides)), id);
            await sync();
            if (older) recordsOf(side).set(id, older);
          } else lose(channel, side, id);
        };
        const busy = 0.002 + next() * 0.05;
        const change = async () => {
          const side = pick(sides);
          if (next() < 0.3) rows[side].push(await write(channel, of(side)));
          else await write(channel, of(side), pick(ids()));
        };

        await stick();
        for (let i = 0; i < 2; i += 1) {
          await sync();
          later();
        }
        for (let step = 0; step < 3; step += 1) {
          if (next() < 0.5) await loseOne();
          if (run.includes("a cloud that fails for a few seconds")) {
            failing = Math.floor(next() * 6);
          }
          const before = await lost(w, channel);
          let changes = 0;
          hooks.onWait = async () => {
            if (next() >= busy) return;
            changes += 1;
            await change();
          };
          const found = await engine.checkNow(options);
          hooks.onWait = async () => {};
          if (!found.settled) {
            totals.moving += 1;
            expect(named(found), `seed ${seed}`).toBe(0);
          }
          if (before.inCloud.length + before.here.length === 0) {
            expect(named(found), `seed ${seed}, nothing lost`).toBe(0);
          } else if (changes > 0 && named(found) > 0) totals.foundBesideChanges += 1;
        }

        // At rest, and after separate tries, the numbers are exact.
        failing = 0;
        const rest = async () => {
          for (let i = 0; i < 4; i += 1) {
            later();
            await sync();
          }
        };
        await rest();
        await loseOne();
        await loseOne();
        await rest();
        const before = await lost(w, channel);
        totals.losses += before.inCloud.length + before.here.length;
        const found = await engine.checkNow(options);
        // After the check, because its own sync can bring a row across.
        const real = await lost(w, channel);
        const counts = countable(channel, w);
        expect(found, `seed ${seed}`).toMatchObject({ settled: true, ...counts.numbers });
        if (spacing === SPACED) {
          expect(counts.numbers).toEqual({
            missingAtPeer: real.inCloud.length,
            missingLocally: real.here.length,
          });
        }

        // The repair brings back every row that can cross, from every span in
        // which the counts show a loss.
        const shown = counts.shown(real);
        await rest();
        const left = await lost(w, channel);
        const at = (id?: string) => {
          const version = [...left.inCloud, ...left.here].find((v) => idOf(v) === id);
          return version && timeOf(version);
        };
        const [refusedAt, notStoredAt] = [at(refused), at(notStored)];
        const behind = left.inCloud.filter(
          (v) =>
            refusedAt &&
            // Where the cloud refuses a row, the later rows of its writer wait too.
            ((v.endsWith(":L") && timeOf(v) > refusedAt) ||
              // This device cannot tell that the cloud sent it a row behind one
              // that it cannot store. The row waits while the whole push fails.
              (channel === "drive" && notStoredAt && v.endsWith(":C") && timeOf(v) > notStoredAt)),
        );
        const waits = new Set([notStored, refused, ...behind.map(idOf)]);
        expect(
          [...left.inCloud, ...left.here].filter(
            (v) => !waits.has(idOf(v)) && (spacing === SPACED || shown.includes(v)),
          ),
          `seed ${seed}`,
        ).toEqual([]);
        expect(await repairs(w), `seed ${seed}, every repair ended`).toEqual({});

        let last = await engine.checkNow(options);
        if (!last.settled && run.length > 1) {
          // With one row stuck in each direction, one check can need another.
          await rest();
          last = await engine.checkNow(options);
        }
        expect(last, `seed ${seed}`).toMatchObject({
          settled: true,
          ...countable(channel, w).numbers,
        });
      }
      expect(totals.losses).toBeGreaterThan(100);
      expect(totals.foundBesideChanges).toBeGreaterThan(5);
      expect(totals.moving).toBeGreaterThan(1);
    },
  );
});

// The clocks of the two sides read one time, so an edit is always the newer version.
it("the tests' clocks agree", async () => {
  const w = await world("drive", SPACED);
  const first = w.local.clock.now();
  expect(compareHLC(w.cloud.clock.now(), first)).toBeGreaterThan(0);
});
