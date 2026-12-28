/**
 * A repair moves the damaged span and little more, and stops at a refusal.
 *
 * The end of a repair is where a mistake loses a row for good: nothing but the
 * floor names a row below both watermarks. So most of these tests lose rows at
 * every place of a span and of a page, and stop the device at every write.
 */
import { describe, expect, it } from "vitest";
import { generateId, type HLCTimestamp, type StarkeepId } from "@starkeep/protocol-primitives";
import { createMemoryUploadQueueStore, type UploadQueueStore } from "../src/upload-queue-store.js";
import type { SyncEngine, SyncExchangeRequest, SyncStateStore } from "../src/types.js";
import {
  loseRecord,
  PAGE,
  ROUND_LIMIT,
  settle,
  world,
  type World,
} from "./sync-test-harness/repair-world.js";
import { beforeBatch } from "./sync-test-harness/failure-injection.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import { uploadAfterRound, uploaderClockFor } from "./sync-test-harness/uploader-clock.js";

const DAY = 86_400_000;
/** About ten rows in each span of the check, which covers 3.1 days. */
const SPACED = { stepMs: DAY / 10 };

type Direction = "to the cloud" | "to the device";
const directions: Direction[] = ["to the cloud", "to the device"];

/** An app's rows on both sides, `count` of them over many spans. */
async function appRows(count: number, page: number) {
  const w = await world("app", SPACED);
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) keys.push(await w.appRow());
  await settle(w, w.start(page));
  const missing = (direction: Direction): string[] => {
    const lacks = direction === "to the cloud" ? w.cloud.appRows : w.local.appRows;
    return keys.filter((key) => !lacks.has(key));
  };
  const lose = (direction: Direction, indexes: readonly number[]): void => {
    const side = direction === "to the cloud" ? w.cloud.appRows : w.local.appRows;
    for (const i of indexes) side.delete(keys[i]!);
  };
  const armed = async (direction: Direction) =>
    direction === "to the cloud" ? w.syncState.getRepairFloors() : w.syncState.getInboundFloors();
  return { w, missing, lose, armed };
}

const rowsMoved = (w: World, direction: Direction): number =>
  direction === "to the cloud" ? w.wire.sent.length : w.wire.received;

describe("a repair moves the damaged span and at most one more page", () => {
  it.each(directions)("for one lost row of 3,000, %s", { timeout: 60_000 }, async (direction) => {
    const { w, missing, lose, armed } = await appRows(3000, 100);
    lose(direction, [100]);
    const engine = w.start(100);
    await engine.verify();
    w.wire.received = 0;
    const repair = await engine.sync({ maxRounds: ROUND_LIMIT });
    expect(repair.complete).toBe(true);
    expect(missing(direction)).toEqual([]);
    expect(await armed(direction)).toEqual({});
    expect(rowsMoved(w, direction)).toBeLessThanOrEqual(200);
    expect(await engine.verify()).toMatchObject({ missingAtPeer: 0, missingLocally: 0 });
  });
});

describe("a check counts the lost rows", () => {
  it.each(directions)("and not the spans that they lie in, %s", async (direction) => {
    const { w, lose } = await appRows(45, 10);
    lose(direction, [3, 4, 5, 6, 30]);
    const found = await w.start(10).verify();
    expect(found).toMatchObject(
      direction === "to the cloud"
        ? { missingAtPeer: 5, missingLocally: 0 }
        : { missingAtPeer: 0, missingLocally: 5 },
    );
  });
});

