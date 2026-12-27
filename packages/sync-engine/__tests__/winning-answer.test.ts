/**
 * The cloud answers a pushed row that lost with the version that won. A device
 * that skipped an edit offers its older version in every sync, because its
 * position says that it holds the edit, so no scan brings the edit.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareHLC,
  deserializeHLC,
  generateId,
  serializeHLC,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { SyncRefusedError } from "../src/errors.js";
import { MAX_ANSWER_BYTES } from "../src/transports/winning-versions.js";
import type { SyncExchangeResponse, SyncTransport } from "../src/types.js";
import { FILE_RECORDS_TABLE } from "./sync-test-harness/mock-app-source.js";
import { toOlderCloud } from "./sync-test-harness/older-cloud.js";
import {
  APP_ID,
  PAGE,
  ROUND_LIMIT,
  settle,
  world,
  type Channel,
  loseRecord,
  type World,
} from "./sync-test-harness/repair-world.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const channels: Channel[] = ["drive", "app"];
const sync = (engine: ReturnType<World["start"]>) => engine.sync({ maxRounds: ROUND_LIMIT });
/** The time of a change on another device, `P`. */
const byP = (w: World): HLCTimestamp => ({ ...w.cloud.clock.now(), nodeId: "P" });
const appKey = (row: string) => row.split("::").at(-1)!;

/** This device's position passes `at`, as after a round of an older version that skipped rows. */
async function skipTo(w: World, at: HLCTimestamp): Promise<void> {
  await w.syncState.setWatermarks({ ...(await w.syncState.getWatermarks()), P: at });
}

const appEntry = (id: string, at: HLCTimestamp, row: Record<string, unknown>) => ({
  appId: APP_ID,
  table: "test_rows",
  op: "insert" as const,
  where: { id },
  row: { id, ...row, updated_at: serializeHLC(at), deleted_at: null },
  timestamp: at,
});

/** This device edits each row, another device edits the row later, and this device skips that. */
async function missEdits(w: World, rows: readonly string[], value = "edited"): Promise<void> {
  for (const row of rows) {
    const own = w.local.clock.now();
    const at = byP(w);
    const record = await w.local.db.get(row as StarkeepId);
    if (record) {
      await w.local.db.put({ ...record, originalFilename: "own", updatedAt: own });
      await w.cloud.db.put({ ...record, originalFilename: value, updatedAt: at });
    } else {
      await w.local.applier.apply(appEntry(appKey(row), own, { payload: "own" }));
      await w.cloud.applier.apply(appEntry(appKey(row), at, { payload: value }));
    }
    await skipTo(w, at);
  }
  w.wire.sent.length = 0;
}

/** What the device shows for a row: a record's name, or the app's text. */
const shown = async (w: World, row: string) =>
  w.local.appRows.get(row)?.["payload"] ??
  (await w.local.db.get(row as StarkeepId))?.originalFilename;

/** A device and the cloud that agree on `count` rows and an older one. */
async function agreed(channel: Channel, count: number) {
  const w = await world(channel);
  const add = (): Promise<string> => (channel === "app" ? w.appRow() : w.record());
  await add();
  const rows: string[] = [];
  for (let i = 0; i < count; i += 1) rows.push(await add());
  await settle(w);
  return { w, add, rows };
}

