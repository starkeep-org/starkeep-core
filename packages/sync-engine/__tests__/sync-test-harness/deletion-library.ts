import { createDataRecord, type DataRecord, type StarkeepId } from "@starkeep/protocol-primitives";
import {
  changeLiveRecord,
  deleteRecordMetadata,
  restoreRecordMetadata,
  type RecordFacts,
} from "@starkeep/storage-adapter";
import { createSyncEngine } from "../../src/sync-engine.js";
import {
  createInProcessSyncTransport,
  type InProcessTransportOptions,
} from "../../src/transports/in-process-transport.js";
import type { SyncTransport } from "../../src/types.js";
import { createMemorySyncStateStore } from "./memory-sync-state.js";
import { dropLiveSince, oldCloudTransport, oldDevice } from "./newest-wins-peers.js";
import { buildSide } from "./side.js";
import { createTestUploaderClock, uploadAfterRound } from "./uploader-clock.js";
import type { Side } from "./types.js";

/** One device of a {@link library}. */
export interface Device {
  readonly side: Side;
  /** One round; answers how many records it sent. */
  readonly round: () => Promise<number>;
}
export type Version = "new" | "old";

/** A cloud and devices that sync in memory, on clocks that share one counter. */
export async function library(
  devices: readonly Version[] = ["new", "new"],
  options: {
    cloud?: Version;
    maxItems?: number;
    skews?: readonly number[];
    /** Send the files too, after each round. */
    files?: boolean;
  } & Pick<InProcessTransportOptions, "keepLiveOnTombstone"> = {},
) {
  let time = 0;
  const clockOf = (skew: number) => () => (time += 1_000) + skew;
  const cloud = await buildSide({
    role: "cloud",
    nodeId: "cloud",
    wallClock: clockOf(0),
    appId: "photos",
  });
  if (options.cloud === "old") dropLiveSince(cloud);
  const transport: SyncTransport =
    options.cloud === "old"
      ? oldCloudTransport(cloud)
      : createInProcessSyncTransport({
          databaseAdapter: cloud.db,
          clock: cloud.clock,
          objectStorage: cloud.storage,
          ...(options.keepLiveOnTombstone
            ? { keepLiveOnTombstone: options.keepLiveOnTombstone }
            : {}),
        });
  const built: Device[] = [];
  for (const [i, version] of devices.entries()) {
    const nodeId = ["laptop", "desktop", "phone"][i]!;
    const side = await buildSide({
      role: "local",
      nodeId,
      wallClock: clockOf(options.skews?.[i] ?? 0),
      appId: "photos",
    });
    if (version === "old") {
      dropLiveSince(side);
      built.push({ side, round: oldDevice(side, transport) });
      continue;
    }
    let sent = 0;
    const uploaderClock = createTestUploaderClock();
    const engine = createSyncEngine({
      localDatabaseAdapter: side.db,
      localObjectStorage: side.storage,
      remoteObjectStorage: cloud.storage,
      transport: {
        ...transport,
        exchange: (request) => {
          sent += request.records?.length ?? 0;
          return transport.exchange(request);
        },
      },
      clock: side.clock,
      syncState: createMemorySyncStateStore(),
      uploaderTimers: uploaderClock,
      ...(options.maxItems ? { maxItems: options.maxItems } : {}),
    });
    built.push({
      side,
      round: async () => {
        sent = 0;
        await engine.exchange();
        if (options.files) await uploadAfterRound(engine, uploaderClock);
        return sent;
      },
    });
  }
  return { cloud, devices: built };
}

/** Four rounds of each device, in this order. */
export const sync = async (...devices: Device[]) => {
  for (let i = 0; i < 4; i += 1) for (const d of devices) await d.round();
};
/** Records sent in a full pass after everything settled. */
export async function sentWhenSettled(devices: readonly Device[]): Promise<number> {
  await sync(...devices);
  let sent = 0;
  for (const d of devices) sent += await d.round();
  return sent;
}

let files = 0;
const PHOTO = "ab".repeat(32);
/** Blobless, so the tests are about rows and not transfers. */
export const BLOBLESS = {
  type: "image/jpeg",
  originAppId: "photos",
  objectStorageKey: "",
  mimeType: "image/jpeg",
  sizeBytes: 0,
};
export async function add(side: Side, over: Partial<Parameters<typeof createDataRecord>[0]> = {}) {
  const record = createDataRecord(
    { ...BLOBLESS, contentHash: PHOTO, originalFilename: "doomed.jpg", ...over },
    side.clock,
  );
  await side.db.put(record);
  return record;
}
export const addAnother = (side: Side) =>
  add(side, { contentHash: String((files += 1)).padStart(64, "0") });

export async function automaticWrite(side: Side, id: StarkeepId, facts: RecordFacts = {}) {
  const held = await side.db.get(id);
  if (!held || held.deletedAt) return;
  await side.db.putMetadata(held.type, { recordId: id, width: 10 });
  await changeLiveRecord(side.db, held, side.clock, () => facts);
}
/** A size report of a version before the rule, which wrote the row it had read. */
export async function oldSizeReport(side: Side, id: StarkeepId, fidelity = 4_000) {
  const held = await side.db.get(id);
  if (!held || held.deletedAt) return;
  const version = held.version + 1;
  await side.db.put({ ...held, fidelity, version, updatedAt: side.clock.now() });
}
export async function remove(side: Side, id: StarkeepId) {
  const held = await side.db.get(id);
  if (!held || held.deletedAt) return;
  const at = side.clock.now();
  await side.db.delete(id, at);
  await deleteRecordMetadata(side.db, held, at);
}
export async function restore(side: Side, id: StarkeepId) {
  const held = await side.db.get(id);
  if (!held?.deletedAt) return;
  const at = side.clock.now();
  const version = held.version + 1;
  await side.db.put({ ...held, deletedAt: null, liveSince: at, updatedAt: at, version });
  await restoreRecordMetadata(side.db, held);
}

/** What each side holds, the cloud first. */
export async function states(id: StarkeepId, cloud: Side, devices: readonly Device[]) {
  const rows = await Promise.all([cloud, ...devices.map((d) => d.side)].map((s) => s.db.get(id)));
  return rows.map((r) => (r === null ? "absent" : r.deletedAt ? "deleted" : "live"));
}