describe("a repair brings back every lost row of the check", () => {
  it.each(directions.flatMap((direction) => [1, 2, 3, 7, 50].map((page) => ({ direction, page }))))(
    "wherever the row lies, $direction, with pages of $page",
    async ({ direction, page }) => {
      const count = 45;
      for (let lost = 0; lost < count; lost += 1) {
        const { w, missing, lose, armed } = await appRows(count, page);
        lose(direction, [lost]);
        const engine = w.start(page);
        await engine.verify();
        await engine.sync();
        expect(missing(direction), `row ${lost}`).toEqual([]);
        expect(await armed(direction), `row ${lost}`).toEqual({});
      }
    },
  );

  it.each(directions)("in several spans, with whole spans between them, %s", async (direction) => {
    const { w, missing, lose, armed } = await appRows(120, 7);
    lose(direction, [3, 4, 55, 100]);
    const engine = w.start(7);
    await engine.verify();
    await engine.sync();
    expect(missing(direction)).toEqual([]);
    expect(await armed(direction)).toEqual({});
  });

  it.each(directions)("after a repair that the version before stored, %s", async (direction) => {
    // That version stored no end, so its repair runs up to the newest row.
    const { w, missing, lose, armed } = await appRows(120, 7);
    lose(direction, [3, 55, 100]);
    const floors = { L: { wallTime: 0, counter: 0, nodeId: "L" } };
    if (direction === "to the cloud") await w.syncState.setRepairFloors(floors);
    else await w.syncState.setInboundFloors(floors);
    await w.start(7).sync();
    expect(missing(direction)).toEqual([]);
    expect(await armed(direction)).toEqual({});
  });

  it.each(directions)("in single rounds, %s", async (direction) => {
    const { w, missing, lose, armed } = await appRows(120, 7);
    lose(direction, [3, 55]);
    const engine = w.start(7);
    await engine.verify();
    for (let i = 0; i < 20; i += 1) await engine.exchange();
    expect(missing(direction)).toEqual([]);
    expect(await armed(direction)).toEqual({});
  });
});

/** Photos of this device in both places, an older one still uploading. */
async function photos(count: number, page: number, stores: Parameters<typeof world>[1] = {}) {
  const w = await world("drive", { ...SPACED, ...stores });
  const ids: StarkeepId[] = [];
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = await w.record(undefined, true);
    ids.push(id);
    keys.push((await w.local.db.get(id))!.objectStorageKey);
  }
  let uploading = true;
  w.failures.installRule({
    matches: (key) => uploading && key === keys[0],
    recov: "persistent",
    label: "old",
  });
  await settle(w, w.start(page));
  const asked: string[] = [];
  const has = w.cloud.storage.has.bind(w.cloud.storage);
  w.cloud.storage.has = async (key) => {
    asked.push(key);
    return has(key);
  };
  return {
    w,
    ids,
    keys,
    /** Every file that a device asked the cloud about. */
    asked,
    lose: async (index: number): Promise<void> => {
      loseRecord(w.cloud, ids[index]!);
      await w.cloud.storage.delete(keys[index]!);
    },
    olderLands: async (): Promise<void> => {
      uploading = false;
      await w.cloud.storage.put(keys[0]!, new Uint8Array(8));
    },
    filesMissing: async (): Promise<string[]> => {
      const missing: string[] = [];
      for (const key of keys) if (!(await has(key))) missing.push(key);
      return missing;
    },
  };
}

describe("the files of a repair", () => {
  it("come back when single rounds carry the repair", async () => {
    const { w, lose, olderLands, filesMissing } = await photos(40, 7);
    await lose(3);
    await lose(30);
    const engine = w.start(7);
    await engine.verify();
    await olderLands();
    for (let i = 0; i < 12; i += 1) await engine.exchange();
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    expect(await w.missingInCloud()).toEqual([]);
    expect(await filesMissing()).toEqual([]);
  });

  it("are not asked about again by each new process, while the cloud answers 503 to rows", async () => {
    const { w, asked, lose, olderLands, filesMissing } = await photos(60, 10);
    await olderLands();
    await settle(w, w.start());
    await lose(5);
    await w.start().verify();
    asked.length = 0;
    w.wire.fault = (exchange) => (exchange % 2 === 0 ? "refused" : "answer-lost");
    for (let i = 0; i < 5; i += 1) {
      const process = w.start();
      await expect(process.sync()).rejects.toThrow("503");
      await uploadAfterRound(process, uploaderClockFor(w.local));
    }
    // Once for each file, and once for each start about the first file that the
    // cloud has not walked past.
    expect(asked.length).toBeLessThanOrEqual(60 + 5);
    w.wire.fault = () => "none";
    const last = w.start();
    await last.sync();
    await uploadAfterRound(last, uploaderClockFor(w.local));
    expect(await w.missingInCloud()).toEqual([]);
    expect(await filesMissing()).toEqual([]);
  });

  it("come back when the upload queue lives in memory and the process stops", async () => {
    const { w, lose, olderLands, filesMissing } = await photos(40, 7);
    await lose(3);
    const inMemory = () => w.start(7, { uploadQueue: undefined });
    const first = inMemory();
    await first.verify();
    await olderLands();
    const signal = { aborted: false };
    await first.sync({ signal, onRound: () => void (signal.aborted = true) });
    const second = inMemory();
    await second.sync();
    await uploadAfterRound(second, uploaderClockFor(w.local));
    expect(await w.missingInCloud()).toEqual([]);
    expect(await filesMissing()).toEqual([]);
  });
});