describe("missed edits", () => {
  it("[SYNC-730] arrive with the next sync, and each older version goes out once", async () => {
    for (const channel of channels) {
      for (const count of [1, 2 * PAGE + 5]) {
        const { w, add, rows } = await agreed(channel, count);
        const engine = w.start();
        await missEdits(w, rows);
        for (let i = 0; i < 4; i += 1) {
          const done = await sync(engine);
          expect(done).toMatchObject({ complete: true });
          expect(done.refusedAuthors).toBeUndefined();
          for (const row of rows) expect(await shown(w, row)).toBe("edited");
        }
        expect(w.wire.sent).toHaveLength(count);
        await add();
        await sync(engine);
        expect(await w.missingInCloud()).toEqual([]);
        expect(w.wire.sent).toHaveLength(count + 1);
      }
    }
  });

  it("with long texts all arrive in one sync, also beside a newer row of the same writer", async () => {
    for (const channel of channels) {
      const { w, add, rows } = await agreed(channel, 20);
      const text = "x".repeat(600_000);
      await missEdits(w, rows, text);
      const newest = await add();
      const engine = w.start(100);
      const done = await sync(engine);
      expect(done).toMatchObject({ complete: true, stalled: false });
      expect(done.rounds).toBeLessThan(8);
      for (const row of rows) expect(await shown(w, row)).toBe(text);
      expect(await w.missingInCloud()).not.toContain(newest);
      // The rows that went out again are not sent in vain, so none waits.
      expect(done.refusedAuthors).toBeUndefined();
      w.wire.sent.length = 0;
      expect(await sync(engine)).toMatchObject({ complete: true, rounds: 1 });
      expect(w.wire.sent).toEqual([]);
    }
  });

  it("with long texts that this device cannot store go out again in one sync only", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { w, add, rows } = await agreed("app", 20);
    const text = "x".repeat(600_000);
    await missEdits(w, rows, text);
    await add();
    const apply = w.local.applier.apply.bind(w.local.applier);
    vi.spyOn(w.local.applier, "apply").mockImplementation(async (entry, ...rest) => {
      if (entry.row?.["payload"] === text) throw new Error("no room");
      return apply(entry, ...rest);
    });
    const engine = w.start(100);
    expect((await sync(engine)).rounds).toBeLessThan(8);
    await add();
    w.wire.sent.length = 0;
    for (let i = 0; i < 4; i += 1) await sync(engine);
    expect(w.wire.sent).toHaveLength(1);
    expect(await w.missingInCloud()).toEqual([]);
  });

  it("without a place in the answer leave the cloud's stored position for files alone", async () => {
    const { w, rows } = await agreed("drive", 20);
    await missEdits(w, rows, "x".repeat(600_000));
    const photo = await w.record(undefined, true);
    await w.cloud.storage.put(`common-data/image/${photo}`, new Uint8Array(8));
    const looks = vi.spyOn(w.cloud.storage, "has");
    const pushes = w.wire.exchanges;
    await sync(w.start(100));
    expect(w.wire.exchanges - pushes).toBeGreaterThan(2);
    // A lower stored position would make each exchange look for the file again.
    expect(looks).toHaveBeenCalledTimes(1);
  });

  describe("beside new rows that fill each answer of the cloud", () => {
    /** Three missed edits, a newer row of this device, and new rows of another one. */
    async function filled() {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { w, add, rows } = await agreed("app", 3);
      await missEdits(w, rows);
      await add();
      for (let i = 0; i < 6 * PAGE; i += 1) {
        const text = "x".repeat(MAX_ANSWER_BYTES / 4);
        await w.cloud.applier.apply(appEntry(generateId(), byP(w), { payload: text }));
      }
      return { w, add, rows };
    }

    it.each([0, 31_000])("arrive when each round takes %i ms", async (ms) => {
      const { w, rows } = await filled();
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const engine = w.start(PAGE, {
        transport: {
          exchange(request) {
            now += ms;
            return w.transport.exchange(request);
          },
        },
      });
      for (let i = 0; i < 3; i += 1) await sync(engine);
      for (const row of rows) expect(await shown(w, row)).toBe("edited");
    });

    it.each([2, 3, 4, 5])("arrive when the first sync stops after %i rounds", async (maxRounds) => {
      const { w, rows } = await filled();
      const engine = w.start();
      await engine.sync({ maxRounds });
      for (let i = 0; i < 3; i += 1) await sync(engine);
      for (const row of rows) expect(await shown(w, row)).toBe("edited");
    });

    it.each([1, 2, 3, 4])("arrive when round %i after the pull gets no answer", async (round) => {
      const { w, rows } = await filled();
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      let rounds = 0;
      const engine = w.start(PAGE, {
        transport: {
          async exchange(request) {
            now += 31_000;
            const answer = await w.transport.exchange(request);
            if ((rounds += 1) === 1 + round) throw new Error("the answer got lost");
            return answer;
          },
        },
      });
      await expect(sync(engine)).rejects.toThrow("got lost");
      for (let i = 0; i < 3; i += 1) await sync(engine);
      for (const row of rows) expect(await shown(w, row)).toBe("edited");
    });

    it.each(["is refused", "gets a part of the positions"])(
      "arrive when the second push %s",
      async (what) => {
        const { w, rows } = await filled();
        let pushes = 0;
        const engine = w.start(PAGE, {
          transport: {
            async exchange(request) {
              const second = !!request.appSyncableRows && (pushes += 1) === 2;
              if (second && what === "is refused") throw new SyncRefusedError("500");
              const answer = await w.transport.exchange(request);
              return second ? { ...answer, coverageComplete: false } : answer;
            },
          },
        });
        await sync(engine).catch(() => {});
        for (let i = 0; i < 3; i += 1) await sync(engine);
        for (const row of rows) expect(await shown(w, row)).toBe("edited");
      },
    );

    it("stop no new row of this device that cannot store the new rows", async () => {
      const { w, add, rows } = await filled();
      // More rows than one push takes, from the first missed edit on.
      for (let i = 0; i < PAGE; i += 1) await add();
      const apply = w.local.applier.apply.bind(w.local.applier);
      let blocked = true;
      vi.spyOn(w.local.applier, "apply").mockImplementation(async (entry, ...rest) => {
        const text = String(entry.row?.["payload"]);
        if (blocked && text.startsWith("x")) throw new Error("no such column");
        return apply(entry, ...rest);
      });
      const engine = w.start();
      for (let i = 0; i < 4; i += 1) {
        await add();
        await sync(engine);
      }
      expect(await w.missingInCloud()).toEqual([]);
      w.wire.sent.length = 0;
      for (let i = 0; i < 6; i += 1) await sync(engine);
      expect(w.wire.sent).toEqual([]);

      blocked = false;
      await engine.checkNow();
      for (let i = 0; i < 3; i += 1) await sync(engine);
      for (const row of rows) expect(await shown(w, row)).toBe("edited");
    });
  });

  it("arrive one by one when each answer has room for one more, over more than three syncs", async () => {
    const { w, add, rows } = await agreed("app", 3);
    await missEdits(w, rows);
    await add();
    const ids = rows.map(appKey);
    let room = 0;
    const engine = w.start(PAGE, {
      transport: {
        async exchange(request) {
          const answer = await w.transport.exchange(request);
          const isLeftOut = (row: { row?: Record<string, unknown> }) =>
            ids.indexOf(String(row.row?.["id"])) >= room;
          const first = request.appSyncableRows?.find(isLeftOut)?.timestamp;
          if (!first) return answer;
          const below = { ...first, wallTime: first.wallTime - 1 };
          return {
            ...answer,
            appSyncableRows: answer.appSyncableRows.filter((row) => !isLeftOut(row)),
            responderWatermarks: { ...answer.responderWatermarks, L: below },
            hasMore: true,
          };
        },
      },
    });
    for (room = 0; room <= 3; room += 1) {
      for (let i = 0; i < 2; i += 1) await sync(engine);
    }
    for (const row of rows) expect(await shown(w, row)).toBe("edited");
  });

  it("[SYNC-733] with long texts all arrive in one sync, and no answer passes the limit", async () => {
    const { w, rows } = await agreed("app", 20);
    const answers: number[] = [];
    // The text that the cloud's function returns: JSON inside JSON.
    const transport: SyncTransport = {
      async exchange(request) {
        const answer = await w.transport.exchange(request);
        answers.push(new TextEncoder().encode(JSON.stringify(JSON.stringify(answer))).length);
        return answer;
      },
    };
    // Quotation marks need four times their bytes in that text.
    const text = `${"x".repeat(500_000)}${'"'.repeat(25_000)}`;
    await missEdits(w, rows, text);
    expect((await sync(w.start(PAGE, { transport }))).complete).toBe(true);
    for (const row of rows) expect(await shown(w, row)).toBe(text);
    expect(Math.max(...answers)).toBeGreaterThan(MAX_ANSWER_BYTES / 2);
    expect(Math.max(...answers)).toBeLessThan(MAX_ANSWER_BYTES + 10_000);
  });
});

