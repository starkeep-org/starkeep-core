/**
 * A repair towards the cloud covers every missing row, and then ends.
 *
 * The repair floor is the only record that a hole exists under the cloud's
 * watermark, so a floor that retires early loses the row for good. A floor that
 * never retires is the opposite fault: the device ships the same rows again in
 * every later sync. The floor therefore follows the rows alone. The files of
 * the range belong to the uploader, which works from the cloud's own bytes
 * watermark, and most channels have authors that no such watermark ever names:
 * an app's plain rows, or the labels a device put on another device's photos.
 */
import { describe, expect, it } from "vitest";
import {
  compareHLC,
  createDataRecord,
  generateId,
  serializeHLC,
  type HLCTimestamp,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { createSyncEngine } from "../src/sync-engine.js";
import { createInProcessSyncTransport } from "../src/transports/in-process-transport.js";
import { createMemoryUploadQueueStore } from "../src/upload-queue-store.js";
import type { SyncExchangeRequest, SyncExchangeResponse, SyncTransport } from "../src/types.js";
import type { FailingObjectStorageAdapter } from "./sync-test-harness/failure-injection.js";
import { createMemorySyncStateStore } from "./sync-test-harness/memory-sync-state.js";
import { FILE_RECORDS_TABLE } from "./sync-test-harness/mock-app-source.js";
import { buildSide } from "./sync-test-harness/side.js";
import { uploadAfterRound, uploaderClockFor } from "./sync-test-harness/uploader-clock.js";

type Side = Awaited<ReturnType<typeof buildSide>>;
type Channel = "app" | "drive";

const APP_ID = "photos";
const PAGE = 10;
/** Rounds one sync may take before the test calls the repair endless. */
const ROUND_LIMIT = 40;

/** What the network does to one exchange. */
type Fault = "none" | "refused" | "answer-lost";

/** One device and the cloud on one channel, with what crossed the wire. */
async function world(channel: Channel) {
  let t = 0;
  const wallClock = () => t++;
  const local = await buildSide({ role: "local", nodeId: "L", wallClock, appId: APP_ID });
  const cloud = await buildSide({ role: "cloud", nodeId: "C", wallClock, appId: APP_ID });
  const syncState = createMemorySyncStateStore();
  const uploadQueue = createMemoryUploadQueueStore();
  const wire = {
    exchanges: 0,
    /** Every row sent, by its identity and version. */
    sent: [] as string[],
    fault: (_exchange: number): Fault => "none",
  };
  const inner = createInProcessSyncTransport({
    databaseAdapter: cloud.db,
    clock: cloud.clock,
    objectStorage: cloud.storage,
    syncCommonRecords: channel === "drive",
    ...(channel === "app"
      ? { appSyncableSource: { namespaces: cloud.namespaces, applier: cloud.applier } }
      : {}),
  });
  const transport: SyncTransport = {
    async exchange(request: SyncExchangeRequest): Promise<SyncExchangeResponse> {
      wire.exchanges += 1;
      const fault = wire.fault(wire.exchanges);
      if (fault === "refused") throw new Error("/sync/exchange failed: 503");
      for (const r of request.records ?? []) wire.sent.push(`${r.id}@${serializeHLC(r.updatedAt)}`);
      for (const l of request.labels ?? []) {
        wire.sent.push(`${l.recordId}/${l.key}@${serializeHLC(l.updatedAt)}`);
      }
      for (const e of request.appSyncableRows ?? []) {
        wire.sent.push(`${e.table}/${String(e.row?.["id"])}@${serializeHLC(e.timestamp)}`);
      }
      const response = await inner.exchange(request);
      if (fault === "answer-lost") throw new Error("/sync/exchange failed: 503");
      return response;
    },
  } as SyncTransport;

  /** A new engine over the same stores, as after a restart or an update. */
  const start = (maxItems = PAGE) =>
    createSyncEngine({
      localDatabaseAdapter: local.db,
      localObjectStorage: local.storage,
      remoteObjectStorage: cloud.storage,
      transport,
      clock: local.clock,
      syncState,
      uploadQueue,
      syncCommonRecords: channel === "drive",
      uploaderTimers: uploaderClockFor(local),
      maxItems,
      ...(channel === "app"
        ? { appSyncableSource: { namespaces: local.namespaces, applier: local.applier } }
        : {}),
    });

  async function appRow(): Promise<string> {
    const id = generateId();
    const ts = local.clock.now();
    await local.applier.apply({
      appId: APP_ID,
      table: "test_rows",
      op: "insert",
      where: { id },
      row: { id, value: "v", updated_at: serializeHLC(ts), deleted_at: null },
      timestamp: ts,
    });
    return `${APP_ID}::test_rows::${id}`;
  }

  /** The entry of an app's file, with the file on the device. */
  async function appFile(): Promise<{ row: string; key: string }> {
    const id = generateId();
    const ts = local.clock.now();
    const key = `apps/${APP_ID}/syncable/${id}`;
    await local.storage.put(key, new Uint8Array(8));
    await local.applier.apply({
      appId: APP_ID,
      table: FILE_RECORDS_TABLE,
      op: "insert",
      where: { id },
      row: {
        id,
        object_storage_key: key,
        content_hash: `sha256:${id}`,
        size_bytes: 8,
        mime_type: "image/jpeg",
        updated_at: serializeHLC(ts),
        deleted_at: null,
      },
      timestamp: ts,
    });
    return { row: `${APP_ID}::${FILE_RECORDS_TABLE}::${id}`, key };
  }

  async function record(hlc?: HLCTimestamp, withFile = false): Promise<StarkeepId> {
    const id = generateId() as StarkeepId;
    const key = withFile ? `common-data/image/${id}` : "";
    if (withFile) await local.storage.put(key, new Uint8Array(8));
    const base = createDataRecord(
      {
        type: "image/jpeg",
        originAppId: APP_ID,
        contentHash: `sha256:${id}`,
        objectStorageKey: key,
        mimeType: "image/jpeg",
        sizeBytes: withFile ? 8 : 0,
      },
      local.clock,
    );
    await local.db.put({ ...base, id, ...(hlc ? { updatedAt: hlc, createdAt: hlc } : {}) });
    return id;
  }

  /** The rows of the device that the cloud lacks. Empty when the repair covered all. */
  async function missingInCloud(): Promise<string[]> {
    if (channel === "app") {
      return [...local.appRows.keys()].filter((key) => !cloud.appRows.has(key));
    }
    const ids = (await local.db.query({})).records.map((r) => r.id);
    const missing: string[] = [];
    for (const id of ids) if ((await cloud.db.get(id)) === null) missing.push(id);
    const here = await local.db.getLabelsByRecordIds(ids);
    const there = await cloud.db.getLabelsByRecordIds(ids);
    for (const [id, labels] of here) {
      for (const label of labels) {
        if (!(there.get(id) ?? []).some((l) => l.key === label.key)) {
          missing.push(`${id}/${label.key}`);
        }
      }
    }
    return missing;
  }

  const floors = async () => Object.keys(await syncState.getRepairFloors());

  return {
    local,
    cloud,
    /** Upload failures, on the cloud's file storage. */
    failures: cloud.storage as FailingObjectStorageAdapter,
    syncState,
    wire,
    start,
    appRow,
    appFile,
    record,
    missingInCloud,
    floors,
  };
}

type World = Awaited<ReturnType<typeof world>>;

function loseRecord(side: Side, id: StarkeepId): void {
  (side.db as unknown as { store: Map<string, unknown> }).store.delete(id);
}

/** Sends the device's rows and files, so that the cloud and the device agree. */
async function settle(w: World, engine = w.start()): Promise<void> {
  await engine.sync();
  await uploadAfterRound(engine, uploaderClockFor(w.local));
  await engine.sync();
  expect(await w.missingInCloud()).toEqual([]);
  w.wire.sent.length = 0;
}

/** How many of the rows crossed the wire more than once. */
function sentTwice(w: World): number {
  return w.wire.sent.length - new Set(w.wire.sent).size;
}

/** One sync that must finish, send every row at most once, and leave nothing for the next. */
async function expectRepairEnds(w: World, engine = w.start()): Promise<void> {
  w.wire.sent.length = 0;
  const repair = await engine.sync({ maxRounds: ROUND_LIMIT });
  expect(repair.complete, "the sync finished").toBe(true);
  expect(await w.missingInCloud(), "rows the cloud still lacks").toEqual([]);
  expect(sentTwice(w), "rows sent twice").toBe(0);
  expect(await w.floors(), "repairs left over").toEqual([]);

  w.wire.sent.length = 0;
  const next = await engine.sync({ maxRounds: ROUND_LIMIT });
  expect(next.rounds, "rounds of the next sync").toBe(1);
  expect(w.wire.sent, "rows of the next sync").toEqual([]);
}

/** Seeds plain app rows, and takes one row in each page from the cloud. */
async function appWithHoles(w: World, rows: number): Promise<string[]> {
  const keys: string[] = [];
  for (let i = 0; i < rows; i += 1) keys.push(await w.appRow());
  await settle(w);
  const lost = keys.filter((_, i) => i % PAGE === 1);
  for (const key of lost) w.cloud.appRows.delete(key);
  return lost;
}

describe("a repair towards the cloud ends", () => {
  it("on the channel of an app that declares files and stored none", async () => {
    const w = await world("app");
    await appWithHoles(w, 8);
    const engine = w.start();
    expect((await engine.verify()).divergentBuckets).toBe(1);
    await expectRepairEnds(w, engine);
  });

  it("when it needs three pages", async () => {
    const w = await world("app");
    expect(await appWithHoles(w, 25)).toHaveLength(3);
    const engine = w.start();
    await engine.verify();
    await expectRepairEnds(w, engine);
  });

  it.each(["first", "last"] as const)("when the app's only file came %s", async (when) => {
    // The cloud's bytes watermark names an author only up to the last row that
    // carries a file, so the rows after it lie above that watermark for good.
    const w = await world("app");
    if (when === "first") await w.appFile();
    const keys: string[] = [];
    for (let i = 0; i < 25; i += 1) keys.push(await w.appRow());
    if (when === "last") await w.appFile();
    await settle(w);
    w.cloud.appRows.delete(keys[1]!);
    const engine = w.start();
    await engine.verify();
    await expectRepairEnds(w, engine);
  });

  it("on Drive's channel of a device that wrote only labels", async () => {
    const w = await world("drive");
    const ids: StarkeepId[] = [];
    // Another device's photos, so this device is the author of labels alone.
    for (let i = 0; i < 25; i += 1) {
      ids.push(await w.record({ wallTime: i + 1, counter: 0, nodeId: "other-device" }));
    }
    for (const recordId of ids) {
      await w.local.db.upsertLabels([
        {
          recordId,
          appId: APP_ID,
          key: "faces",
          value: "mine",
          recordType: "image/jpeg",
          hlc: w.local.clock.now(),
        },
      ]);
    }
    await settle(w);
    const labels = (w.cloud.db as unknown as { labels: Map<string, { recordId: string }> }).labels;
    for (const [key, label] of labels) if (label.recordId === ids[1]) labels.delete(key);
    expect(await w.missingInCloud()).toEqual([`${ids[1]}/faces`]);

    const engine = w.start();
    expect((await engine.verify()).divergentBuckets).toBe(1);
    await expectRepairEnds(w, engine);
  });

  it("beside a device that writes a row in every round", async () => {
    const w = await world("app");
    await appWithHoles(w, 25);
    const engine = w.start();
    await engine.verify();
    w.wire.sent.length = 0;
    let writes = 0;
    const repair = await engine.sync({
      maxRounds: ROUND_LIMIT,
      onRound: () => {
        if (writes >= 12) return;
        writes += 1;
        void w.appRow();
      },
    });
    expect(repair.complete).toBe(true);
    await engine.sync({ maxRounds: ROUND_LIMIT });
    expect(await w.missingInCloud()).toEqual([]);
    expect(sentTwice(w)).toBe(0);
    expect(await w.floors()).toEqual([]);
  });

  it("on the first sync after an update, for a repair that an older version left behind", async () => {
    // An older version kept the floor below the first lost row and sent the
    // first page again in every round.
    const w = await world("app");
    await appWithHoles(w, 25);
    await w.syncState.setRepairFloors({ L: { wallTime: 0, counter: 0, nodeId: "L" } });
    await expectRepairEnds(w);
  });
});

/** Raise it for a longer search. 20,000 take about 40 seconds. */
const SEEDS = Number(process.env.REPAIR_SEEDS ?? 200);

/** One repair among random faults. Answers what went wrong, or nothing. */
async function randomRepair(seed: number): Promise<string[]> {
  let state = Math.imul(seed, 0x9e3779b1);
  const chance = (p: number): boolean => {
    state = (Math.imul(state ^ (state >>> 15), 0x85ebca6b) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32 < p;
  };
  const channel: Channel = chance(0.5) ? "app" : "drive";
  const w = await world(channel);
  const page = chance(0.5) ? 3 : PAGE;
  const files = chance(0.3) ? 0 : 0.4;
  const write = async (): Promise<void> => {
    if (channel === "drive") await w.record(undefined, chance(files));
    else if (chance(files)) await w.appFile();
    else await w.appRow();
  };
  let slow = chance(0.5);
  w.failures.installRule({
    matches: () => slow && chance(0.5),
    recov: "persistent",
    label: "slow",
  });
  const rows = chance(0.5) ? 7 : 28;
  for (let i = 0; i < rows; i += 1) await write();
  let engine = w.start(page);
  await settle(w, engine);
  const filesLacking = async (): Promise<string[]> => {
    const lacking: string[] = [];
    for (const key of (await w.local.storage.list("", { limit: 1000 })).keys) {
      if (!(await w.cloud.storage.has(key))) lacking.push(key);
    }
    return lacking;
  };

  const held: Map<string, unknown> =
    channel === "app"
      ? w.cloud.appRows
      : (w.cloud.db as unknown as { store: Map<string, unknown> }).store;
  for (const [key, row] of [...held]) {
    if (!chance(0.2)) continue;
    held.delete(key);
    const fields = row as { object_storage_key?: string; objectStorageKey?: string };
    const file = fields.object_storage_key ?? fields.objectStorageKey;
    if (file && chance(0.5)) await w.cloud.storage.delete(file);
  }
  await engine.verify();

  for (let step = 0; step < 6; step += 1) {
    w.wire.fault = () => (chance(0.15) ? "refused" : chance(0.15) ? "answer-lost" : "none");
    const signal = { aborted: false };
    await engine
      .sync({
        maxRounds: ROUND_LIMIT,
        signal,
        onRound: () => {
          signal.aborted = chance(0.2);
          if (chance(0.2)) void write();
        },
      })
      .catch((err: Error) => expect(err.message).toContain("503"));
    if (chance(0.3)) await uploadAfterRound(engine, uploaderClockFor(w.local));
    if (chance(0.3)) engine = w.start(page);
  }

  w.wire.fault = () => "none";
  slow = false;
  const problems: string[] = [];
  const healed = await engine.sync({ maxRounds: ROUND_LIMIT });
  if (!healed.complete) problems.push("the repair did not end");
  if ((await w.missingInCloud()).length > 0) problems.push("a row is missing");
  if ((await w.floors()).length > 0) problems.push("the repair is still armed");
  w.wire.sent.length = 0;
  await engine.sync({ maxRounds: ROUND_LIMIT });
  if (w.wire.sent.length > 0) problems.push("a later sync sent rows again");
  for (let i = 0; i < 4; i += 1) {
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    await engine.sync({ maxRounds: ROUND_LIMIT });
  }
  if ((await filesLacking()).length > 0) problems.push("a file is missing");
  return problems;
}

describe("a repair towards the cloud covers every missing row", () => {
  // Rounds of the repair's sync: a pull, three pages. The faults hit each one.
  const exchanges = [1, 2, 3, 4];

  it.each(exchanges)("when the device stops after round %i", async (stopAfter) => {
    const w = await world("app");
    await appWithHoles(w, 25);
    const engine = w.start();
    await engine.verify();
    const signal = { aborted: false };
    await engine.sync({
      maxRounds: ROUND_LIMIT,
      signal,
      onRound: (_result, round) => {
        if (round === stopAfter) signal.aborted = true;
      },
    });
    const shipped = w.wire.sent.length;
    const restarted = w.start();
    await restarted.sync({ maxRounds: ROUND_LIMIT });
    expect(await w.missingInCloud()).toEqual([]);
    expect(await w.floors()).toEqual([]);
    expect(sentTwice(w), `after ${shipped} rows before the stop`).toBe(0);
  });

  it.each(
    (["refused", "answer-lost"] as const).flatMap((fault) =>
      exchanges.map((exchange) => ({ fault, exchange })),
    ),
  )("when exchange $exchange fails with a 503 ($fault)", async ({ fault, exchange }) => {
    const w = await world("app");
    await appWithHoles(w, 25);
    const engine = w.start();
    await engine.verify();
    w.wire.exchanges = 0;
    w.wire.fault = (n) => (n === exchange ? fault : "none");
    await expect(engine.sync({ maxRounds: ROUND_LIMIT })).rejects.toThrow("503");
    expect(await w.floors(), "the repair is still owed").toEqual(["L"]);

    await engine.sync({ maxRounds: ROUND_LIMIT });
    expect(await w.missingInCloud()).toEqual([]);
    expect(await w.floors()).toEqual([]);
    // Only the page whose answer was lost goes twice.
    expect(sentTwice(w)).toBeLessThanOrEqual(PAGE);
  });

  it("when the cloud fails to store one of the lost rows", async () => {
    const w = await world("app");
    const lost = await appWithHoles(w, 25);
    const engine = w.start();
    await engine.verify();
    const apply = w.cloud.applier.apply.bind(w.cloud.applier);
    let failing = true;
    w.cloud.applier.apply = async (entry) => {
      if (failing && lost[1]!.endsWith(String(entry.row?.["id"]))) throw new Error("no storage");
      return apply(entry);
    };
    const refused = await engine.sync({ maxRounds: ROUND_LIMIT });
    expect(refused.complete).toBe(false);
    expect(await w.floors(), "the repair is still owed").toEqual(["L"]);

    failing = false;
    await expectRepairEnds(w, w.start());
  });

  it("while a file below the lost rows is still owed, and the file arrives later", async () => {
    // A long upload must not hold the repair open: the device would send the
    // same rows again in every sync until the file lands. The cloud's bytes
    // watermark keeps the file owed without the floor.
    const w = await world("app");
    w.failures.installRule({ matches: () => true, recov: "persistent", label: "slow" });
    const file = await w.appFile();
    const keys: string[] = [];
    for (let i = 0; i < 25; i += 1) keys.push(await w.appRow());
    const last = await w.appFile();
    const engine = w.start();
    await settle(w, engine);
    for (const key of [keys[1]!, keys[12]!, last.row]) w.cloud.appRows.delete(key);

    await engine.verify();
    await expectRepairEnds(w, engine);

    w.failures.clearRules();
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    await engine.sync();
    expect(await w.cloud.storage.has(file.key)).toBe(true);
    expect(await w.cloud.storage.has(last.key)).toBe(true);
  });

  it("when the cloud lost a photo's row and file, over several pages", async () => {
    const w = await world("drive");
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 25; i += 1) ids.push(await w.record(undefined, true));
    const engine = w.start();
    await settle(w, engine);
    const keys: string[] = [];
    for (const i of [1, 12, 23]) {
      const record = (await w.local.db.get(ids[i]!))!;
      loseRecord(w.cloud, record.id);
      await w.cloud.storage.delete(record.objectStorageKey);
      keys.push(record.objectStorageKey);
    }
    await engine.verify();
    await expectRepairEnds(w, engine);
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    for (const key of keys) expect(await w.cloud.storage.has(key), key).toBe(true);
  });

  it("beside stops, 503 answers, failing uploads, writes and restarts in any order", async () => {
    const failed: Record<string, number[]> = {};
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      for (const problem of new Set(await randomRepair(seed))) (failed[problem] ??= []).push(seed);
    }
    expect(failed).toEqual({});
  });
});