/**
 * Stores that end the process after the given number of writes. The write
 * itself lands. From then on, the process stores nothing, and nothing that it
 * waits for answers, so the test waits for `died` beside the process.
 */
function stopAfter(writes: number) {
  let left = writes;
  let stopped = false;
  let die = (): void => {};
  const died = new Promise<"died">((resolve) => (die = () => resolve("died")));
  const guard = <T extends object>(store: T, isAsync: boolean): T =>
    new Proxy(store, {
      get(target, name) {
        const method = Reflect.get(target, name) as (...args: unknown[]) => unknown;
        const halt = (): unknown => {
          return isAsync ? new Promise(() => {}) : undefined;
        };
        return (...args: unknown[]) => {
          const writes = /^(set|enqueue|mark|drop|prune|requeue|remove|record)/.test(String(name));
          if (stopped && (isAsync || writes)) return halt();
          const result = method.apply(target, args);
          if (writes) {
            left -= 1;
            if (left <= 0) {
              stopped = true;
              die();
              return halt();
            }
          }
          return result;
        };
      },
    });
  return { guard, died, stopped: () => stopped };
}

describe("a device that stops at any stored write of a repair", () => {
  it.each([
    { direction: "to the cloud" as const, single: false, ownFiles: false },
    { direction: "to the cloud" as const, single: true, ownFiles: false },
    { direction: "to the cloud" as const, single: false, ownFiles: true },
    { direction: "to the cloud" as const, single: true, ownFiles: true },
    { direction: "to the device" as const, single: false, ownFiles: false },
    { direction: "to the device" as const, single: true, ownFiles: false },
  ])(
    "loses no row and no file, $direction, single rounds: $single, by itself: $ownFiles",
    { timeout: 60_000 },
    async (shape) => {
      const { direction, single } = shape;
      let finished = false;
      let write = 1;
      for (; !finished; write += 1) {
        const queue: UploadQueueStore = createMemoryUploadQueueStore();
        const saved: SyncStateStore = createMemorySyncStateStore();
        const p = await photos(30, 4, { uploadQueue: queue, syncState: saved });
        const { w } = p;
        for (const i of [3, 18]) {
          if (direction === "to the cloud") await p.lose(i);
          else {
            loseRecord(w.local, p.ids[i]!);
            await w.local.storage.delete(p.keys[i]!);
          }
        }
        const { guard, died, stopped } = stopAfter(write);
        const first = w.start(4, {
          syncState: guard(saved, true),
          uploadQueue: guard(queue, false),
        });
        const move = async (engine: SyncEngine): Promise<void> => {
          if (single) for (let i = 0; i < 12; i += 1) await engine.exchange();
          else await engine.sync({ maxRounds: ROUND_LIMIT });
          await uploadAfterRound(engine, uploaderClockFor(w.local));
        };
        let checked = false;
        const life = (async () => {
          await first.verify();
          // As a check that nobody asked for marks its repair.
          if (shape.ownFiles) {
            const floors = Object.entries(await saved.getRepairFloors());
            await saved.setRepairFloors(
              Object.fromEntries(floors.map(([author, f]) => [author, { ...f, ownFiles: true }])),
            );
          }
          checked = true;
          await p.olderLands();
          await move(first);
          await move(first);
        })();
        await Promise.race([died, life]);
        life.catch(() => {});
        const checkedInTime = checked;
        finished = !stopped();
        await p.olderLands();

        const second = w.start(4);
        // A check that did not finish is due again. A finished one is not asked
        // twice, so an end that came too early shows.
        if (!checkedInTime) await second.verify();
        await move(second);
        await move(second);
        const here = new Set((await w.local.db.query({})).records.map((r) => r.id));
        expect(
          p.ids.filter((id) => !here.has(id)),
          `rows here, write ${write}`,
        ).toEqual([]);
        expect(await w.missingInCloud(), `rows in the cloud, write ${write}`).toEqual([]);
        expect(await p.filesMissing(), `files in the cloud, write ${write}`).toEqual([]);
        for (const key of p.keys) {
          expect(await w.local.storage.has(key), `files here, write ${write}`).toBe(true);
        }
        expect(await saved.getRepairFloors(), `write ${write}`).toEqual({});
        expect(await saved.getInboundFloors(), `write ${write}`).toEqual({});
      }
      expect(write, "writes of the repair").toBeGreaterThan(20);
    },
  );
});