describe("an answer that also holds new rows", () => {
  it("adds versions only as far as the new rows leave room, and reads no more of them", async () => {
    const { w, add, rows } = await agreed("app", 10);
    const text = "x".repeat(600_000);
    await missEdits(w, rows, text);
    const watermarks = await w.syncState.getWatermarks();
    for (let i = 0; i < 5; i += 1) {
      await w.cloud.applier.apply(appEntry(generateId(), byP(w), { payload: text }));
    }
    const read = w.cloud.applier.readRows!.bind(w.cloud.applier);
    let versions = 0;
    w.cloud.applier.readRows = async function* (...args) {
      for await (const entry of read(...args)) {
        versions += 1;
        yield entry;
      }
    };
    // Two writers push in turn, and the last row of each is new.
    const times = [...rows, await add(), await add()].map((row, i) => ({
      ...deserializeHLC(w.local.appRows.get(row)!["updated_at"] as string),
      nodeId: i % 2 === 0 ? "L" : "W",
    }));
    const [L, W] = times.slice(-2);
    const answer = await w.transport.exchange({
      watermarks: { ...watermarks, L: L!, W: W! },
      limit: 100,
      takesWinningVersions: true,
      appSyncableRows: times.map((at, i) =>
        appEntry(rows[i] ? appKey(rows[i]) : generateId(), at, { payload: "own" }),
      ),
    });
    expect(answer.appSyncableRows).toHaveLength(5 + 1);
    expect(answer.hasMore).toBe(true);
    expect(versions).toBe(2);
    // Each writer's position stops before the first row whose version is missing.
    const reported = answer.responderWatermarks;
    const isAbove = (writer: string, row: number) =>
      compareHLC({ ...reported[writer]!, nodeId: "L" }, { ...times[row]!, nodeId: "L" }) > 0;
    expect([isAbove("L", 0), isAbove("L", 2), isAbove("W", 1)]).toEqual([true, false, false]);
  });
});

