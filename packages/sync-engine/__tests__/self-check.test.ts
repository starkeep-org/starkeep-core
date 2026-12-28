/**
 * The check that a computer runs by itself at the end of a sync.
 *
 * Three rules stand above the schedule: a check repairs nothing before it judged,
 * a sync never fails because its check failed, and a record that does not read
 * stops nothing. `check-schedule.test.ts` covers the waits and the record alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecordLabel, StarkeepId } from "@starkeep/protocol-primitives";
import { SyncRefusedError, SyncVersionMismatchError } from "../src/errors.js";
import type { CheckRecord } from "../src/check-schedule.js";
import type {
  SyncEngine,
  SyncEngineOptions,
  SyncExchangeRequest,
  SyncStateStore,
} from "../src/types.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import {
  APP_ID,
  cannotStore,
  fileThatNeverDownloads,
  lose,
  loseRecord,
  lost,
  world,
  write,
  type Channel,
  type Side,
} from "./sync-test-harness/repair-world.js";
import { uploaderClockFor } from "./sync-test-harness/uploader-clock.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Wider than a span of the check, which holds 3.1 days. */
const SPAN = 4 * DAY;
const channels: Channel[] = ["drive", "app"];

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** One computer whose clocks a test drives, and the cloud. */
async function computer(
  channel: Channel,
  syncState = createMemorySyncStateStore(),
  time = { wall: Date.UTC(2026, 0, 1), mono: 0 },
  device: { nodeId?: string; cloud?: Side } = {},
) {
  const w = await world(channel, { now: () => time.wall, syncState, ...device });
  const seen = {
    /** The wall time of each request for the cloud's counts. */
    checks: [] as number[],
    /** The row of each push that the cloud answered. */
    sent: [] as string[],
    onRequest: async (_request: SyncExchangeRequest): Promise<void> => {},
  };
  const options = (store: SyncStateStore): Partial<SyncEngineOptions> => ({
    syncState: store,
    monotonicNow: () => time.mono,
    selfCheck: { now: () => time.wall, random: () => 0 },
    transport: {
      async exchange(request) {
        if (request.requestDigest) seen.checks.push(time.wall);
        await seen.onRequest(request);
        const response = await w.transport.exchange(request);
        for (const { id } of request.records ?? []) seen.sent.push(id);
        for (const { row } of request.appSyncableRows ?? []) seen.sent.push(String(row?.["id"]));
        return response;
      },
    },
  });
  /** A new process over the same stores. */
  const start = (more: Partial<SyncEngineOptions> = {}, page = 100): SyncEngine =>
    w.start(page, { ...options(more.syncState ?? syncState), ...more });
  const pass = (ms: number) => {
    time.wall += ms;
    time.mono += ms;
  };
  const record = async () => JSON.parse((await syncState.getCheckRecord!())!) as CheckRecord;
  const repairs = async () => [
    ...Object.keys(await syncState.getRepairFloors()),
    ...Object.keys(await syncState.getInboundFloors()),
  ];
  /** Rows of this computer and of the cloud, each in a span of its own, synced and checked. */
  async function agreed(engine: SyncEngine, count = 3) {
    const rows = { here: [] as string[], cloud: [] as string[] };
    for (let i = 0; i < count; i += 1) {
      pass(SPAN);
      rows.here.push(await write(channel, w.local));
      rows.cloud.push(await write(channel, w.cloud));
    }
    await engine.sync();
    expect(await lost(w, channel)).toEqual({ inCloud: [], here: [] });
    expect((await record()).last).toMatchObject({ missingLocally: 0, missingAtPeer: 0 });
    seen.checks.length = 0;
    seen.sent.length = 0;
    return rows;
  }
  return { w, time, seen, start, pass, record, repairs, agreed, syncState };
}

type Computer = Awaited<ReturnType<typeof computer>>;

/** Syncs for `ms`, once every `step`. A sync that the cloud refuses goes on. */
async function live(c: Computer, engine: SyncEngine, ms: number, step = HOUR): Promise<void> {
  for (let past = 0; past < ms; past += step) {
    c.pass(step);
    await engine.sync().catch((err: unknown) => {
      if (!(err instanceof SyncRefusedError)) throw err;
    });
  }
}

const nothingLost = { inCloud: [], here: [] };

