/**
 * A dedicated worker that holds a replica through `openSahPool`, for the OPFS
 * tests. The page posts one command and gets one answer.
 */

import { createDataRecord, createHLCClock } from "@starkeep/protocol-primitives";
import { SqliteDatabaseAdapter } from "../../src/adapter.js";
import { openSahPool, type SahPool } from "../../src/sah-pool.js";

export type OpfsCommand =
  /** Opens the pool and the replica, writes `rows` records, and closes both. */
  | { readonly cmd: "write"; readonly directory: string; readonly rows: number }
  /** Opens the pool and the replica and counts the records. */
  | { readonly cmd: "count"; readonly directory: string }
  /** Opens the pool and the replica, writes `rows` records, and keeps both open. */
  | { readonly cmd: "hold"; readonly directory: string; readonly rows: number }
  /** Opens the pool only. */
  | { readonly cmd: "open-pool"; readonly directory: string }
  /** Opens the pool and deletes its directory. */
  | { readonly cmd: "remove"; readonly directory: string };

export type OpfsReply =
  | { readonly ok: true; readonly count?: number; readonly files?: string[] }
  | { readonly ok: false; readonly error: string; readonly errorName?: string };

const REPLICA = "/replica.sqlite3";

// Kept alive by the "hold" command until the page terminates the worker.
let held: { pool: SahPool; adapter: SqliteDatabaseAdapter } | null = null;

async function openReplica(pool: SahPool): Promise<SqliteDatabaseAdapter> {
  const adapter = new SqliteDatabaseAdapter({ path: REPLICA, driver: pool.driver });
  await adapter.init();
  return adapter;
}

async function writeRecords(adapter: SqliteDatabaseAdapter, rows: number): Promise<void> {
  const clock = createHLCClock({ nodeId: "opfs-worker" });
  // Distinct per call, so a second writer adds records instead of replacing
  // the first writer's.
  const batch = crypto.randomUUID();
  for (let i = 0; i < rows; i += 1) {
    await adapter.put(
      createDataRecord(
        {
          type: "@test/note",
          originAppId: "test",
          contentHash: `sha256:${batch}-${i}`,
          objectStorageKey: `common-data/@test/note/${batch}/${i}`,
          mimeType: "text/plain",
          sizeBytes: i,
        },
        clock,
      ),
    );
  }
}

async function countRecords(adapter: SqliteDatabaseAdapter): Promise<number> {
  const counts = await adapter.countRecordsByType({});
  return counts.reduce((sum, row) => sum + row.count, 0);
}

async function handle(msg: OpfsCommand): Promise<OpfsReply> {
  const pool = await openSahPool(msg.directory);
  switch (msg.cmd) {
    case "open-pool":
      return { ok: true, files: pool.fileNames() };
    case "remove":
      await pool.remove();
      return { ok: true };
    case "hold": {
      const adapter = await openReplica(pool);
      await writeRecords(adapter, msg.rows);
      held = { pool, adapter };
      return { ok: true, count: await countRecords(adapter), files: pool.fileNames() };
    }
    case "write": {
      const adapter = await openReplica(pool);
      await writeRecords(adapter, msg.rows);
      const count = await countRecords(adapter);
      await adapter.close();
      return { ok: true, count, files: pool.fileNames() };
    }
    case "count": {
      const adapter = await openReplica(pool);
      const count = await countRecords(adapter);
      await adapter.close();
      return { ok: true, count, files: pool.fileNames() };
    }
  }
}

self.onmessage = async (event: MessageEvent<OpfsCommand>) => {
  let reply: OpfsReply;
  try {
    reply = await handle(event.data);
  } catch (err) {
    reply = {
      ok: false,
      error: String(err),
      errorName: err instanceof Error ? err.name : undefined,
    };
  }
  postMessage(reply);
};

void held;