describe.each(channels)("a missed edit on the %s channel", (channel) => {
  it("that no answer has room for holds back no edit behind it", async () => {
    const { w, rows } = await agreed(channel, 3);
    // Each quotation mark needs four bytes in the text that the function sends.
    await missEdits(w, rows.slice(0, 1), '"'.repeat(MAX_ANSWER_BYTES / 4));
    await missEdits(w, rows.slice(1));
    const engine = w.start();
    for (let i = 0; i < 5; i += 1) await sync(engine);
    expect(await Promise.all(rows.map((row) => shown(w, row)))).toEqual([
      "own",
      "edited",
      "edited",
    ]);
    // The first row went out once with the others and in three syncs alone. Then
    // it waits, and the check brings the edit.
    expect(w.wire.sent).toHaveLength(6);
    await engine.checkNow({ maxRounds: ROUND_LIMIT });
    await sync(engine);
    expect(await shown(w, rows[0]!)).toHaveLength(MAX_ANSWER_BYTES / 4);
  });

  it("stays away from a device that does not ask for it, and costs no read", async () => {
    const { w, rows } = await agreed(channel, 3);
    await missEdits(w, rows);
    const reads = [
      vi.spyOn(w.cloud.db, "getLabels"),
      vi.spyOn(w.cloud.applier, "readRows" as "apply"),
    ];
    const answers: SyncExchangeResponse[] = [];
    const engine = w.start(PAGE, {
      transport: {
        async exchange(request) {
          const answer = await w.transport.exchange(toOlderCloud(request));
          answers.push(answer);
          return answer;
        },
      },
    });
    for (let i = 0; i < 3; i += 1) await sync(engine);
    expect(w.wire.sent.length).toBeGreaterThan(0);
    expect(answers.flatMap((a) => [...a.records, ...a.appSyncableRows])).toEqual([]);
    expect(answers.some((a) => a.hasMore)).toBe(false);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(await shown(w, rows[0]!)).toBe("own");
  });

  it("costs one more shipment for a lost answer", async () => {
    const { w, rows } = await agreed(channel, 1);
    await missEdits(w, rows);
    const engine = w.start(PAGE, {
      transport: {
        async exchange(request) {
          const pushes = w.wire.sent.length;
          const answer = await w.transport.exchange(request);
          if (pushes === 0 && w.wire.sent.length > 0) throw new Error("the answer got lost");
          return answer;
        },
      },
    });
    for (let i = 0; i < 4; i += 1) await sync(engine).catch(() => {});
    expect(await shown(w, rows[0]!)).toBe("edited");
    expect(w.wire.sent).toHaveLength(2);
  });

  /** Loses the answers to the pushes that `lost` names, counted from 1. */
  const losing = (w: World, lost: (push: number) => Error | null): SyncTransport => {
    let pushes = 0;
    return {
      async exchange(request) {
        const before = w.wire.sent.length;
        const answer = await w.transport.exchange(request);
        const error = w.wire.sent.length > before ? lost((pushes += 1)) : null;
        if (error) throw error;
        return answer;
      },
    };
  };
  const timeout = () => new Error("the answer got lost");

  it("arrives after a lost answer, also beside a newer row of the same writer", async () => {
    const { w, add, rows } = await agreed(channel, 2);
    await missEdits(w, rows);
    const newest = await add();
    const engine = w.start(PAGE, {
      transport: losing(w, (push) => (push === 1 ? timeout() : null)),
    });
    await expect(sync(engine)).rejects.toThrow("got lost");
    const stored = vi.spyOn(w.syncState, "setPeerWatermarks");
    await expect(sync(engine)).resolves.toMatchObject({ complete: true });
    for (const row of rows) expect(await shown(w, row)).toBe("edited");
    expect(await w.missingInCloud()).not.toContain(newest);
    // The lower start is stored nowhere, and each row went out twice.
    const positions = new Set(stored.mock.calls.map(([marks]) => serializeHLC(marks["L"]!)));
    expect(positions.size).toBe(1);
    expect(w.wire.sent).toHaveLength(2 * 3);
    await sync(engine);
    expect(w.wire.sent).toHaveLength(2 * 3);
  });

  it("arrives after a lost answer in the first round of a repair", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { w, add, rows } = await agreed(channel, 3);
    await missEdits(w, rows);
    await add();
    const position = (await w.syncState.getPeerWatermarks())["L"]!;
    await w.syncState.setRepairFloors({ L: { ...position, wallTime: 1, end: position } });
    const engine = w.start(PAGE, {
      transport: losing(w, (push) => (push === 1 ? timeout() : null)),
    });
    for (let i = 0; i < 4; i += 1) await sync(engine).catch(() => {});
    for (const row of rows) expect(await shown(w, row)).toBe("edited");
    expect(await w.missingInCloud()).toEqual([]);
    expect(await w.syncState.getRepairFloors()).toEqual({});
  });

  it("arrives after a lost answer when a repair of newer or of older rows starts then", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const repairs of ["newer", "older"]) {
      const { w, add, rows } = await agreed(channel, 3);
      const [old, ...edited] = rows;
      await missEdits(w, edited);
      const from = w.local.clock.now();
      const newer = await add();
      await add();
      // Beside newer rows, the first push of the repair gets no answer either.
      const answersLost = repairs === "newer" ? 2 : 1;
      const engine = w.start(PAGE, {
        transport: losing(w, (push) => (push <= answersLost ? timeout() : null)),
      });
      await expect(sync(engine)).rejects.toThrow("got lost");
      // The cloud loses a row, and a check starts its repair.
      const lost = repairs === "newer" ? newer : old!;
      if (channel === "app") w.cloud.appRows.delete(lost);
      else loseRecord(w.cloud, lost as StarkeepId);
      const start = repairs === "newer" ? from : { ...from, wallTime: 1 };
      await w.syncState.setRepairFloors({ L: { ...start, end: w.local.clock.now() } });
      for (let i = 0; i < 4; i += 1) await sync(engine).catch(() => {});
      for (const row of edited) expect(await shown(w, row)).toBe("edited");
      expect(await w.missingInCloud()).toEqual([]);
      expect(await w.syncState.getRepairFloors()).toEqual({});
    }
  });

  it.runIf(channel === "drive")(
    "arrives after a lost answer when a repair of other writers fills the next push",
    async () => {
      const w = await world(channel);
      const by = (writer: string) => w.record({ ...w.local.clock.now(), nodeId: writer });
      const old = [await by("W"), await by("X"), await by("W"), await by("X")];
      const row = await w.record();
      await by("W");
      await by("X");
      await settle(w);
      await missEdits(w, [row]);
      await w.record();
      const engine = w.start(2, {
        transport: losing(w, (push) => (push === 1 ? timeout() : null)),
      });
      await expect(sync(engine)).rejects.toThrow("got lost");
      for (const id of old) loseRecord(w.cloud, id);
      const end = w.local.clock.now();
      const floor = (nodeId: string) => ({ ...end, nodeId, wallTime: 0, end: { ...end, nodeId } });
      await w.syncState.setRepairFloors({ W: floor("W"), X: floor("X") });
      await sync(engine);
      expect(await shown(w, row)).toBe("edited");
      expect(await w.missingInCloud()).toEqual([]);
    },
  );

  it("does not make rows go out again when the cloud can report a part of its positions only", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { w, add } = await agreed(channel, 5);
    const start = { wallTime: 0, counter: 0, nodeId: "L" };
    const engine = w.start(PAGE, {
      transport: {
        async exchange(request) {
          const answer = await w.transport.exchange(request);
          return { ...answer, coverageComplete: false, responderWatermarks: { L: start } };
        },
      },
    });
    w.wire.sent.length = 0;
    const newest = await add();
    for (let i = 0; i < 3; i += 1) await sync(engine);
    expect(w.wire.sent.filter((row) => !row.includes(appKey(newest)))).toEqual([]);
  });

  it("does not make rows go out again that a refused push stored", async () => {
    const { w, add, rows } = await agreed(channel, 1);
    await missEdits(w, rows);
    await add();
    const refusal = new SyncRefusedError("403");
    const engine = w.start(PAGE, { transport: losing(w, (push) => (push === 1 ? refusal : null)) });
    await expect(sync(engine)).rejects.toThrow("403");
    for (let i = 0; i < 3; i += 1) await sync(engine);
    expect(w.wire.sent).toHaveLength(2);
  });

  it("does not hide the error of a device whose first pushes never reach the cloud", async () => {
    const w = await world(channel);
    await (channel === "app" ? w.appRow() : w.record());
    const engine = w.start();
    w.wire.busy = (push) => !!(push.records ?? push.appSyncableRows);
    for (let i = 0; i < 3; i += 1) await expect(sync(engine)).rejects.toThrow("503");
    w.wire.busy = () => false;
    await sync(engine);
    expect(await w.missingInCloud()).toEqual([]);
  });

  it("holds up no backlog when no push gets an answer", async () => {
    const w = await world(channel);
    const add = () => (channel === "app" ? w.appRow() : w.record());
    await add();
    await settle(w);
    w.wire.sent.length = 0;
    for (let i = 0; i < 10 * PAGE; i += 1) await add();
    const engine = w.start(PAGE, { transport: losing(w, timeout) });
    let syncs = 0;
    for (; (await w.missingInCloud()).length > 0 && syncs < 50; syncs += 1) {
      await sync(engine).catch(() => {});
    }
    expect(syncs).toBeLessThan(2 * 10 + 2);
    expect(w.wire.sent.length).toBeLessThanOrEqual(2 * 10 * PAGE);
  });

  it("comes with the scan during a repair of this device, and nothing repeats", async () => {
    const { w, rows } = await agreed(channel, 3);
    const engine = w.start();
    await missEdits(w, rows);
    expect((await engine.checkNow({ maxRounds: ROUND_LIMIT })).settled).toBe(true);
    await sync(engine);
    for (const row of rows) expect(await shown(w, row)).toBe("edited");
    expect(await engine.checkNow({ maxRounds: ROUND_LIMIT })).toMatchObject({
      settled: true,
      missingAtPeer: 0,
      missingLocally: 0,
    });
    expect(new Set(w.wire.sent).size).toBe(w.wire.sent.length);
  });

  it("comes with an older device's push after a repair towards the cloud began", async () => {
    const { w, rows } = await agreed(channel, 3);
    const engine = w.start();
    await missEdits(w, rows);
    // The cloud's rows go up again from the first one of this device.
    const position = (await w.syncState.getPeerWatermarks())["L"]!;
    await w.syncState.setRepairFloors({ L: { ...position, wallTime: 1, end: position } });
    for (let i = 0; i < 3; i += 1) await sync(engine);
    for (const row of rows) expect(await shown(w, row)).toBe("edited");
    expect(await w.syncState.getRepairFloors()).toEqual({});
  });
});