describe("a loss that nobody asked about", () => {
  it.each(channels)(
    "[SYNC-798] comes back on both sides after the weekly check (%s)",
    async (channel) => {
      const c = await computer(channel);
      const engine = c.start();
      const rows = await c.agreed(engine);
      lose(channel, c.w.cloud, rows.here[1]!);
      lose(channel, c.w.local, rows.cloud[1]!);

      await live(c, engine, 7 * DAY - HOUR);
      expect(c.seen.checks).toEqual([]);
      expect((await lost(c.w, channel)).here).toHaveLength(1);

      await live(c, engine, 2 * HOUR);
      expect(await lost(c.w, channel)).toEqual(nothingLost);
      expect(c.seen.checks).toHaveLength(1);
      expect((await c.record()).differences).toEqual([
        { at: c.seen.checks[0], missingLocally: 1, missingAtPeer: 1 },
      ]);

      // One day later, a second check sees the result, and the next one takes a week.
      await live(c, engine, DAY);
      expect(c.seen.checks).toHaveLength(2);
      expect((await c.record()).differences[0]!.repaired).toBe(true);
      await live(c, engine, 6 * DAY);
      expect(c.seen.checks).toHaveLength(2);
    },
  );

  it.each(channels)(
    "waits for 'Check now' on an engine without the option (%s)",
    async (channel) => {
      const c = await computer(channel);
      await c.agreed(c.start());
      const before = await c.syncState.getCheckRecord!();
      const engine = c.start({ selfCheck: undefined });
      await live(c, engine, 60 * DAY, DAY);
      await engine.checkNow();
      expect(await c.syncState.getCheckRecord!()).toBe(before);
      expect(c.seen.checks).toHaveLength(1);
    },
  );

  it("starts no check on a store that keeps no record", async () => {
    const { getCheckRecord: _r, replaceCheckRecord: _w, ...store } = createMemorySyncStateStore();
    const c = await computer("app");
    const engine = c.start({ syncState: store });
    await live(c, engine, 60 * DAY, DAY);
    expect(c.seen.checks).toEqual([]);
  });

  it("[SYNC-659] comes back when it is a label, an app's row or the entry of an app's file", async () => {
    for (const holder of ["the laptop", "the cloud"] as const) {
      const drive = await computer("drive");
      const laptop = drive.start();
      const labelled = await write("drive", drive.w.local);
      await drive.w.local.db.upsertLabels([
        {
          recordId: labelled as StarkeepId,
          key: "photos/caption",
          value: "Beach",
          appId: APP_ID,
          recordType: "image/jpeg",
          hlc: drive.w.local.clock.now(),
        },
      ]);
      drive.pass(SPAN);
      await write("drive", drive.w.local);
      await laptop.sync();
      const labelsOf = (side: Side) =>
        (side.db as unknown as { labels: Map<string, RecordLabel> }).labels;
      labelsOf(holder === "the laptop" ? drive.w.cloud : drive.w.local).clear();
      await live(drive, laptop, 8 * DAY);
      for (const side of [drive.w.local, drive.w.cloud]) {
        expect([...labelsOf(side).values()].map(({ value }) => value)).toEqual(["Beach"]);
      }

      const app = await computer("app");
      const engine = app.start();
      const rows = [await app.w.appRow(), (await app.w.appFile()).row];
      app.pass(SPAN);
      await app.w.appRow();
      await engine.sync();
      const loser = holder === "the laptop" ? app.w.cloud : app.w.local;
      for (const key of rows) expect(loser.appRows.delete(key)).toBe(true);
      await live(app, engine, 8 * DAY);
      for (const key of rows) expect(loser.appRows.has(key)).toBe(true);
    }
  });

  it("[SYNC-669] reaches the cloud within a day after three months without a connection", async () => {
    const c = await computer("drive");
    const engine = c.start();
    const rows = await c.agreed(engine);
    lose("drive", c.w.cloud, rows.here[1]!);
    c.pass(90 * DAY);
    await live(c, engine, DAY);
    expect(await lost(c.w, "drive")).toEqual(nothingLost);
  });

  it("[SYNC-658] reaches the member's other computer with a check of its own", async () => {
    const laptop = await computer("app");
    const desktop = await computer("app", undefined, laptop.time, {
      nodeId: "D",
      cloud: laptop.w.cloud,
    });
    const engines = [laptop.start(), desktop.start()] as const;
    const { here } = await laptop.agreed(engines[0]);
    lose("app", laptop.w.cloud, here[1]!);
    await engines[1].sync();
    const holds = (side: Side) =>
      [...side.appRows.values()].some((row) => String(row["id"]) === here[1]);
    const daysUntil = async (side: Side) => {
      for (let day = 0; day < 20; day += 1) {
        if (holds(side)) return day;
        laptop.pass(DAY);
        for (const engine of engines) await engine.sync();
      }
      return Infinity;
    };
    expect(await daysUntil(laptop.w.cloud)).toBeLessThanOrEqual(9);
    // The desktop holds a newer row of the laptop, so no ordinary sync asks for it.
    expect(holds(desktop.w.local)).toBe(false);
    expect(await daysUntil(desktop.w.local)).toBeLessThanOrEqual(9);
  });

  it("starts the first check of a new version within 20 hours", async () => {
    const c = await computer("app");
    const engine = c.start({ selfCheck: { now: () => c.time.wall, random: () => 0.999 } });
    await live(c, engine, 19 * HOUR);
    expect(c.seen.checks).toEqual([]);
    await live(c, engine, 2 * HOUR);
    expect(c.seen.checks).toHaveLength(1);
  });
});