/** Raise it, and the limit of the test that reads it, for a longer search. */
const SEEDS = Number(process.env.REPAIR_SEEDS ?? 200);

describe("a repair of the device", () => {
  it.each([5, 28])("stays while the device fails to store lost row %i of 30", async (lost) => {
    const { w, missing, lose, armed } = await appRows(30, 10);
    lose("to the device", [lost]);
    const engine = w.start();
    await engine.verify();
    const apply = w.local.applier.apply.bind(w.local.applier);
    w.local.applier.apply = async (entry, ...rest) => {
      if (missing("to the device")[0]?.endsWith(String(entry.row?.["id"]))) {
        throw new Error("the disk is full");
      }
      return apply(entry, ...rest);
    };
    expect((await engine.sync({ maxRounds: ROUND_LIMIT })).complete).toBe(false);
    expect(Object.keys(await armed("to the device"))).toEqual(["L"]);

    w.local.applier.apply = apply;
    await w.start().sync();
    expect(missing("to the device")).toEqual([]);
    expect(await armed("to the device")).toEqual({});
  });

  it("keeps the file of a returned row when a stop and a second check follow", async () => {
    // Days apart, so the check finds the two lost rows in two spans.
    const p = await photos(30, 4, { stepMs: DAY });
    const { w } = p;
    await p.olderLands();
    const lost = [3, 28];
    for (const i of lost) {
      loseRecord(w.local, p.ids[i]!);
      await w.local.storage.delete(p.keys[i]!);
    }
    await w.start(4).verify();

    // The first lost row lands without its file, and the device stops before
    // it stores a mark.
    const syncState = Object.create(w.syncState) as SyncStateStore;
    syncState.setByteWatermarks = async () => {
      throw new Error("the device stopped");
    };
    await expect(w.start(4, { syncState }).exchange({ downloadFiles: false })).rejects.toThrow(
      "the device stopped",
    );
    expect(await w.local.storage.has(p.keys[3]!)).toBe(false);
    expect(await w.local.db.get(p.ids[3]!)).not.toBeNull();

    const next = w.start(4);
    await next.verify();
    await next.sync({ maxRounds: ROUND_LIMIT });
    for (const i of lost) {
      expect(await w.local.db.get(p.ids[i]!), `row ${i}`).not.toBeNull();
      expect(await w.local.storage.has(p.keys[i]!), `file ${i}`).toBe(true);
    }
  });

  it("covers every row and file beside stops, lost answers, writes and second checks", async () => {
    const failed: Record<string, number[]> = {};
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      let state = Math.imul(seed, 0x9e3779b1);
      const chance = (p: number): boolean => {
        state = (Math.imul(state ^ (state >>> 15), 0x85ebca6b) + 0x9e3779b9) | 0;
        return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32 < p;
      };
      const page = chance(0.5) ? 3 : 10;
      const p = await photos(chance(0.5) ? 12 : 40, page, { stepMs: chance(0.3) ? 1 : DAY / 3 });
      const { w } = p;
      await p.olderLands();
      const share = chance(0.5) ? 0.2 : 0.05;
      for (const [i, id] of p.ids.entries()) {
        if (!chance(share)) continue;
        loseRecord(w.local, id);
        await w.local.storage.delete(p.keys[i]!);
      }
      let engine = w.start(page);
      await engine.verify();
      for (let step = 0; step < 6; step += 1) {
        w.wire.fault = () => (chance(0.15) ? "refused" : chance(0.15) ? "answer-lost" : "none");
        const signal = { aborted: false };
        const options = { downloadFiles: chance(0.6) };
        if (chance(0.5)) await engine.exchange(options).catch(() => {});
        else {
          const onRound = (): void => void (signal.aborted = chance(0.3));
          await engine.sync({ ...options, signal, onRound }).catch(() => {});
        }
        if (chance(0.2)) await w.record(undefined, true);
        if (chance(0.1)) await engine.verify().catch(() => {});
        if (chance(0.3)) engine = w.start(page);
      }
      w.wire.fault = () => "none";
      for (let i = 0; i < 2; i += 1) await engine.sync({ maxRounds: 200 });
      const problems = new Set<string>();
      for (const [i, id] of p.ids.entries()) {
        if ((await w.local.db.get(id)) === null) problems.add("a row is missing");
        if (!(await w.local.storage.has(p.keys[i]!))) problems.add("a file is missing");
      }
      if (Object.keys(await w.syncState.getInboundFloors()).length > 0) {
        problems.add("the repair is still armed");
      }
      for (const problem of problems) (failed[problem] ??= []).push(seed);
    }
    expect(failed).toEqual({});
  }, 60_000);
});