/**
 * The cloud lost a photo's row and its file below both of its watermarks. The
 * row lands again, and the cloud's bytes watermark stays above it, so nothing in
 * the cloud's own answers says that the file is owed.
 */
describe("the files of a repair towards the cloud", () => {
  /** Photos in the cloud, some lost with their files, and a check that found it. */
  async function lostPhotos(count: number, lose: number[]) {
    const w = await world("drive");
    const ids: StarkeepId[] = [];
    for (let i = 0; i < count; i += 1) ids.push(await w.record(undefined, true));
    const engine = w.start();
    await settle(w, engine);
    const keys: string[] = [];
    for (const i of lose) {
      const record = (await w.local.db.get(ids[i]!))!;
      loseRecord(w.cloud, record.id);
      await w.cloud.storage.delete(record.objectStorageKey);
      keys.push(record.objectStorageKey);
    }
    const lowest = (await w.local.db.get(ids[lose[0]!]!))!.updatedAt;
    const mark = (await w.syncState.getPeerByteWatermarks())!["L"]!;
    expect(compareHLC(mark, lowest), "the bytes watermark is above the loss").toBeGreaterThan(0);
    await engine.verify();
    expect(await w.floors()).toEqual(["L"]);
    return { w, engine, ids, keys };
  }

  const stored = async (w: World, keys: string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const key of keys) if (await w.cloud.storage.has(key)) out.push(key);
    return out;
  };

  it("arrive when an upload fails once", async () => {
    const { w, engine, keys } = await lostPhotos(8, [2]);
    w.failures.installRule({
      matches: (key) => key === keys[0],
      recov: "transient",
      label: "once",
    });
    await expectRepairEnds(w, engine);
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    expect(await stored(w, keys)).toEqual([]);
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    expect(await stored(w, keys)).toEqual(keys);
  });

  it("arrive when an upload fails for a long time, and the rows go once", async () => {
    const { w, engine, keys } = await lostPhotos(8, [2]);
    w.failures.installRule({ matches: () => true, recov: "persistent", label: "long" });
    await expectRepairEnds(w, engine);
    for (let i = 0; i < 10; i += 1) {
      await uploadAfterRound(engine, uploaderClockFor(w.local));
      await engine.sync();
    }
    expect(w.wire.sent).toEqual([]);
    expect(await stored(w, keys)).toEqual([]);

    w.failures.clearRules();
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    expect(await stored(w, keys)).toEqual(keys);
  });

  it("arrive when the device stops after the row", async () => {
    const { w, engine, keys } = await lostPhotos(8, [2]);
    const signal = { aborted: false };
    await engine.sync({
      signal,
      onRound: (result) => {
        if (result.shipped > 0) signal.aborted = true;
      },
    });
    expect(await w.missingInCloud()).toEqual([]);
    expect(await stored(w, keys)).toEqual([]);

    const restarted = w.start();
    w.wire.sent.length = 0;
    await restarted.sync();
    expect(w.wire.sent).toEqual([]);
    await uploadAfterRound(restarted, uploaderClockFor(w.local));
    expect(await stored(w, keys)).toEqual(keys);
  });

  it("arrive when the repair spans three pages and a file of the first page fails", async () => {
    const { w, engine, keys } = await lostPhotos(25, [1, 12, 23]);
    w.failures.installRule({
      matches: (key) => key === keys[0],
      recov: "persistent",
      label: "first page",
    });
    await expectRepairEnds(w, engine);
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    expect(await stored(w, keys)).toEqual(keys.slice(1));

    w.failures.clearRules();
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    expect(await stored(w, keys)).toEqual(keys);
    w.wire.sent.length = 0;
    await engine.sync();
    expect(w.wire.sent).toEqual([]);
  });

  /**
   * An older photo still uploads at the check, so the cloud's bytes watermark is
   * below the lost photo. It passes the lost photo's place once the older file
   * is in, unless the lost row is back by then.
   */
  async function olderStillUploading() {
    const w = await world("drive");
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 25; i += 1) ids.push(await w.record(undefined, true));
    const older = (await w.local.db.get(ids[0]!))!.objectStorageKey;
    w.failures.installRule({ matches: (key) => key === older, recov: "persistent", label: "old" });
    const engine = w.start();
    await settle(w, engine);
    const lost: string[] = [];
    for (const i of [3, 14]) {
      const record = (await w.local.db.get(ids[i]!))!;
      loseRecord(w.cloud, record.id);
      await w.cloud.storage.delete(record.objectStorageKey);
      lost.push(record.objectStorageKey);
    }
    expect((await w.syncState.getPeerByteWatermarks())!["L"]).toBeUndefined();
    const olderLands = async (): Promise<void> => {
      w.failures.clearRules();
      await w.cloud.storage.put(older, new Uint8Array(8));
    };
    /** Rounds and uploads until nothing moves; every file must be in the cloud. */
    const finish = async (last: ReturnType<World["start"]>): Promise<void> => {
      for (let i = 0; i < 3; i += 1) {
        await last.sync({ maxRounds: ROUND_LIMIT });
        await uploadAfterRound(last, uploaderClockFor(w.local));
      }
      expect(await w.missingInCloud()).toEqual([]);
      expect(await stored(w, [older, ...lost])).toEqual([older, ...lost]);
      expect(await w.floors()).toEqual([]);
    };
    return { w, engine, lost, olderLands, finish };
  }

  it("arrive when an older upload finishes before the repair", async () => {
    const { engine, olderLands, finish } = await olderStillUploading();
    await engine.verify();
    await olderLands();
    await finish(engine);
  });

  it("arrive when an older upload finishes during the repair", async () => {
    const { engine, olderLands, finish } = await olderStillUploading();
    await engine.verify();
    let round = 0;
    await engine.sync({
      maxRounds: ROUND_LIMIT,
      onRound: () => {
        round += 1;
        if (round === 2) void olderLands();
      },
    });
    await finish(engine);
  });

  it("arrive when an older upload finishes after the repair", async () => {
    const { engine, olderLands, finish } = await olderStillUploading();
    await engine.verify();
    await engine.sync({ maxRounds: ROUND_LIMIT });
    await olderLands();
    await finish(engine);
  });

  it("arrive when the device stops right after the check, or holds an older version's repair", async () => {
    const { w, engine, olderLands, finish } = await olderStillUploading();
    await engine.verify();
    await olderLands();
    await finish(w.start());
  });

  it("arrive together when an older version's repair stopped after the cloud named no row of the device", async () => {
    // The cloud lost every photo while the first still uploaded. The first
    // answer after the check then names no position for the device.
    const w = await world("drive");
    const keys: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const id = await w.record(undefined, true);
      keys.push((await w.local.db.get(id))!.objectStorageKey);
    }
    w.failures.installRule({
      matches: (key) => key === keys[0],
      recov: "persistent",
      label: "old",
    });
    const engine = w.start();
    await settle(w, engine);
    for (const { id } of (await w.local.db.query({})).records) loseRecord(w.cloud, id);
    for (const key of keys) await w.cloud.storage.delete(key);
    const signal = { aborted: false };
    await engine.sync({ signal, onRound: () => void (signal.aborted = true) });
    expect(await w.syncState.getPeerWatermarks()).toEqual({});
    await w.syncState.setRepairFloors({ L: { wallTime: 0, counter: 0, nodeId: "L" } });

    w.failures.clearRules();
    const updated = w.start();
    await updated.sync({ maxRounds: ROUND_LIMIT });
    await uploadAfterRound(updated, uploaderClockFor(w.local));
    expect(await stored(w, keys)).toEqual(keys);
  });

  it("arrive when a second check runs during the repair", async () => {
    const { w, engine, olderLands, finish } = await olderStillUploading();
    await engine.verify();
    await olderLands();
    const signal = { aborted: false };
    await engine.sync({
      maxRounds: ROUND_LIMIT,
      signal,
      onRound: (_result, round) => {
        if (round === 2) signal.aborted = true;
      },
    });
    const before = await w.syncState.getRepairFloors();
    expect((await engine.verify()).divergentBuckets, "the repair is still on its way").toBe(0);
    expect(await w.syncState.getRepairFloors()).toEqual(before);
    await finish(engine);
  });

  it("arrive when the cloud loses another photo between the check and the next sync", async () => {
    // The repair sends every row above its start, so the second photo's row
    // comes back too, and no later check finds it missing.
    const { w, engine, ids, keys } = await lostPhotos(25, [3]);
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    const later = (await w.local.db.get(ids[12]!))!;
    loseRecord(w.cloud, later.id);
    await w.cloud.storage.delete(later.objectStorageKey);

    for (let i = 0; i < 2; i += 1) {
      await engine.sync({ maxRounds: ROUND_LIMIT });
      await uploadAfterRound(engine, uploaderClockFor(w.local));
    }
    expect(await w.missingInCloud()).toEqual([]);
    const all = [...keys, later.objectStorageKey];
    expect(await stored(w, all)).toEqual(all);
  });

  it.each([
    { after: "the check", refused: false },
    { after: "a sync that the cloud answered with 503", refused: true },
  ])("are asked about once when the uploader works after $after", async ({ refused }) => {
    const { w, engine, keys } = await lostPhotos(25, [12]);
    const asked: string[] = [];
    const has = w.cloud.storage.has.bind(w.cloud.storage);
    w.cloud.storage.has = async (key) => {
      asked.push(key);
      return has(key);
    };
    if (refused) {
      w.wire.fault = () => "refused";
      await expect(engine.sync()).rejects.toThrow("503");
      w.wire.fault = () => "none";
    }
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    const { rounds } = await engine.sync({ maxRounds: ROUND_LIMIT });
    await uploadAfterRound(engine, uploaderClockFor(w.local));
    expect(new Set(asked).size).toBe(25);
    // After each round, the uploader asks once more about the first file above
    // the cloud's bytes watermark, which the repair lowers to its own place.
    expect(asked.length).toBeLessThanOrEqual(25 + rounds);
    expect(await stored(w, keys)).toEqual(keys);
  });

  it("go once, and no file that the cloud holds goes again", async () => {
    const { w, engine, lost, olderLands, finish } = await olderStillUploading();
    await engine.verify();
    await olderLands();
    const puts: string[] = [];
    const put = w.cloud.storage.putStream.bind(w.cloud.storage);
    w.cloud.storage.putStream = async (key, ...rest) => {
      puts.push(key);
      return put(key, ...rest);
    };
    await finish(engine);
    expect(puts.sort()).toEqual([...lost].sort());
  });
});