describe("which syncs a due check follows", () => {
  /** A computer whose next sync is followed by a check, if it ends by itself. */
  async function due(channel: Channel = "app") {
    const c = await computer(channel);
    const engine = c.start();
    const rows = await c.agreed(engine);
    c.pass(8 * DAY);
    return { ...c, engine, rows };
  }

  it("a finished one", async () => {
    const c = await due();
    expect((await c.engine.sync()).complete).toBe(true);
    expect(c.seen.checks).toHaveLength(1);
  });

  it("one that stands still", async () => {
    const c = await due("drive");
    await fileThatNeverDownloads(c.w);
    expect(await c.engine.sync()).toMatchObject({ complete: false, stalled: true });
    expect(c.seen.checks).toHaveLength(1);
  });

  it("one that the cloud refused, which then fails with the same error", async () => {
    const c = await due();
    await write("app", c.w.local);
    const refusal = new SyncRefusedError("/sync/exchange failed: 403");
    c.seen.onRequest = async (request) => {
      if (request.appSyncableRows) throw refusal;
    };
    await expect(c.engine.sync()).rejects.toBe(refusal);
    expect(c.seen.checks).toHaveLength(1);
  });

  it.each([
    { name: "a busy cloud", error: new Error("/sync/exchange failed: 503") },
    { name: "no network", error: new TypeError("fetch failed") },
    { name: "a missing sign-in", error: new Error("[sync] this machine signed out") },
    { name: "a closed version gate", error: new SyncVersionMismatchError(1, 2) },
  ])("none that ended with $name", async ({ error }) => {
    const c = await due();
    c.seen.onRequest = async () => {
      throw error;
    };
    await expect(c.engine.sync()).rejects.toBe(error);
    expect(c.seen.checks).toEqual([]);
    // The check stays due.
    c.seen.onRequest = async () => {};
    await c.engine.sync();
    expect(c.seen.checks).toHaveLength(1);
  });

  it("none that a stop signal ended, before or during its last round", async () => {
    const c = await due();
    await c.engine.sync({ signal: { aborted: true } });
    const signal = { aborted: false };
    c.seen.onRequest = async () => {
      signal.aborted = true;
    };
    await c.engine.sync({ signal });
    expect(c.seen.checks).toEqual([]);
  });

  it("one that a stop signal ends asks the cloud nothing more and repairs nothing", async () => {
    const c = await due();
    lose("app", c.w.cloud, c.rows.here[0]!);
    const signal = { aborted: false };
    let afterStop = 0;
    c.seen.onRequest = async ({ requestDigest }) => {
      if (signal.aborted) afterStop += 1;
      if (requestDigest) signal.aborted = true;
    };
    expect((await c.engine.sync({ signal })).complete).toBe(true);
    expect(c.seen.checks).toHaveLength(1);
    expect(afterStop).toBe(0);
    expect(await c.repairs()).toEqual([]);
    // The next check takes over an hour later.
    c.seen.onRequest = async () => {};
    await live(c, c.engine, 2 * HOUR);
    expect(await lost(c.w, "app")).toEqual(nothingLost);
  });

  it("none that the round limit ended", async () => {
    const c = await due();
    for (let i = 0; i < 5; i += 1) await write("app", c.w.local);
    const engine = c.start({}, 2);
    expect(await engine.sync({ maxRounds: 2 })).toMatchObject({ complete: false, stalled: false });
    expect(c.seen.checks).toEqual([]);
    await engine.sync();
    expect(c.seen.checks).toHaveLength(1);
  });

  it("none of the syncs that 'Check now' runs", async () => {
    const c = await due();
    await write("app", c.w.local);
    const { lastSync, settled } = await c.engine.checkNow();
    expect(lastSync?.complete).toBe(true);
    expect(settled).toBe(true);
    // The two looks of "Check now" itself, before and after its sync.
    expect(c.seen.checks).toHaveLength(2);
  });
});

describe("a check never repairs before it judged", () => {
  it.each(channels)("a change on its way holds the repair of a loss back (%s)", async (channel) => {
    const c = await computer(channel);
    const engine = c.start();
    const rows = await c.agreed(engine);
    lose(channel, c.w.cloud, rows.here[0]!);
    lose(channel, c.w.local, rows.cloud[0]!);
    c.pass(8 * DAY);
    // Somebody writes on each side during each check.
    c.seen.onRequest = async (request) => {
      if (!request.requestDigest) return;
      await write(channel, c.w.local);
      await write(channel, c.w.cloud);
    };
    const start = c.time.wall;
    for (let i = 0; i < 8; i += 1) {
      await engine.sync();
      expect(await c.repairs()).toEqual([]);
      c.pass(MINUTE);
    }
    // Five checks, and then a pause of an hour.
    expect(c.seen.checks).toEqual([0, 1, 2, 3, 4].map((m) => start + m * MINUTE));
    expect((await c.record()).differences).toEqual([]);

    c.seen.onRequest = async () => {};
    c.pass(HOUR);
    await engine.sync();
    await engine.sync();
    expect(await lost(c.w, channel)).toEqual(nothingLost);
  });
});