/** A push that names one of the records. */
const names =
  (...ids: string[]) =>
  (push: SyncExchangeRequest): boolean =>
    (push.records ?? []).some((r) => ids.includes(r.id));

/** Syncs once for each of the `times`, and names the ones that failed. */
async function syncs(w: World, times: number, engine = w.start()): Promise<string[]> {
  const failed: string[] = [];
  for (let i = 0; i < times; i += 1) {
    await engine.sync({ maxRounds: ROUND_LIMIT }).catch((err: Error) => failed.push(err.message));
  }
  return failed;
}

const refusals = async (w: World): Promise<Array<number | undefined>> =>
  Object.values(await w.syncState.getRepairFloors()).map((floor) => floor.refusals);

/**
 * The cloud's database refuses each change that `refuses` names, as a value it
 * never takes. Answers the numbers of the refused pushes, and of the push that
 * first brought each record.
 */
function pushesOf(
  w: World,
  refuses: (change: Parameters<Parameters<typeof beforeBatch>[1]>[0]) => boolean,
) {
  const refused: number[] = [];
  const stored = new Map<StarkeepId, number>();
  beforeBatch(w.cloud.db, (change) => {
    if (refuses(change)) {
      refused.push(w.wire.exchanges);
      throw Object.assign(new Error("invalid byte sequence: 0x00"), { code: "22021" });
    }
    for (const { id } of change.records) if (!stored.has(id)) stored.set(id, w.wire.exchanges);
  });
  return { refused, stored };
}