describe("a missed edit and its file", () => {
  /** The device skipped a restore on another device, and it lacks the photo's file. */
  async function missedRestore() {
    const { w, rows } = await agreed("drive", 1);
    const id = rows[0] as StarkeepId;
    const key = "common-data/image/restored";
    const live = { ...(await w.local.db.get(id))!, objectStorageKey: key, sizeBytes: 8 };
    const deleted = w.local.clock.now();
    await w.local.db.put({ ...live, updatedAt: deleted, deletedAt: deleted });
    const at = byP(w);
    await w.cloud.db.put({ ...live, updatedAt: at, liveSince: at, deletedAt: null });
    // Both positions passed the restore, and the bytes position later files as well.
    await skipTo(w, at);
    await w.syncState.setByteWatermarks({
      ...(await w.syncState.getByteWatermarks()),
      P: { ...at, wallTime: at.wallTime + 50 },
    });
    return { w, id, key };
  }

  it("[SYNC-731] a restored photo opens after a sync, also when the first download fails", async () => {
    {
      const { w, id, key } = await missedRestore();
      await w.cloud.storage.put(key, new Uint8Array(8));
      expect((await sync(w.start())).complete).toBe(true);
      expect((await w.local.db.get(id))!.deletedAt).toBeNull();
      expect(await w.local.storage.has(key)).toBe(true);
    }
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { w, id, key } = await missedRestore();
    await sync(w.start());
    expect((await w.local.db.get(id))!.deletedAt).toBeNull();
    expect(await w.local.storage.has(key)).toBe(false);
    // The file comes later, and the computer has restarted.
    await w.cloud.storage.put(key, new Uint8Array(8));
    await sync(w.start());
    expect(await w.local.storage.has(key)).toBe(true);
  });

  it("a file that was still on its way stays owed after the missed edit lands", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { w, rows } = await agreed("drive", 1);
    const id = rows[0] as StarkeepId;
    const key = "common-data/image/slow";
    await w.local.db.put({ ...(await w.local.db.get(id))!, objectStorageKey: key, sizeBytes: 8 });
    await missEdits(w, rows);
    const { P } = await w.syncState.getWatermarks();
    await w.syncState.setByteWatermarks({
      ...(await w.syncState.getByteWatermarks()),
      P: P!,
    });
    await sync(w.start());
    expect(await shown(w, id)).toBe("edited");
    await w.cloud.storage.put(key, new Uint8Array(8));
    await sync(w.start());
    expect(await w.local.storage.has(key)).toBe(true);
  });

  it("a file that is here lowers no position", async () => {
    const { w, rows } = await agreed("drive", 1);
    const id = rows[0] as StarkeepId;
    const key = "common-data/image/here";
    await w.local.storage.put(key, new Uint8Array(8));
    await w.local.db.put({ ...(await w.local.db.get(id))!, objectStorageKey: key, sizeBytes: 8 });
    await missEdits(w, rows);
    const { P } = await w.syncState.getWatermarks();
    await w.syncState.setByteWatermarks({ ...(await w.syncState.getByteWatermarks()), P: P! });
    const saved = vi.spyOn(w.syncState, "setByteWatermarks");
    await sync(w.start());
    expect(await shown(w, id)).toBe("edited");
    for (const [marks] of saved.mock.calls) expect(marks["P"]).toEqual(P);
  });

  it("the file of an app's row arrives", async () => {
    const w = await world("app");
    await w.appRow();
    const { row, key } = await w.appFile();
    await settle(w);
    const id = appKey(row);
    const newer = `${key}-newer`;
    await w.cloud.storage.put(newer, new Uint8Array(8));
    const stored = w.local.appRows.get(row)!;
    const file = (at: HLCTimestamp, objectKey: string) => ({
      ...appEntry(id, at, { ...stored, object_storage_key: objectKey }),
      table: FILE_RECORDS_TABLE,
      row: { ...stored, object_storage_key: objectKey, updated_at: serializeHLC(at) },
    });
    await w.local.applier.apply(file(w.local.clock.now(), key));
    const at = byP(w);
    await w.cloud.applier.apply(file(at, newer));
    await skipTo(w, at);
    await w.syncState.setByteWatermarks({ ...(await w.syncState.getByteWatermarks()), P: at });
    await sync(w.start());
    expect(w.local.appRows.get(row)!["object_storage_key"]).toBe(newer);
    expect(await w.local.storage.has(newer)).toBe(true);
  });
});