describe("a sync never fails because its check failed", () => {
  it("a cloud that fails the check gets the next one an hour later, then two, up to a day", async () => {
    const c = await computer("app");
    const engine = c.start();
    await c.agreed(engine);
    c.pass(8 * DAY);
    c.seen.onRequest = async (request) => {
      if (request.requestDigest) throw new Error("/sync/exchange failed: 503");
    };
    for (let i = 0; i < 80 * 2; i += 1) {
      expect((await engine.sync()).complete).toBe(true);
      c.pass(HOUR / 2);
    }
    const waits = c.seen.checks.slice(1).map((at, i) => (at - c.seen.checks[i]!) / HOUR);
    expect(waits).toEqual([1, 2, 4, 8, 16, 24, 24]);
  });

  it("[SYNC-799] a new photo goes out while the cloud is too busy for the check", async () => {
    const c = await computer("drive");
    const engine = c.start();
    await c.agreed(engine);
    c.pass(8 * DAY);
    c.seen.onRequest = async (request) => {
      if (request.requestDigest) throw new Error("/sync/exchange failed: 503");
    };
    await engine.sync();
    expect(c.seen.checks).toHaveLength(1);
    const photo = await write("drive", c.w.local);
    expect((await engine.sync()).complete).toBe(true);
    expect(await c.w.cloud.db.get(photo as StarkeepId)).not.toBeNull();
  });

  it("a cloud without counts gets the next check an hour later", async () => {
    const c = await computer("app");
    await c.agreed(c.start());
    c.pass(8 * DAY);
    let asked = 0;
    const engine = c.start({
      transport: {
        async exchange({ requestDigest, ...request }) {
          if (requestDigest) asked += 1;
          return c.w.transport.exchange(request);
        },
      },
    });
    expect((await engine.sync()).complete).toBe(true);
    await live(c, engine, HOUR - MINUTE, MINUTE);
    expect(asked).toBe(1);
    await live(c, engine, MINUTE, MINUTE);
    expect(asked).toBe(2);
  });

  it.each(["getCheckRecord", "replaceCheckRecord"] as const)(
    "a store whose %s fails starts no check and no repair",
    async (method) => {
      const c = await computer("app");
      const rows = await c.agreed(c.start());
      lose("app", c.w.cloud, rows.here[0]!);
      const broken = {
        ...c.syncState,
        [method]: async () => {
          throw new Error("disk I/O error");
        },
      };
      const engine = c.start({ syncState: broken });
      c.pass(8 * DAY);
      expect((await engine.sync()).complete).toBe(true);
      expect((await engine.sync()).complete).toBe(true);
      expect(c.seen.checks).toEqual([]);
      expect(await c.repairs()).toEqual([]);
    },
  );

  it("a repair leaves its note although the computer cannot count its files", async () => {
    const c = await computer("app");
    const engine = c.start();
    const rows = await c.agreed(engine);
    const scan = c.w.local.applier.scanSince;
    c.w.local.applier.scanSince = async function (appId, table, marks, limit) {
      // Only the count of the owed files reads more than a page.
      if (limit > 100) throw new Error("disk I/O error");
      return scan.call(c.w.local.applier, appId, table, marks, limit);
    };
    lose("app", c.w.cloud, rows.here[0]!);
    await live(c, engine, 7 * DAY + 3 * HOUR);
    expect(await lost(c.w, "app")).toEqual(nothingLost);
    // Without the note, the check would come back after an hour and repair again.
    expect(c.seen.checks).toHaveLength(1);
    expect((await c.record()).repairs).toHaveLength(1);
  });

  it("a note lands although another process replaced the record between its read and its write", async () => {
    const c = await computer("app");
    const engine = c.start();
    const rows = await c.agreed(engine);
    lose("app", c.w.cloud, rows.here[0]!);
    c.pass(8 * DAY);
    const read = c.syncState.getCheckRecord!;
    c.seen.onRequest = async ({ requestDigest }) => {
      if (!requestDigest) return;
      c.syncState.getCheckRecord = async () => {
        c.syncState.getCheckRecord = read;
        const stored = (await read())!;
        const other = { ...(JSON.parse(stored) as CheckRecord), savedAt: c.time.wall - 1 };
        await c.syncState.replaceCheckRecord!(stored, JSON.stringify(other));
        return stored;
      };
    };
    await engine.sync();
    expect((await c.record()).repairs).toHaveLength(1);
  });

  it("'Check now' answers although its result cannot be stored", async () => {
    const c = await computer("app");
    const rows = await c.agreed(c.start());
    lose("app", c.w.cloud, rows.here[0]!);
    const replaceCheckRecord = async () => {
      throw new Error("disk I/O error");
    };
    const engine = c.start({ syncState: { ...c.syncState, replaceCheckRecord } });
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingAtPeer: 1 });
  });
});

describe("a record that does not read stops nothing", () => {
  it.each(["", "{", "null", "{}", '{"savedAt":1,"dueAt":'])(
    "the first sync finishes, and a check follows within 20 hours (%j)",
    async (damaged) => {
      const c = await computer("app");
      const rows = await c.agreed(c.start());
      lose("app", c.w.cloud, rows.here[0]!);
      await c.syncState.replaceCheckRecord!(await c.syncState.getCheckRecord!(), damaged);
      const engine = c.start({ selfCheck: { now: () => c.time.wall, random: () => 0.9 } });
      expect((await engine.sync()).complete).toBe(true);
      expect(c.seen.checks).toEqual([]);
      await live(c, engine, 20 * HOUR);
      expect(await lost(c.w, "app")).toEqual(nothingLost);
    },
  );
});

describe("a process that stops at a write of its check", () => {
  const writes = ["replaceCheckRecord", "setRepairFloors", "setInboundFloors"] as const;

  /** A store that lets `count` writes of a check through and then stops with its process. */
  function stopping(store: SyncStateStore, count: number, stored: boolean) {
    const state = { left: count, stopped: false };
    const gone = () => new Error("the process stopped");
    const proxy = new Proxy(store, {
      get(target, name) {
        const method = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
        return async (...args: unknown[]) => {
          if (state.stopped) throw gone();
          if (!(writes as readonly unknown[]).includes(name)) return method(...args);
          if (state.left > 0) {
            state.left -= 1;
            return method(...args);
          }
          state.stopped = true;
          if (stored) await method(...args);
          throw gone();
        };
      },
    });
    return { proxy, state };
  }

  // Start of the check, the two repairs, and the result.
  it.each(
    channels.flatMap((channel) =>
      [0, 1, 2, 3].flatMap((after) => [false, true].map((stored) => ({ channel, after, stored }))),
    ),
  )(
    "leaves the loss to a check within two hours ($channel, after $after writes, the next one stored: $stored)",
    async ({ channel, after, stored }) => {
      const c = await computer(channel);
      const rows = await c.agreed(c.start());
      lose(channel, c.w.cloud, rows.here[0]!);
      lose(channel, c.w.local, rows.cloud[0]!);
      c.pass(8 * DAY);
      const { proxy, state } = stopping(c.syncState, after, stored);
      c.seen.onRequest = async () => {
        if (state.stopped) throw new TypeError("fetch failed");
      };
      await c.start({ syncState: proxy }).sync();
      expect(state.stopped).toBe(true);
      c.seen.onRequest = async () => {};

      const next = c.start();
      await live(c, next, 2 * HOUR, 10 * MINUTE);
      expect(await lost(c.w, channel)).toEqual(nothingLost);
      // Once more when the first repair left no note.
      const times = c.seen.sent.filter((id) => id === rows.here[0]).length;
      expect(times).toBeGreaterThanOrEqual(1);
      expect(times).toBeLessThanOrEqual(2);
      expect(await c.repairs()).toEqual([]);
    },
  );
});