describe("a repair that the cloud refuses", () => {
  it.each([{ single: false }, { single: true }])(
    "lets a new photo out at once and ends at the third refusal, single rounds: $single",
    async ({ single }) => {
      const { w, ids, keys, asked, lose, olderLands } = await photos(40, 10);
      await olderLands();
      await settle(w, w.start());
      await lose(5);
      // The app may no longer write the type of the lost record.
      w.wire.refuses = names(ids[5]!);
      const engine = w.start();
      await engine.verify();
      const move = async (): Promise<void> => {
        if (single) await engine.exchange();
        else {
          const { complete, repairError } = await engine.sync({ maxRounds: ROUND_LIMIT });
          // A sync is complete once no repair is left behind.
          const owed = (await w.floors()).length > 0;
          expect({ complete, named: repairError?.includes("403") ?? false }).toEqual({
            complete: !owed,
            named: owed,
          });
        }
        await uploadAfterRound(engine, uploaderClockFor(w.local));
      };
      const added = await w.record(undefined, true);
      await move();
      expect(await w.cloud.db.get(added)).not.toBeNull();
      expect(await refusals(w)).toEqual([1]);
      await move();
      expect(await refusals(w)).toEqual([2]);
      await move();
      expect(await w.missingInCloud()).toEqual([ids[5]]);
      expect(await w.floors()).toEqual([]);

      asked.length = 0;
      w.wire.sent.length = 0;
      const next = w.start();
      await next.sync();
      await uploadAfterRound(next, uploaderClockFor(w.local));
      expect(w.wire.sent).toEqual([]);
      expect(asked.filter((key) => keys.includes(key))).toEqual([]);
    },
  );

  // The cloud stores such a push without the label, and then reports the error.
  // So the photo needs no second round, and the repair still has to end.
  it("lets a photo out beside a label that the database never takes, and ends", async () => {
    const w = await world("drive", SPACED);
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await w.record());
    await settle(w);
    const pushes = pushesOf(w, ({ labels }) => labels.some((l) => l.value.includes("\u0000")));
    const at = w.local.clock.now();
    const photo = (await w.local.db.get(ids[2]!))!;
    for (const [key, value] of [
      ["kept", "x"],
      ["refused", "x\u0000"],
    ] as const) {
      await w.local.db.putLabel({
        recordId: photo.id,
        appId: photo.originAppId,
        key,
        value,
        recordType: photo.type,
        nodeId: at.nodeId,
        createdAt: at,
        updatedAt: at,
        deletedAt: null,
      });
    }
    // An ordinary sync passes the label, because the cloud's position covers it.
    expect(await syncs(w, 2)).toHaveLength(1);
    expect(await w.missingInCloud()).toEqual([`${photo.id}/refused`]);

    await w.start().verify();
    expect(await w.floors()).toEqual(["L"]);
    const added = await w.record();
    pushes.refused.length = 0;
    expect(await syncs(w, 1)).toEqual([]);
    expect(pushes.refused).toHaveLength(1);
    expect(pushes.stored.get(added)).toBe(pushes.refused[0]);
    expect(await refusals(w)).toEqual([1]);
    expect(await w.cloud.db.get(added)).not.toBeNull();
    expect(await syncs(w, 2)).toEqual([]);
    expect(await w.floors()).toEqual([]);
  });

  // A refused record still fails the push at its place, with every row after it.
  it("lets a photo out that is taken after a check found a photo that the database refuses", async () => {
    const w = await world("drive", SPACED);
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await w.record());
    await settle(w);
    loseRecord(w.cloud, ids[2]!);
    await w.start().verify();
    expect(await w.floors()).toEqual(["L"]);
    const added = await w.record();
    const pushes = pushesOf(w, ({ records }) => records.some((r) => r.id === ids[2]));
    expect(await syncs(w, 1)).toEqual([]);
    // One push. The cloud tries the photo with its neighbours, and then alone.
    expect(new Set(pushes.refused).size).toBe(1);
    expect(pushes.stored.get(added)).toBe(pushes.refused[0]! + 1);
    expect(await refusals(w)).toEqual([1]);
    expect(await w.cloud.db.get(added)).not.toBeNull();
    expect(await syncs(w, 2)).toEqual([]);
    expect(await w.floors()).toEqual([]);
    expect(await w.missingInCloud()).toEqual([ids[2]]);
  });

  it("is named in each sync beside a missed edit, whose row waits during a download", async () => {
    const w = await world("drive");
    w.wire.olderCloud = true;
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 2 * PAGE; i += 1) ids.push(await w.record());
    const missed = await w.record();
    const engine = w.start();
    await settle(w, engine);
    loseRecord(w.cloud, ids[2]!);
    w.wire.refuses = names(ids[2]!);
    await engine.verify();
    // The cloud holds an edit of P, and the device's position is past it.
    const old = (await w.local.db.get(missed))!;
    const edited = { ...old, updatedAt: { ...w.cloud.clock.now(), nodeId: "P" } };
    await w.cloud.db.put(edited);
    const marks = await w.syncState.getWatermarks();
    await w.syncState.setWatermarks({ ...marks, P: edited.updatedAt });

    for (const left of [[1], [2], []]) {
      for (let i = 0; i < 3 * PAGE; i += 1) {
        const id = generateId() as StarkeepId;
        const updatedAt = { ...w.cloud.clock.now(), nodeId: "P" };
        await w.cloud.db.put({ ...old, id, contentHash: `sha256:${id}`, updatedAt });
      }
      const result = await engine.sync({ maxRounds: ROUND_LIMIT });
      expect(result).toMatchObject({ complete: false, stalled: true });
      expect(await refusals(w)).toEqual(left);
      // The third refusal ends the repair, and then no try is left to name.
      if (left.length > 0) expect(result.repairError).toContain("403");
      else expect(result.repairError).toBeUndefined();
    }
  });

  it("counts on after a restart", async () => {
    const { w, ids, lose } = await photos(40, 10);
    await lose(5);
    w.wire.refuses = names(ids[5]!);
    await w.start().verify();
    for (const counted of [[1], [2], []]) {
      expect(await syncs(w, 1, w.start())).toEqual([]);
      expect(await refusals(w)).toEqual(counted);
    }
  });

  it("counts anew after the cloud took a page of the repair", async () => {
    const { w, ids, lose } = await photos(60, 10);
    await lose(3);
    await lose(45);
    w.wire.refuses = names(ids[3]!);
    await w.start().verify();
    await syncs(w, 2);
    expect(await refusals(w)).toEqual([2]);

    // The cloud takes the first page now, and refuses a later one.
    w.wire.refuses = names(ids[45]!);
    await syncs(w, 1);
    expect(await refusals(w)).toEqual([1]);
    expect(await w.missingInCloud()).toEqual([ids[45]]);
    await syncs(w, 2);
    expect(await w.floors()).toEqual([]);
  });

  it("ends a repair of the version before in the same way", async () => {
    const { w, ids, lose } = await photos(40, 10);
    await lose(5);
    await w.start().verify();
    const { wallTime, counter, nodeId } = (await w.syncState.getRepairFloors())["L"]!;
    await w.syncState.setRepairFloors({ L: { wallTime, counter, nodeId } });
    w.wire.refuses = names(ids[5]!);
    expect(await syncs(w, 3)).toEqual([]);
    expect(await w.floors()).toEqual([]);
  });

  it("stays when the cloud refuses a new row, and brings the lost row back later", async () => {
    const { w, ids, lose } = await photos(40, 50);
    await lose(35);
    const engine = w.start(50);
    await engine.verify();
    const added = await w.record();
    w.wire.refuses = names(added);
    expect(await syncs(w, 5, engine)).toHaveLength(5);
    expect(await refusals(w)).toEqual([undefined]);

    w.wire.refuses = () => false;
    await w.start(50).sync();
    expect(await w.cloud.db.get(ids[35]!)).not.toBeNull();
    expect(await w.missingInCloud()).toEqual([]);
  });

  it("stays during an outage of many syncs", async () => {
    const { w, ids, lose } = await photos(40, 10);
    await lose(5);
    await w.start().verify();
    // The database is away: the cloud answers every push with its own error.
    w.wire.refuses = (push) => (push.records ?? []).length > 0;
    await w.record();
    expect(await syncs(w, 10)).toHaveLength(10);
    w.wire.refuses = () => false;
    w.wire.fault = () => "refused";
    expect(await syncs(w, 10)).toHaveLength(10);
    expect(await refusals(w)).toEqual([undefined]);

    w.wire.fault = () => "none";
    await syncs(w, 1);
    expect(await w.cloud.db.get(ids[5]!)).not.toBeNull();
    expect(await w.floors()).toEqual([]);
  });

  it("stays while a busy cloud takes the new rows and not the repair", async () => {
    const { w, ids, lose } = await photos(40, 10);
    await lose(5);
    await w.start().verify();
    let busy = true;
    const lost = names(ids[5]!);
    w.wire.busy = (push) => busy && lost(push);
    const engine = w.start();
    for (let i = 0; i < 5; i += 1) {
      const added = await w.record();
      expect(await syncs(w, 1, engine)).toEqual([]);
      expect(await w.cloud.db.get(added)).not.toBeNull();
    }
    expect(await refusals(w)).toEqual([undefined]);

    // A busy answer between two refusals leaves the count as it is.
    w.wire.refuses = (push) => !busy && lost(push);
    busy = false;
    await syncs(w, 1, engine);
    busy = true;
    await syncs(w, 4, engine);
    expect(await refusals(w)).toEqual([1]);

    w.wire.refuses = () => false;
    busy = false;
    await syncs(w, 1, engine);
    expect(await w.missingInCloud()).toEqual([]);
    expect(await w.floors()).toEqual([]);
  });

  it("sends nothing more when the caller stops the sync during the refused push", async () => {
    const { w, ids, lose } = await photos(40, 10);
    await lose(5);
    const engine = w.start();
    await engine.verify();
    const added = await w.record();
    const signal = { aborted: false };
    const lost = names(ids[5]!);
    w.wire.refuses = (push) => {
      if (lost(push)) signal.aborted = true;
      return lost(push);
    };
    const before = w.wire.exchanges;
    await expect(engine.sync({ signal })).rejects.toThrow("403");
    // The round that only pulls, and the refused push.
    expect(w.wire.exchanges - before).toBe(2);
    expect(await w.cloud.db.get(added)).toBeNull();
    expect(await refusals(w)).toEqual([undefined]);

    await engine.sync();
    expect(await w.cloud.db.get(added)).not.toBeNull();
  });

  it.each(["another device", "this device"])(
    "leaves the other writer's repair, though one push held rows of both: %s",
    async (writer) => {
      const w = await world("drive", SPACED);
      const older: StarkeepId[] = [];
      for (let i = 0; i < 30; i += 1) {
        const hlc: HLCTimestamp = { wallTime: 1000 + i, counter: 0, nodeId: "other-device" };
        older.push(await w.record(hlc));
      }
      const mine: StarkeepId[] = [];
      for (let i = 0; i < 30; i += 1) mine.push(await w.record());
      const engine = w.start();
      await settle(w, engine);
      loseRecord(w.cloud, older[2]!);
      loseRecord(w.cloud, mine[2]!);
      loseRecord(w.cloud, mine[25]!);
      w.wire.refuses = names(writer === "this device" ? mine[2]! : older[2]!);
      await engine.verify();
      const added = await w.record();
      expect((await engine.sync({ maxRounds: ROUND_LIMIT })).repairError).toContain("403");
      // A repair stops as a whole, so the refused writer's later loss stays too.
      const left = writer === "this device" ? [mine[2], mine[25]] : [older[2]];
      expect(await w.missingInCloud()).toEqual(left);
      expect(await w.cloud.db.get(added)).not.toBeNull();
      expect(await refusals(w)).toEqual([1]);
      await syncs(w, 2, engine);
      expect(await w.missingInCloud()).toEqual(left);
      expect(await w.floors()).toEqual([]);
    },
  );
});

