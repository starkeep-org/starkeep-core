import type { RawDatabase } from "@starkeep/storage-adapter";
import {
  DummyDriver,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  sql,
} from "kysely";
import type { SyncStateStore } from "./types.js";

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
 * The check's record of one channel, under `key` in the `sync_state` table.
 *
 * Each write is one statement, so of two processes that read the same record,
 * only one replaces it. `RETURNING` tells which, because a driver's `run`
 * promises no number of changed rows.
 */
export function createCheckRecordStore(
  db: RawDatabase,
  key: string,
): Required<Pick<SyncStateStore, "getCheckRecord" | "replaceCheckRecord">> {
  const getStmt = db.prepare(
    qb.selectFrom("sync_state").select("value_json").where("key", "=", sql.raw("?")).compile().sql,
  );
  const insertStmt = db.prepare(
    qb
      .insertInto("sync_state")
      .values({
        key: sql.raw("?"),
        value_json: sql.raw("?"),
        updated_at: sql`strftime('%s','now')`,
      })
      .onConflict((oc) => oc.column("key").doNothing())
      .returning("key")
      .compile().sql,
  );
  const updateStmt = db.prepare(
    qb
      .updateTable("sync_state")
      .set({ value_json: sql.raw("?"), updated_at: sql`strftime('%s','now')` })
      .where("key", "=", sql.raw("?"))
      .where("value_json", "=", sql.raw("?"))
      .returning("key")
      .compile().sql,
  );
  return {
    async getCheckRecord() {
      const row = getStmt.get(key) as { value_json: string } | undefined;
      return row?.value_json ?? null;
    },
    async replaceCheckRecord(before, after) {
      const written =
        before === null ? insertStmt.all(key, after) : updateStmt.all(after, key, before);
      return written.length > 0;
    },
  };
}