describe("a clock that changes", () => {
  it("back a year delays the next check by no more than its interval", async () => {
    const c = await computer("app");
    const engine = c.start();
    await c.agreed(engine);
    await live(c, engine, 6 * DAY);
    c.time.wall -= 365 * DAY;
    await live(c, engine, 7 * DAY + HOUR);
    expect(c.seen.checks).toHaveLength(1);
  });

  it("ahead a year and back costs one more check and one more repair", async () => {
    const c = await computer("app");
    const engine = c.start();
    await c.agreed(engine);
    // The cloud keeps losing one row, so each check could repair its span.
    const refused = await write("app", c.w.local);
    cannotStore("app", c.w.cloud, refused);
    await live(c, engine, 8 * DAY);
    expect((await c.record()).repairs).toHaveLength(1);
    await live(c, engine, 2 * DAY);
    c.seen.checks.length = 0;

    c.time.wall += 365 * DAY;
    await live(c, engine, 3 * HOUR);
    expect(c.seen.checks).toHaveLength(1);
    const repairedAt = (await c.record()).repairs.map(({ at }) => at);
    expect(repairedAt).toEqual([c.seen.checks[0]]);

    c.time.wall -= 365 * DAY;
    await live(c, engine, 6 * DAY);
    // The look at the result, and no second repair.
    expect(c.seen.checks).toHaveLength(2);
    expect((await c.record()).repairs).toHaveLength(1);
    await live(c, engine, 4 * DAY);
    expect(c.seen.checks).toHaveLength(3);
  });
});

describe("'Check now' after a month without a sync", () => {
  it("leaves a record that the next sync can read", async () => {
    const c = await computer("app");
    const engine = c.start();
    const rows = await c.agreed(engine);
    lose("app", c.w.cloud, rows.here[0]!);
    c.pass(40 * DAY);
    await engine.checkNow();
    const { repairs } = await c.record();
    expect(repairs).toHaveLength(1);
    await engine.sync();
    expect((await c.record()).repairs).toEqual(repairs);
  });
});

describe("two processes on one database", () => {
  it.each(channels)("start one check together, and not two (%s)", async (channel) => {
    const c = await computer(channel);
    const [one, two] = [c.start(), c.start()];
    await c.agreed(one);
    c.pass(8 * DAY);
    // Both read the record before either writes it.
    let waiting: (() => void)[] = [];
    const read = c.syncState.getCheckRecord!;
    const both = async () => {
      const record = await read();
      await new Promise<void>((go) => {
        waiting.push(go);
        if (waiting.length === 2) {
          for (const next of waiting) next();
          waiting = [];
        }
      });
      return record;
    };
    // The first reads of a new engine restore its tries. These two have done so.
    await two.sync({ signal: { aborted: true } });
    c.syncState.getCheckRecord = both;
    const synced = Promise.all([one.sync(), two.sync()]);
    await vi.waitFor(() => expect(c.seen.checks).toHaveLength(1));
    c.syncState.getCheckRecord = read;
    for (const go of waiting) go();
    await synced;
    expect(c.seen.checks).toHaveLength(1);
  });
});

/** Makes the cloud refuse some rows of the app, whole pushes or row by row. */
function refusing(c: Computer, how: "whole push" | "row alone") {
  const ids = new Set<string>();
  if (how === "whole push") {
    c.w.wire.refuses = (push) =>
      (push.appSyncableRows ?? []).some(({ row }) => ids.has(String(row?.["id"])));
  } else {
    const apply = c.w.cloud.applier.apply;
    c.w.cloud.applier.apply = async function (entry, ...rest) {
      if (ids.has(String(entry.row?.["id"]))) throw new Error("the row does not store");
      return apply.call(c.w.cloud.applier, entry, ...rest);
    };
  }
  return ids;
}

const ways = ["whole push", "row alone"] as const;

describe("a loss beside a change that the cloud refuses", () => {
  it.each(ways)("[SYNC-795] comes back within a day of the check (%s)", async (how) => {
    const c = await computer("app");
    const engine = c.start();
    const rows = await c.agreed(engine);
    const refused = refusing(c, how);
    refused.add(await write("app", c.w.local));
    await live(c, engine, DAY);
    lose("app", c.w.cloud, rows.here[1]!);
    await live(c, engine, 7 * DAY);
    const missing = (await lost(c.w, "app")).inCloud.map((version) => version.split("@")[0]);
    expect(missing).toEqual([...refused]);
  });

  it.each(ways)("is found by processes that live for two minutes (%s)", async (how) => {
    const c = await computer("app");
    const rows = await c.agreed(c.start());
    refusing(c, how).add(await write("app", c.w.local));
    lose("app", c.w.cloud, rows.here[1]!);
    c.pass(8 * DAY);
    // Each process makes one separate try of the refused row.
    for (let process = 0; process < 6; process += 1) {
      const engine = c.start();
      await live(c, engine, 2 * 40_000, 40_000);
      c.time.mono = process * 1000;
      c.pass(30 * MINUTE);
    }
    expect((await lost(c.w, "app")).inCloud).toHaveLength(1);
  });

  it("is found by such processes also beside a change that the computer cannot store", async () => {
    const c = await computer("app");
    const rows = await c.agreed(c.start());
    cannotStore("app", c.w.local, await write("app", c.w.cloud));
    lose("app", c.w.cloud, rows.here[1]!);
    c.pass(8 * DAY);
    for (let process = 0; process < 6; process += 1) {
      const engine = c.start();
      await live(c, engine, 2 * 40_000, 40_000);
      c.time.mono = process * 1000;
      c.pass(30 * MINUTE);
    }
    expect((await lost(c.w, "app")).inCloud).toEqual([]);
  });

  it("does not write the record again at each sync", async () => {
    const c = await computer("app");
    const engine = c.start();
    await c.agreed(engine);
    refusing(c, "row alone").add(await write("app", c.w.local));
    await live(c, engine, HOUR, MINUTE);
    const before = await c.syncState.getCheckRecord!();
    await live(c, engine, HOUR, MINUTE);
    expect(await c.syncState.getCheckRecord!()).toBe(before);
  });
});