describe("a returned version that the device cannot store", () => {
  it("[SYNC-734] holds back no other entry, in either direction", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const channel of channels) {
      const { w, add, rows } = await agreed(channel, 1);
      const refused = rows[0]!;
      await missEdits(w, rows);
      const put = w.local.db.putSnapshot.bind(w.local.db);
      vi.spyOn(w.local.db, "putSnapshot").mockImplementation(async (record, options) => {
        if (record.id === refused) throw new Error("refused here");
        return put(record, options);
      });
      const apply = w.local.applier.apply.bind(w.local.applier);
      vi.spyOn(w.local.applier, "apply").mockImplementation((entry, conditions, merge) => {
        if (entry.row?.["id"] === appKey(refused)) throw new Error("refused here");
        return apply(entry, conditions, merge);
      });
      const store: Map<string, unknown> =
        channel === "app"
          ? w.local.appRows
          : (w.local.db as unknown as { store: Map<string, unknown> }).store;

      // The other device's new entries land just ahead of the push, so that they
      // come in the answer that also returns the version.
      const added: string[] = [];
      const received: string[] = [];
      const engine = w.start(PAGE, {
        transport: {
          async exchange(request) {
            const pushes = (request.records?.length ?? 0) + (request.appSyncableRows?.length ?? 0);
            while (pushes > 0 && added.length < 3) {
              const id = generateId();
              const at = byP(w);
              if (channel === "drive") {
                const base = (await w.cloud.db.get(refused as StarkeepId))!;
                await w.cloud.db.put({ ...base, id: id as StarkeepId, updatedAt: at });
              } else await w.cloud.applier.apply(appEntry(id, at, { payload: "new" }));
              added.push(channel === "app" ? `${APP_ID}::test_rows::${id}` : id);
            }
            const answer = await w.transport.exchange(request);
            for (const r of answer.records) received.push(r.id);
            for (const { row } of answer.appSyncableRows) received.push(String(row?.["id"]));
            return answer;
          },
        },
      });
      const own = await add();
      await sync(engine);
      expect(added).toHaveLength(3);
      for (const row of added) expect(store.has(row)).toBe(true);
      expect(await w.missingInCloud()).not.toContain(own);
      // This device's position covers the new entries at once, so each comes once.
      await sync(engine);
      const ids = added.map(appKey);
      expect(received.filter((id) => ids.includes(id)).sort()).toEqual(ids.sort());
      expect(await shown(w, refused)).toBe("own");
      vi.restoreAllMocks();
      vi.spyOn(console, "warn").mockImplementation(() => {});
    }
  });
});