describe("a device that repairs only its own rows", () => {
  it("sends no other device's row or label back, and its own rows return", async () => {
    const w = await world("drive", SPACED);
    const other: StarkeepId[] = [];
    for (let i = 0; i < 20; i += 1) {
      other.push(await w.record({ wallTime: 1000 + i, counter: 0, nodeId: "other-device" }));
    }
    const mine: StarkeepId[] = [];
    for (let i = 0; i < 20; i += 1) mine.push(await w.record());
    await w.local.db.upsertLabels([
      {
        recordId: other[1]!,
        appId: "another-app",
        key: "faces",
        value: "x",
        recordType: "image/jpeg",
        hlc: { wallTime: 5000, counter: 0, nodeId: "other-device" },
      },
    ]);
    await settle(w);
    loseRecord(w.cloud, other[3]!);
    loseRecord(w.cloud, mine[3]!);
    const engine = w.start(10, { repairAuthor: "L" });
    expect((await engine.verify()).missingAtPeer).toBe(2);
    expect((await engine.sync()).complete).toBe(true);
    expect(await w.missingInCloud()).toEqual([other[3]]);
    expect(w.wire.sent.filter((sent) => !sent.endsWith("L"))).toEqual([]);
    expect(await w.floors()).toEqual([]);
  });

  it("repairs its own app's rows in the same way", async () => {
    const { w, missing, lose } = await appRows(30, 10);
    lose("to the cloud", [4]);
    const stranger = w.start(10, { repairAuthor: "someone-else" });
    await stranger.verify();
    await stranger.sync();
    expect(missing("to the cloud")).toHaveLength(1);
    const engine = w.start(10, { repairAuthor: "L" });
    await engine.verify();
    await engine.sync();
    expect(missing("to the cloud")).toEqual([]);
  });
});