describe("how often a check repairs one span", () => {
  /** Loses the cloud's copy of a row and lets the check of the next weeks run. */
  async function twice() {
    const c = await computer("app");
    const engine = c.start();
    c.pass(SPAN);
    // Two rows of one day, so of one span, and a later one.
    const [a, b] = [await write("app", c.w.local), await write("app", c.w.local)];
    c.pass(SPAN);
    await write("app", c.w.local);
    await engine.sync();
    lose("app", c.w.cloud, a);
    await live(c, engine, 8 * DAY);
    expect(await lost(c.w, "app")).toEqual(nothingLost);
    lose("app", c.w.cloud, b);
    return { c, engine, a, b, repairedAt: (await c.record()).repairs[0]!.at };
  }

  it("[SYNC-797] brings a second loss of the same days back within 40 days", async () => {
    const { c, engine, repairedAt } = await twice();
    await live(c, engine, repairedAt + 30 * DAY - c.time.wall - HOUR);
    expect((await lost(c.w, "app")).inCloud).toHaveLength(1);
    expect((await c.record()).last).toMatchObject({ missingAtPeer: 1 });
    await live(c, engine, repairedAt + 40 * DAY - c.time.wall);
    expect(await lost(c.w, "app")).toEqual(nothingLost);
  });

  it("waits 30 days as well for a change that the computer cannot store", async () => {
    const c = await computer("app");
    const engine = c.start();
    await c.agreed(engine);
    const change = await write("app", c.w.cloud);
    cannotStore("app", c.w.local, change);
    await live(c, engine, 8 * DAY);
    const [repair] = (await c.record()).repairs;
    expect(repair).toMatchObject({ direction: "down" });
    await live(c, engine, repair!.at + 30 * DAY - c.time.wall - HOUR);
    expect((await c.record()).last).toMatchObject({ missingLocally: 1 });
    expect((await c.record()).repairs).toEqual([repair]);
  });

  it("does not hold 'Check now' back, which counts as a repair of that day", async () => {
    const { c, engine } = await twice();
    await engine.checkNow();
    await engine.sync();
    expect(await lost(c.w, "app")).toEqual(nothingLost);
    expect((await c.record()).repairs.map(({ at }) => at)).toEqual([c.time.wall]);
  });

  it("repairs a new span and leaves the span of this month alone", async () => {
    const { c, engine, a, b } = await twice();
    const later = await write("app", c.w.local);
    c.pass(SPAN);
    await write("app", c.w.local);
    await engine.sync();
    lose("app", c.w.cloud, later);
    c.seen.sent.length = 0;
    await live(c, engine, 9 * DAY);
    const missing = (await lost(c.w, "app")).inCloud.map((version) => version.split("@")[0]);
    expect(missing).toEqual([b]);
    expect(c.seen.sent.filter((id) => id === later)).toHaveLength(1);
    expect(c.seen.sent).not.toContain(a);
  });
});

describe("a computer beside somebody who writes once a second", () => {
  it(
    "checks 44 times in 30 days, as do two others that only read",
    { timeout: 120_000 },
    async () => {
      const writer = await computer("app");
      const other = (nodeId: string) =>
        computer("app", createMemorySyncStateStore(), writer.time, {
          nodeId,
          cloud: writer.w.cloud,
        });
      const all = [writer, await other("M"), await other("N")];
      let engines = all.map((c) => c.start());
      const row = await write("app", writer.w.local);
      // Each request takes a second, so it meets the next edit.
      writer.seen.onRequest = async () => {
        writer.pass(1000);
        await write("app", writer.w.local, row);
      };
      // The writer's computer syncs while another one checks.
      for (const reader of all.slice(1)) {
        reader.seen.onRequest = async (request) => {
          if (!request.requestDigest) return;
          writer.pass(1000);
          await write("app", writer.w.local, row);
          await engines[0]!.sync();
        };
      }
      const start = writer.time.wall;
      for (let day = 1; day <= 30; day += 1) {
        while (writer.time.wall < start + day * DAY) {
          writer.pass(MINUTE);
          await write("app", writer.w.local, row);
          for (const engine of engines) await engine.sync();
        }
        engines = all.map((c) => c.start());
      }
      for (const c of all) {
        const pauses = c.seen.checks
          .map((at, i) => Math.round((at - (c.seen.checks[i - 1] ?? at)) / HOUR))
          .filter((hours) => hours > 0);
        expect(pauses.slice(0, 7)).toEqual([1, 2, 4, 8, 16, 20, 20]);
        expect(await c.repairs()).toEqual([]);
        expect((await c.record()).last).toBeUndefined();
        // Five in a row, five after the growing pauses, and then one each 20 hours.
        expect(c.seen.checks).toHaveLength(44);
      }
    },
  );

  it.each([0, 5])(
    "judges each week when that is one hour a day (after %i days without a break)",
    { timeout: 120_000 },
    async (busy) => {
      const c = await computer("app");
      const row = await write("app", c.w.local);
      const engine = c.start();
      const start = c.time.wall;
      // The hour that the checks after the busy days meet first.
      const writes = () => {
        const past = c.time.wall - start;
        return past < busy * DAY || Math.floor((past % DAY) / HOUR) === 7;
      };
      c.seen.onRequest = async () => {
        c.pass(1000);
        if (writes()) await write("app", c.w.local, row);
      };
      let judged = start + busy * DAY;
      while (c.time.wall < start + (busy + 30) * DAY) {
        c.pass(MINUTE);
        if (writes()) await write("app", c.w.local, row);
        await engine.sync();
        const at = (await c.record()).last?.at ?? judged;
        judged = Math.max(judged, at);
        expect(c.time.wall - judged).toBeLessThan(7 * DAY + 3 * HOUR);
      }
    },
  );
});