describe("what a record brings along", () => {
  it("brings its metadata, and both sides then agree", async () => {
    const { w, rows } = await agreed("drive", 1);
    const id = rows[0] as StarkeepId;
    const engine = w.start();
    await missEdits(w, rows);
    await w.local.db.putMetadata("image/jpeg", { recordId: id, width: 100 });
    await w.cloud.db.putMetadata("image/jpeg", { recordId: id, width: 200, height: 50 });
    for (let i = 0; i < 3; i += 1) await sync(engine);
    const here = await w.local.db.getMetadata("image", id);
    expect(here).toMatchObject({ height: 50 });
    expect(here).toEqual(await w.cloud.db.getMetadata("image", id));
  });

  it("brings the missed removal of a label", async () => {
    const { w, rows } = await agreed("drive", 1);
    const id = rows[0] as StarkeepId;
    const label = (at: HLCTimestamp, gone = false): RecordLabel => ({
      recordId: id,
      appId: APP_ID,
      key: "k",
      value: "v",
      recordType: "image/jpeg",
      createdAt: at,
      updatedAt: at,
      nodeId: at.nodeId,
      deletedAt: gone ? at : null,
    });
    await w.local.db.putLabel(label(w.local.clock.now()));
    const engine = w.start();
    await sync(engine);
    const at = byP(w);
    await w.cloud.db.putLabel(label(at, true));
    await skipTo(w, at);
    w.wire.sent.length = 0;
    for (let i = 0; i < 3; i += 1) await sync(engine);
    expect((await w.local.db.getLabel(id, APP_ID, "k", "v"))!.deletedAt).toEqual(at);
    expect(w.wire.sent).toHaveLength(1);
  });
});

