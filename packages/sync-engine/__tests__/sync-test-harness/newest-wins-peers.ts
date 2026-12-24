/**
 * Peers of a version before the deletion rule. For common records they keep
 * the newest change and nothing else, which is all these stubs do. They hold no
 * stand-in slots and refuse no deletion. Old devices and an old cloud stay in
 * use while a deployment updates.
 */
import { compareHLC, type DataRecord } from "@starkeep/protocol-primitives";
import type {
  SyncExchangeRequest,
  SyncExchangeResponse,
  SyncTransport,
  Watermarks,
} from "../../src/types.js";
import type { Side } from "./types.js";

async function applyNewest(side: Side, records: readonly DataRecord[]): Promise<void> {
  for (const record of records) {
    side.clock.receive(record.updatedAt);
    const held = await side.db.get(record.id);
    if (!held || compareHLC(record.updatedAt, held.updatedAt) > 0) await side.db.put(record);
  }
}

/** The store of a version before the rule, which has no column for `liveSince`. */
export function dropLiveSince({ db }: Side): void {
  const { put, putSnapshot } = db;
  const known = ({ liveSince: _, ...row }: DataRecord): DataRecord => row;
  db.put = (record) => put.call(db, known(record as DataRecord));
  db.putSnapshot = (record, options) => putSnapshot.call(db, known(record), options);
}

export function oldCloudTransport(cloud: Side): SyncTransport {
  return {
    exchange: async (request: SyncExchangeRequest) => {
      await applyNewest(cloud, request.records ?? []);
      const coverage = await cloud.db.getNodeWatermarks();
      const page = await cloud.db.querySince(request.watermarks, request.limit ?? 1_000);
      return {
        records: page.rows,
        labels: [],
        appSyncableRows: [],
        hasMore: page.hasMore,
        responderWatermarks: coverage,
        // The tests move rows without files, so no file is ever owed.
        responderByteWatermarks: coverage,
      } as SyncExchangeResponse;
    },
  } as SyncTransport;
}

/** One round of an old device. Answers how many records it sent. */
export function oldDevice(device: Side, transport: SyncTransport): () => Promise<number> {
  let peer: Watermarks = {};
  const seen: Watermarks = {};
  return async () => {
    const { rows } = await device.db.querySince(peer, 1_000);
    const answer = await transport.exchange({ watermarks: seen, records: rows });
    await applyNewest(device, answer.records);
    for (const { updatedAt } of answer.records) {
      const before = seen[updatedAt.nodeId];
      if (!before || compareHLC(updatedAt, before) > 0) seen[updatedAt.nodeId] = updatedAt;
    }
    peer = answer.responderWatermarks;
    return rows.length;
  };
}