describe("the budget of the repairs that nobody asked for", { timeout: 120_000 }, () => {
  /** A computer with ten rows in each of 200 spans, which the cloud holds as well. */
  async function library() {
    const c = await computer("app");
    const ids: string[] = [];
    for (let s = 0; s < 200; s += 1) {
      c.pass(SPAN);
      for (let i = 0; i < 10; i += 1) ids.push(await write("app", c.w.local));
    }
    const engine = c.start();
    await engine.sync();
    expect(await lost(c.w, "app")).toEqual(nothingLost);
    c.seen.sent.length = 0;
    return { ...c, c, ids, engine };
  }

  it("is one pass in 30 days, although the cloud loses three rows a day", async () => {
    const { c, ids, engine, seen } = await library();
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const perDay: number[] = [];
    for (let day = 0; day < 90; day += 1) {
      for (let i = 0; i < 3; i += 1) lose("app", c.w.cloud, ids[Math.floor(random() * 2000)]!);
      seen.sent.length = 0;
      await live(c, engine, DAY, 4 * HOUR);
      perDay.push(seen.sent.length);
    }
    const months = perDay.slice(0, -29).map((_, i) => perDay.slice(i, i + 30));
    const most = Math.max(...months.map((days) => days.reduce((a, b) => a + b, 0)));
    expect(most).toBeLessThanOrEqual(2000);
    expect(most).toBeGreaterThan(1000);
  });

  it("holds a loss in each of 200 spans", async () => {
    const { c, w, ids, engine, seen } = await library();
    for (let i = 4; i < ids.length; i += 10) lose("app", w.cloud, ids[i]!);
    await live(c, engine, 9 * DAY);
    expect(await lost(w, "app")).toEqual(nothingLost);
    expect(seen.sent.length).toBeLessThanOrEqual(2000);
  });

  it("has room for a small loss after a small repair", async () => {
    const { c, w, ids, engine, record } = await library();
    for (const id of [ids[500]!, ids[1200]!]) {
      lose("app", w.cloud, id);
      await live(c, engine, 9 * DAY);
      expect(await lost(w, "app")).toEqual(nothingLost);
    }
    // The ten rows of the span, and one page of this engine after them.
    expect((await record()).spent).toMatchObject([{ rows: 110 }, { rows: 110 }]);
  });

  it("does not bind 'Check now', which spends nothing of it", async () => {
    const { c, w, ids, engine, record } = await library();
    const everywhere = () => {
      for (let i = 4; i < ids.length; i += 10) lose("app", w.cloud, ids[i]!);
    };
    everywhere();
    await engine.checkNow();
    await engine.sync();
    expect(await lost(w, "app")).toEqual(nothingLost);
    expect((await record()).spent).toEqual([]);

    c.pass(31 * DAY);
    everywhere();
    await live(c, engine, 2 * DAY);
    expect((await record()).spent).toMatchObject([{ rows: 2000 }]);
    everywhere();
    await engine.checkNow();
    await engine.sync();
    expect(await lost(w, "app")).toEqual(nothingLost);
    expect((await record()).spent).toHaveLength(1);
  });
});

describe("a repair that never helps", { timeout: 60_000 }, () => {
  /** The repair of two refused rows takes the whole budget each time, and one row of another writer is lost here. */
  async function besideOne() {
    const c = await computer("app");
    const theirs = await write("app", c.w.cloud);
    const mine: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      if (i % 100 === 0) c.pass(SPAN);
      mine.push(await write("app", c.w.local));
    }
    const engine = c.start();
    await engine.sync();
    expect(await lost(c.w, "app")).toEqual(nothingLost);
    for (const id of [mine[1]!, mine[298]!]) {
      lose("app", c.w.cloud, id);
      cannotStore("app", c.w.cloud, id);
    }
    lose("app", c.w.local, theirs);
    return { c, engine, theirs };
  }

  it("[SYNC-800] leaves room for a row that the computer lost", async () => {
    const { c, engine } = await besideOne();
    await live(c, engine, 50 * DAY, 6 * HOUR);
    expect((await lost(c.w, "app")).here).toEqual([]);
    expect((await lost(c.w, "app")).inCloud).toHaveLength(2);
  });

  it("leaves room for the same row again within 80 days", async () => {
    const { c, engine, theirs } = await besideOne();
    for (let i = 0; i < 200 && (await lost(c.w, "app")).here.length > 0; i += 1) {
      await live(c, engine, 6 * HOUR, 6 * HOUR);
    }
    // The other repair has the next turn, so this one waits for the turn after it.
    lose("app", c.w.local, theirs);
    await live(c, engine, 50 * DAY, 6 * HOUR);
    expect((await lost(c.w, "app")).here).toHaveLength(1);
    await live(c, engine, 30 * DAY, 6 * HOUR);
    expect((await lost(c.w, "app")).here).toEqual([]);
  });
});

