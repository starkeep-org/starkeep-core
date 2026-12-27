/**
 * The sync state of one app's private channel, beside the Drive channel's,
 * in the same database (STA-95).
 *
 * A node that runs two engines against one database, as the phone and the
 * browser node do, needs separate watermarks, floors and byte watermarks for
 * each channel, because each is a separate conversation with a separate peer.
 * Sharing them would let one channel's watermark claim coverage the other
 * never had.
 *
 * The keys are the app id followed by the Drive store's keys, in the same
 * `sync_state` table, as the desktop's `createPerAppSyncStateStore` and the
 * phone's `createChannelSyncStateStore` write them. The HLC clock state passes
 * through, because a node has one clock whichever channel a write travels on.
 */
import type { RawDatabase } from "@starkeep/storage-adapter";
import {
  DummyDriver,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  sql,
} from "kysely";
import { createCheckRecordStore } from "./check-record-store.js";
import type { SyncStateStore, Watermarks } from "./types.js";

type DB = Record<string, Record<string, unknown>>;
const qb = new Kysely<DB>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

/**
 * `underlying` must be the Drive channel's store over the same `db`
 * (`createSqliteSyncStateStore`): it creates the `sync_state` table, and it
 * holds the node's clock state.
 */
export function createChannelSyncStateStore(
  db: RawDatabase,
  underlying: SyncStateStore,
  appId: string,
): SyncStateStore {
  const key = (name: string) => `${appId}:${name}`;
  const getStmt = db.prepare(
    qb.selectFrom("sync_state").select("value_json").where("key", "=", sql.raw("?")).compile().sql,
  );
  const setStmt = db.prepare(
    qb
      .insertInto("sync_state")
      .values({
        key: sql.raw("?"),
        value_json: sql.raw("?"),
        updated_at: sql`strftime('%s','now')`,
      })
      .onConflict((oc) =>
        oc.column("key").doUpdateSet((eb) => ({
          value_json: eb.ref("excluded.value_json"),
          updated_at: eb.ref("excluded.updated_at"),
        })),
      )
      .compile().sql,
  );
  const get = <T>(name: string): T | null => {
    const row = getStmt.get(key(name)) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : null;
  };
  const set = <T>(name: string, value: T): void => {
    setStmt.run(key(name), JSON.stringify(value));
  };
  return {
    getWatermarks: async () => get<Watermarks>("watermarks") ?? {},
    setWatermarks: async (w) => set("watermarks", w),
    getPeerWatermarks: async () => get<Watermarks>("peer_watermarks") ?? {},
    setPeerWatermarks: async (w) => set("peer_watermarks", w),
    getRepairFloors: async () => get<Watermarks>("repair_floors") ?? {},
    setRepairFloors: async (w) => set("repair_floors", w),
    getInboundFloors: async () => get<Watermarks>("inbound_floors") ?? {},
    setInboundFloors: async (w) => set("inbound_floors", w),
    getByteWatermarks: async () => get<Watermarks>("byte_watermarks"),
    setByteWatermarks: async (w) => set("byte_watermarks", w),
    getPeerByteWatermarks: async () => get<Watermarks>("peer_byte_watermarks"),
    setPeerByteWatermarks: async (w) => set("peer_byte_watermarks", w),
    ...createCheckRecordStore(db, key("check")),
    getHlcClockState: () => underlying.getHlcClockState(),
    setHlcClockState: (state) => underlying.setHlcClockState(state),
  };
}
