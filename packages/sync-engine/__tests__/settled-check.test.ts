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
import { SyncRefusedError } from "../src/errors.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import type { SyncEngineOptions, SyncExchangeRequest } from "../src/types.js";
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
async function agreed(channel: Channel) {
  const w = await world(channel, SPACED);
  const hooks = {
    onWait: async (): Promise<void> => {},
    onExchange: async (_request: SyncExchangeRequest): Promise<void> => {},
    refuse: (_request: SyncExchangeRequest): boolean => false,
    /** What the network does to a request. */
    fault: (_request: SyncExchangeRequest): Fault => "none",
  };
  const wait = () => hooks.onWait();
  const requests: SyncExchangeRequest[] = [];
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
    localDatabaseAdapter: withWaits(w.local.db, wait),
    syncState: withWaits(w.syncState, wait),
    transport: {
      async exchange(request) {
        requests.push(request);
        await wait();
        if (hooks.refuse(request)) throw new SyncRefusedError("/sync/exchange failed: 403");
        const fault = hooks.fault(request);
        if (fault === "refused") throw new Error("/sync/exchange failed: 503");
        const response = await inner.exchange(request);
        if (fault === "answer-lost") throw new Error("/sync/exchange failed: 504");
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
  return { w, engine, restart, hooks, requests, rows, of };
}

/** Writes a row on one side, or edits the row that `id` names. */
async function write(channel: Channel, side: Side, id: string = generateId()): Promise<string> {
  if (channel === "app") {
    const timestamp = side.clock.now();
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
    updatedAt: fresh.updatedAt,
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

const repairs = async (w: World) => ({
  ...(await w.syncState.getRepairFloors()),
  ...(await w.syncState.getInboundFloors()),
});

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
  const carries = (request: SyncExchangeRequest, id: string) =>
    (request.records ?? []).some((record) => record.id === id) ||
    (request.appSyncableRows ?? []).some((row) => row.row?.["id"] === id);
  const named = (found: { missingAtPeer: number; missingLocally: number }) =>
    found.missingAtPeer + found.missingLocally;

  it.each(
    channels.flatMap((channel) =>
      (["refused", "answer-lost"] as const).map((fault) => ({ channel, fault })),
    ),
  )("stay owed after a push that failed ($fault, $channel)", async ({ channel, fault }) => {
    const { w, engine, hooks } = await agreed(channel);
    const ids: string[] = [];
    hooks.fault = (request) => (ids.some((id) => carries(request, id)) ? fault : "none");
    // Also after more failures than a refusal needs to stand.
    for (let i = 0; i < 4; i += 1) {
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
      const { w, engine, restart, rows } = await agreed(channel);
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

  it.each([
    { how: "with the whole push", channel: "drive" },
    { how: "with the whole push", channel: "app" },
    { how: "alone", channel: "app" },
  ] as const)(
    "count as missing in the cloud when it refuses them $how in every sync ($channel)",
    async ({ how, channel }) => {
      const { w, engine, hooks, rows } = await agreed(channel);
      const id = await write(channel, w.local);
      const apply = w.cloud.applier.apply.bind(w.cloud.applier);
      if (how === "alone") {
        w.cloud.applier.apply = async (entry, ...rest) => {
          if (entry.row?.["id"] === id) throw new Error("the row does not store");
          return apply(entry, ...rest);
        };
      } else hooks.refuse = (request) => carries(request, id);

      // One refusal can be a fault of a moment.
      await engine.sync().catch(() => {});
      expect(await engine.verify()).toMatchObject({ settled: false, missingAtPeer: 0 });

      for (let press = 0; press < 3; press += 1) {
        expect(await engine.checkNow(), `press ${press}`).toMatchObject({
          settled: true,
          missingAtPeer: 1,
          missingLocally: 0,
        });
        await engine.sync().catch(() => {});
      }
      if (how === "with the whole push") {
        expect(await w.syncState.getRepairFloors(), "a repair that cannot go out").toEqual({});
      }
      // A loss here is still found and repaired beside the refused row.
      lose(channel, w.local, rows["the cloud"][1]!);
      expect(await engine.checkNow()).toMatchObject({
        settled: true,
        missingAtPeer: 1,
        missingLocally: 1,
      });
      await engine.sync().catch(() => {});
      expect((await lost(w, channel)).here).toEqual([]);

      // A new row behind it is on its way until the cloud refuses that push too.
      await write(channel, w.local);
      expect((await engine.verify()).settled).toBe(false);
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 2 });

      w.cloud.applier.apply = apply;
      hooks.refuse = () => false;
      await engine.sync();
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 0 });
      expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
      expect(await repairs(w)).toEqual({});
    },
  );

  /** Makes the cloud store every row but `id`, and halt the row's writer there. */
  const cannotStore = (w: World, id: string) => {
    const apply = w.cloud.applier.apply.bind(w.cloud.applier);
    w.cloud.applier.apply = async (entry, ...rest) => {
      if (entry.row?.["id"] === id) throw new Error("the row does not store");
      return apply(entry, ...rest);
    };
  };

  it("count one refusal for a sync of several rounds", async () => {
    const { w, restart } = await agreed("app");
    const engine = restart(2);
    cannotStore(w, await write("app", w.local));
    for (let i = 0; i < 8; i += 1) await write("app", w.cloud);
    expect((await engine.sync()).rounds).toBeGreaterThan(3);
    expect(await engine.verify()).toMatchObject({ settled: false, missingAtPeer: 0 });
  });

  it("count from zero again once the cloud took a push", async () => {
    const { w, engine, hooks } = await agreed("drive");
    await write("drive", w.local);
    hooks.refuse = (request) => (request.records ?? []).length > 0;
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
    hooks.refuse = () => false;
    await engine.sync();
    await write("drive", w.local);
    hooks.refuse = (request) => (request.records ?? []).length > 0;
    await expect(engine.sync()).rejects.toThrow(/403/);
    expect(await engine.verify()).toMatchObject({ settled: false, missingAtPeer: 0 });
  });

  it("do not use up the refusals of a repair beside them", async () => {
    const { w, engine, hooks, rows } = await agreed("app");
    const old = rows["the cloud"][1]!;
    lose("app", w.cloud, old);
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
    hooks.refuse = (request) => carries(request, old);
    cannotStore(w, await write("app", w.local));
    expect((await engine.checkNow()).settled).toBe(false);
    expect(await w.syncState.getRepairFloors()).toMatchObject({ C: { refusals: 1 } });
  });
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
  it.each(channels)(
    "every loss at rest is found, and a change never counts as one (%s)",
    { timeout: 120_000 },
    async (channel) => {
      const totals = { losses: 0, foundBesideChanges: 0, moving: 0 };
      for (let seed = 1; seed <= 300; seed += 1) {
        const { w, engine, hooks, rows, of } = await agreed(channel);
        const next = random(seed);
        const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
        const ids = () => [...rows["the device"], ...rows["the cloud"]];
        /** Takes a row away, or puts an older version of the row back. */
        const loseOne = async () => {
          const side = of(pick(sides));
          const id = pick(ids());
          if (channel === "drive" && next() < 0.4) {
            const older = structuredClone(recordsOf(side).get(id));
            await write(channel, of(pick(sides)), id);
            await engine.sync();
            if (older) recordsOf(side).set(id, older);
          } else lose(channel, side, id);
        };
        const busy = 0.002 + next() * 0.05;
        const change = async () => {
          const side = pick(sides);
          if (next() < 0.3) rows[side].push(await write(channel, of(side)));
          else await write(channel, of(side), pick(ids()));
        };

        for (let step = 0; step < 3; step += 1) {
          if (next() < 0.5) await loseOne();
          const before = await lost(w, channel);
          let changes = 0;
          hooks.onWait = async () => {
            if (next() >= busy) return;
            changes += 1;
            await change();
          };
          const found = await engine.checkNow();
          hooks.onWait = async () => {};
          const named = found.missingAtPeer + found.missingLocally;
          if (!found.settled) {
            totals.moving += 1;
            expect(named, `seed ${seed}`).toBe(0);
          }
          if (before.inCloud.length + before.here.length === 0) {
            expect(named, `seed ${seed}, nothing lost`).toBe(0);
          } else if (changes > 0 && named > 0) totals.foundBesideChanges += 1;
        }

        // At rest, the numbers are exact, and one sync repairs everything.
        await engine.sync();
        await loseOne();
        await loseOne();
        const real = await lost(w, channel);
        totals.losses += real.inCloud.length + real.here.length;
        const found = await engine.checkNow();
        if (found.lastSync === undefined) {
          expect(found, `seed ${seed}`).toMatchObject({
            settled: true,
            missingAtPeer: real.inCloud.length,
            missingLocally: real.here.length,
          });
        }
        await engine.sync();
        expect(await lost(w, channel), `seed ${seed}`).toEqual({ inCloud: [], here: [] });
        expect(await engine.checkNow(), `seed ${seed}`).toMatchObject({
          settled: true,
          missingAtPeer: 0,
          missingLocally: 0,
        });
      }
      expect(totals.losses).toBeGreaterThan(300);
      expect(totals.foundBesideChanges).toBeGreaterThan(20);
      expect(totals.moving).toBeGreaterThan(5);
    },
  );
});

// The clocks of the two sides read one time, so an edit is always the newer version.
it("the tests' clocks agree", async () => {
  const w = await world("drive", SPACED);
  const first = w.local.clock.now();
  expect(compareHLC(w.cloud.clock.now(), first)).toBeGreaterThan(0);
});