describe("a table that merges field by field", () => {
  it.each([
    ["loses its only change", "payload", ["theirs", "a"]],
    ["keeps its change beside a change of another field", "created_at", ["mine", "theirs"]],
  ])("a pushed row %s, and goes out once", async (_name, field, expected) => {
    const w = await world("app");
    const id = generateId();
    const first = w.local.clock.now();
    await w.local.applier.apply(appEntry(id, first, { payload: "a", created_at: "a" }), {});
    await settle(w);
    const edit = (at: HLCTimestamp, row: Record<string, unknown>) => ({
      ...appEntry(id, at, {}),
      op: "update" as const,
      row: { ...row, updated_at: serializeHLC(at) },
    });
    // This device edits offline, and the other device edits later.
    await w.local.applier.apply(edit(w.local.clock.now(), { payload: "mine" }), {});
    const at = byP(w);
    await w.cloud.applier.apply(edit(at, { [field]: "theirs" }), {});
    await skipTo(w, at);
    const engine = w.start();
    for (let i = 0; i < 4; i += 1) {
      expect(await sync(engine)).toMatchObject({ complete: true });
    }
    const key = `${APP_ID}::test_rows::${id}`;
    for (const side of [w.local, w.cloud]) {
      const row = side.appRows.get(key)!;
      expect([row["payload"], row["created_at"]]).toEqual(expected);
    }
    expect(w.local.appRows.get(key)!["updated_at"]).toBe(w.cloud.appRows.get(key)!["updated_at"]);
    expect(w.wire.sent).toHaveLength(1);
  });
});