describe("the files of a repair", { timeout: 120_000 }, () => {
  /** 1,000 photos in ten spans, rows and files in the cloud, and what the uploader asks. */
  async function photos() {
    const c = await computer("drive");
    const asked: string[] = [];
    const remoteObjectStorage = new Proxy(c.w.cloud.storage, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "has") asked.push(String(args[0]));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 1000; i += 1) {
      if (i % 100 === 0) c.pass(SPAN);
      ids.push(await c.w.record(undefined, true));
    }
    const engine = c.start({ remoteObjectStorage });
    const settle = async (days: number) => {
      for (let i = 0; i < days * 4; i += 1) {
        c.pass(6 * HOUR);
        await engine.sync();
        await engine.uploader.drain();
        uploaderClockFor(c.w.local).advance(HOUR);
      }
    };
    await settle(2);
    asked.length = 0;
    c.seen.sent.length = 0;
    return { ...c, ids, asked, engine, settle };
  }
  const fileOf = (id: string) => `common-data/image/${id}`;

  it("are the only ones that a check asks the cloud about", async () => {
    const { w, ids, asked, seen, settle } = await photos();
    loseRecord(w.cloud, ids[105]!);
    await w.cloud.storage.delete(fileOf(ids[105]!));
    await settle(10);
    expect(await w.cloud.db.get(ids[105]!)).not.toBeNull();
    expect(await w.cloud.storage.has(fileOf(ids[105]!))).toBe(true);
    expect(seen.sent).toHaveLength(200);
    expect(new Set(asked)).toEqual(new Set(seen.sent.map(fileOf)));
    expect(asked.length).toBeLessThanOrEqual(201);
  });

  it("go up again for an app as well", async () => {
    const c = await computer("app");
    const engine = c.start();
    const { row, key } = await c.w.appFile();
    c.pass(SPAN);
    await c.w.appRow();
    await engine.sync();
    await engine.uploader.drain();
    uploaderClockFor(c.w.local).advance(HOUR);
    await engine.sync();
    expect(await c.w.cloud.storage.has(key)).toBe(true);
    c.w.cloud.appRows.delete(row);
    await c.w.cloud.storage.delete(key);
    await live(c, engine, 9 * DAY);
    await engine.uploader.drain();
    expect(c.w.cloud.appRows.has(row)).toBe(true);
    expect(await c.w.cloud.storage.has(key)).toBe(true);
  });

  it("are all files above it after 'Check now'", async () => {
    const { w, ids, asked, engine, settle } = await photos();
    loseRecord(w.cloud, ids[105]!);
    await w.cloud.storage.delete(fileOf(ids[900]!));
    await engine.checkNow();
    await settle(1);
    expect(new Set(asked).size).toBeGreaterThanOrEqual(900);
    expect(await w.cloud.storage.has(fileOf(ids[900]!))).toBe(true);
  });

  it("go up although the labels do not read while the rows leave", async () => {
    const { w, ids, seen, settle } = await photos();
    loseRecord(w.cloud, ids[105]!);
    await w.cloud.storage.delete(fileOf(ids[105]!));
    const read = w.local.db.getLabelsByRecordIds.bind(w.local.db);
    vi.spyOn(w.local.db, "getLabelsByRecordIds").mockImplementation((recordIds) =>
      seen.sent.length === 0 && recordIds.includes(ids[105]!)
        ? Promise.reject(new Error("disk"))
        : read(recordIds),
    );
    await settle(10);
    expect(await w.cloud.storage.has(fileOf(ids[105]!))).toBe(true);
  });
});

describe("the cost of 60 days with one more refused change a day", () => {
  /** All in one span, the most expensive case. */
  const ROWS = 1000;
  const PAGE = 100;
  /** A repair beside a refused change sends up to two more pages. */
  const PASS = ROWS + 2 * PAGE;

  it.each(ways.flatMap((how) => (["middle", "newest"] as const).map((place) => ({ how, place }))))(
    "is one pass over the library in 30 days ($how, the $place row refused)",
    { timeout: 120_000 },
    async ({ how, place }) => {
      const c = await computer("app");
      const engine = c.start({}, PAGE);
      c.pass(DAY);
      const rows: string[] = [];
      for (let i = 0; i < ROWS; i += 1) rows.push(await write("app", c.w.local));
      await engine.sync();
      const first = rows[place === "middle" ? ROWS / 2 : ROWS - 1]!;
      const refused = refusing(c, how);
      refused.add(first);
      for (const id of [first, rows[1]!]) lose("app", c.w.cloud, id);
      c.seen.checks.length = 0;

      const old = new Set(rows);
      let sent = 0;
      c.seen.onRequest = async (request) => {
        // Ordinary sync offers the refused rows again as well.
        sent += (request.appSyncableRows ?? []).filter(({ row }) => {
          const id = String(row?.["id"]);
          return old.has(id) && !refused.has(id);
        }).length;
      };
      for (let day = 0; day < 60; day += 1) {
        refused.add(await write("app", c.w.local));
        await live(c, engine, DAY, 4 * HOUR);
      }
      const missing = (await lost(c.w, "app")).inCloud.map((version) => version.split("@")[0]);
      expect(new Set(missing)).toEqual(refused);
      expect(sent).toBeGreaterThan(ROWS / 2);
      expect(sent).toBeLessThanOrEqual(2 * PASS);
      // Two months of 4 weekly checks and 10 looks at a repair.
      expect(c.seen.checks.length).toBeLessThanOrEqual(28);
    },
  );
});
