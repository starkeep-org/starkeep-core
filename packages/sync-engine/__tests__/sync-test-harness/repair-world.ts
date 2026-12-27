/** One device and the cloud, for the tests of a repair in either direction. */
import { expect } from "vitest";
import {
  createDataRecord,
  generateId,
  serializeHLC,
  type HLCTimestamp,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { SyncRefusedError } from "../../src/errors.js";
import { createSyncEngine } from "../../src/sync-engine.js";
import { createInProcessSyncTransport } from "../../src/transports/in-process-transport.js";
import {
  createMemoryUploadQueueStore,
  type UploadQueueStore,
} from "../../src/upload-queue-store.js";
import type {
  SyncEngineOptions,
  SyncExchangeRequest,
  SyncExchangeResponse,
  SyncStateStore,
  SyncTransport,
} from "../../src/types.js";
import type { FailingObjectStorageAdapter } from "./failure-injection.js";
import { createMemorySyncStateStore } from "./memory-sync-state.js";
import { answerOfOlderCloud } from "./older-cloud.js";
import { FILE_RECORDS_TABLE } from "./mock-app-source.js";
import { buildSide } from "./side.js";
import { uploadAfterRound, uploaderClockFor } from "./uploader-clock.js";

export type Side = Awaited<ReturnType<typeof buildSide>>;
export type Channel = "app" | "drive";

export const APP_ID = "photos";
export const PAGE = 10;
/** Rounds one sync may take before the test calls the repair endless. */
export const ROUND_LIMIT = 40;

/** What the network does to one exchange. */
export type Fault = "none" | "refused" | "answer-lost";

/** One device and the cloud on one channel, with what crossed the wire. */
export async function world(
  channel: Channel,
  {
    stepMs = 1,
    uploadQueue = createMemoryUploadQueueStore(),
    syncState = createMemorySyncStateStore(),
  }: {
    /** The time that passes with each reading of a clock. */
    stepMs?: number;
    uploadQueue?: UploadQueueStore;
    syncState?: SyncStateStore;
  } = {},
) {
  let t = 0;
  const wallClock = () => (t += stepMs);
  const local = await buildSide({ role: "local", nodeId: "L", wallClock, appId: APP_ID });
  const cloud = await buildSide({ role: "cloud", nodeId: "C", wallClock, appId: APP_ID });
  const wire = {
    exchanges: 0,
    /** Every row sent, by its identity and version. */
    sent: [] as string[],
    /** How many rows the cloud's answers held. */
    received: 0,
    fault: (_exchange: number): Fault => "none",
    /** Whether the cloud answers 503 to a push. */
    busy: (_push: SyncExchangeRequest): boolean => false,
    /** Whether the cloud's rules refuse a push. */
    refuses: (_push: SyncExchangeRequest): boolean => false,
    /** Whether the cloud runs a version that keeps newer versions to itself. */
    olderCloud: false,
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
      if (wire.busy(request)) throw new Error("/sync/exchange failed: 503");
      if (wire.refuses(request)) {
        throw new SyncRefusedError("/sync/exchange failed: 403 Forbidden");
      }
      for (const r of request.records ?? []) wire.sent.push(`${r.id}@${serializeHLC(r.updatedAt)}`);
      for (const l of request.labels ?? []) {
        wire.sent.push(`${l.recordId}/${l.key}@${serializeHLC(l.updatedAt)}`);
      }
      for (const e of request.appSyncableRows ?? []) {
        wire.sent.push(`${e.table}/${String(e.row?.["id"])}@${serializeHLC(e.timestamp)}`);
      }
      const answer = await inner.exchange(request).catch((err: Error) => {
        // The cloud's own answer to a fault in its code or its database.
        throw new SyncRefusedError(`/sync/exchange failed: 500 ${err.message}`);
      });
      const response = wire.olderCloud ? answerOfOlderCloud(request, answer) : answer;
      wire.received +=
        response.records.length +
        (response.labels?.length ?? 0) +
        (response.appSyncableRows?.length ?? 0);
      if (fault === "answer-lost") throw new Error("/sync/exchange failed: 503");
      return response;
    },
  } as SyncTransport;

  /** A new engine over the same stores, as after a restart or an update. */
  const start = (maxItems = PAGE, options: Partial<SyncEngineOptions> = {}) =>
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
      ...options,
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
    uploadQueue,
    wire,
    transport,
    start,
    appRow,
    appFile,
    record,
    missingInCloud,
    floors,
  };
}

export type World = Awaited<ReturnType<typeof world>>;

export function loseRecord(side: Side, id: StarkeepId): void {
  (side.db as unknown as { store: Map<string, unknown> }).store.delete(id);
}

/** Sends the device's rows and files, so that the cloud and the device agree. */
export async function settle(w: World, engine = w.start()): Promise<void> {
  await engine.sync();
  await uploadAfterRound(engine, uploaderClockFor(w.local));
  await engine.sync();
  expect(await w.missingInCloud()).toEqual([]);
  w.wire.sent.length = 0;
}

/** How many of the rows crossed the wire more than once. */
export function sentTwice(w: World): number {
  return w.wire.sent.length - new Set(w.wire.sent).size;
}
