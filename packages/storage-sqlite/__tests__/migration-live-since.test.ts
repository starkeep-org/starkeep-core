/**
 * Migration `0004_record_live_since` of a SQLite store: a computer, a phone or
 * a browser that holds a library opens it with this build for the first time.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  createDataRecord,
  createHLCClock,
  type DataRecord,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { defineMigration } from "@starkeep/storage-adapter";
import { SqliteDatabaseAdapter } from "../src/index.js";
import { recordToRow } from "../src/serialization.js";
import { LOCAL_MIGRATIONS } from "../src/migrations/local.js";
import { migrateLocalStore, readLocalLedger } from "../src/migrations/runner.js";

const ID = "0004_record_live_since";
const EARLIER = LOCAL_MIGRATIONS.filter((m) => m.id < ID);
const clock = createHLCClock({ nodeId: "laptop" });

function photo(over: Partial<DataRecord> = {}): DataRecord {
  const input = {
    type: "image/jpeg",
    originAppId: "photos",
    contentHash: "ab".repeat(32),
    objectStorageKey: "common-data/image/ab/x",
    mimeType: "image/jpeg",
    sizeBytes: 7,
  };
  const { liveSince: _, ...row } = createDataRecord(input, clock);
  return { ...row, ...over };
}

/** Write a row as the code before the columns does, which names every column it knows. */
function insertAsOlderCode(db: DatabaseSync, record: DataRecord): void {
  const { live_since: _, live_since_as_of: __, ...row } = recordToRow(record);
  const names = Object.keys(row);
  db.prepare(
    `INSERT INTO common_data_records (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...(Object.values(row) as never[]));
}

async function open(db: DatabaseSync): Promise<SqliteDatabaseAdapter> {
  const adapter = new SqliteDatabaseAdapter({ path: "", driver: { open: () => db } as never });
  await adapter.init();
  return adapter;
}

describe("the columns of a record's last addition or restore", () => {
  it("come empty to a library, and keep every row as it was", async () => {
    const db = new DatabaseSync(":memory:");
    migrateLocalStore(db as never, { migrations: EARLIER });
    const at = clock.now();
    const rows = [
      photo({ id: "live" as StarkeepId }),
      photo({ id: "gone" as StarkeepId, deletedAt: at, updatedAt: at }),
    ];
    for (const row of rows) insertAsOlderCode(db, row);

    const adapter = await open(db);
    for (const row of rows) expect(await adapter.get(row.id)).toStrictEqual(row);
    expect(readLocalLedger(db as never)?.map((r) => r.id)).toContain(ID);
  });

  it("take the rows of code that does not know them", async () => {
    const db = new DatabaseSync(":memory:");
    const adapter = await open(db);
    const row = photo();
    insertAsOlderCode(db, row);
    expect(await adapter.get(row.id)).toStrictEqual(row);
  });

  it("leave a lower number free for an upgrade that arrives later", () => {
    const db = new DatabaseSync(":memory:");
    migrateLocalStore(db as never, { migrations: LOCAL_MIGRATIONS });
    const late = defineMigration({
      id: "0003_note",
      steps: [{ kind: "addColumn", table: "common_data_records", column: "note", type: "TEXT" }],
    });
    const { ran } = migrateLocalStore(db as never, {
      migrations: [...EARLIER, late, ...LOCAL_MIGRATIONS.filter((m) => m.id >= ID)],
    });
    expect(ran).toEqual(["0003_note"]);
  });
});
