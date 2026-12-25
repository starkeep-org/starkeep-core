/**
 * A stay on an older version: a computer or the cloud runs this version,
 * returns to one from before `live_since`, and is updated again. The older code
 * restores a photo with its own statement, which names no column it does not
 * know, so the `live_since` that this version wrote stays in the row.
 *
 * Real stores and the real sync engine run the case: SQLite on two computers,
 * Postgres (PGlite) in the cloud.
 */
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDataRecord,
  createHLCClock,
  type DataRecord,
  type HLCClock,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { applyRecordDelete, planRecordDelete } from "@starkeep/common-data-api";
import {
  changeLiveRecord,
  MockObjectStorageAdapter,
  type DatabaseAdapter,
} from "@starkeep/storage-adapter";
import {
  createInProcessSyncTransport,
  createSqliteSyncStateStore,
  createSyncEngine,
} from "@starkeep/sync-engine";
import { SqliteDatabaseAdapter } from "../../../storage-sqlite/src/index.js";
import { recordToRow as sqliteRow } from "../../../storage-sqlite/src/serialization.js";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { recordToRow as postgresRow } from "../../src/serialization.js";
import { createCloudSchema } from "../pg-cloud-schema.js";
import { dropAllUserSchemas } from "../pglite-reset.js";

const MEMBER = "member";

/** Every column of a record in the version before `live_since`, in its order. */
const OLDER_COLUMNS = [
  "id",
  "type",
  "created_at",
  "updated_at",
  "node_id",
  "deleted_at",
  "version",
  "content_hash",
  "object_storage_key",
  "mime_type",
  "size_bytes",
  "original_filename",
  "original_created_at",
  "original_updated_at",
  "origin_app_id",
  "parent_id",
  "stand_in_role",
  "fidelity",
  "canonical_threshold",
  "self_canonical",
  "stand_in_slot",
];

/** The statement with which that version writes a whole record, a restore included. */
function olderUpsert(table: string, key: string[], owner: string[], mark: (i: number) => string) {
  const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(", ");
  const columns = [...OLDER_COLUMNS, ...owner];
  const updates = OLDER_COLUMNS.slice(1).map((name) => `"${name}" = "excluded"."${name}"`);
  return (
    `insert into ${table} (${quoted(columns)}) values (${columns.map((_, i) => mark(i)).join(", ")})` +
    ` on conflict (${quoted(key)}) do update set ${updates.join(", ")} returning "id"`
  );
}
const OLDER_SQLITE = olderUpsert(`"common_data_records"`, ["id"], [], () => "?");
const OLDER_POSTGRES = olderUpsert(
  `"common_data"."records"`,
  ["user_id", "id"],
  ["user_id"],
  (i) => `$${i + 1}`,
);

const olderValues = (row: object) =>
  OLDER_COLUMNS.map((name) => (row as Record<string, unknown>)[name]);

interface Side {
  db: DatabaseAdapter;
  readonly clock: HLCClock;
  /** Write a whole record as the older version does. */
  readonly olderWrite: (record: DataRecord) => Promise<void>;
  /** Start this version on the store again. */
  readonly update: () => Promise<void>;
}
interface Computer extends Side {
  readonly sync: () => Promise<void>;
}

let pg: PGlite;
beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
});
afterAll(async () => {
  await pg.close();
});

let time: number;
let cloud: Side;
let laptop: Computer;
let desktop: Computer;
const files = new MockObjectStorageAdapter();
const clockOf = (nodeId: string) =>
  createHLCClock({ nodeId, wallClockFunction: () => (time += 1_000) });

async function openCloud(): Promise<DatabaseAdapter> {
  const db = new AuroraDsqlDatabaseAdapter(
    { hostname: "pglite", region: "local" },
    {
      createClient: async () =>
        guardNodeWatermarks({
          async query(text, values) {
            const result = await pg.query(text, values as unknown[] | undefined);
            return { rows: result.rows as Record<string, unknown>[] };
          },
          async end() {},
        }),
    },
    MEMBER,
  );
  await db.init();
  return db;
}

async function openComputer(nodeId: string): Promise<Computer> {
  const store = new DatabaseSync(":memory:");
  const open = async () => {
    const db = new SqliteDatabaseAdapter({ path: "", driver: { open: () => store } as never });
    await db.init();
    return db;
  };
  const storage = new MockObjectStorageAdapter();
  const clock = clockOf(nodeId);
  const first = await open();
  const syncState = createSqliteSyncStateStore({ db: first.getRawDatabase() });
  const computer: Computer = {
    db: first,
    clock,
    olderWrite: async (record) => {
      store.prepare(OLDER_SQLITE).all(...(olderValues(sqliteRow(record)) as never[]));
    },
    update: async () => {
      computer.db = await open();
    },
    sync: async () => {
      const engine = createSyncEngine({
        localDatabaseAdapter: computer.db,
        localObjectStorage: storage,
        remoteObjectStorage: files,
        clock,
        syncState,
        transport: createInProcessSyncTransport({
          databaseAdapter: cloud.db,
          clock: cloud.clock,
          objectStorage: files,
        }),
      });
      await engine.exchange();
    },
  };
  return computer;
}

beforeEach(async () => {
  time = Date.UTC(2026, 0, 1);
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  cloud = {
    db: await openCloud(),
    clock: clockOf("cloud"),
    olderWrite: async (record) => {
      await pg.query(OLDER_POSTGRES, [...olderValues(postgresRow(record)), MEMBER]);
      // Both versions raise the author's coverage with every write.
      await pg.query(
        `insert into common_data.node_watermarks_records (user_id, type, node_id, updated_at)
         select user_id, type, node_id, updated_at from common_data.records where id = $1
         on conflict (user_id, type, node_id) do update set updated_at = excluded.updated_at`,
        [record.id],
      );
    },
    update: async () => {
      cloud.db = await openCloud();
    },
  };
  laptop = await openComputer("laptop");
  desktop = await openComputer("desktop");
});

const syncAll = async () => {
  for (let i = 0; i < 4; i += 1) for (const computer of [laptop, desktop]) await computer.sync();
};
const read = async (side: Side, id: StarkeepId) => (await side.db.get(id))!;
const everywhere = (id: StarkeepId) =>
  Promise.all(
    [cloud, laptop, desktop].map(async (side) =>
      (await read(side, id)).deletedAt ? "Trash" : "library",
    ),
  );

/** Add a photo on the laptop, and sync it. It has no file, so only rows move. */
async function addPhoto(): Promise<StarkeepId> {
  const photo = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: "ab".repeat(32),
      objectStorageKey: "",
      mimeType: "image/jpeg",
      sizeBytes: 0,
      originalFilename: "beach.jpg",
    },
    laptop.clock,
  );
  await laptop.db.put(photo);
  await syncAll();
  return photo.id;
}

async function deletePhoto(side: Side, id: StarkeepId): Promise<void> {
  const plan = await planRecordDelete(side.db, await read(side, id));
  if (!plan.ok) throw new Error("the photo cannot be deleted");
  await applyRecordDelete(side.db, plan, side.clock);
}

/** The older version's restore, which knows no `liveSince`. */
async function restoreOnOlderVersion(side: Side, id: StarkeepId): Promise<void> {
  const { liveSince: _, ...row } = await read(side, id);
  const version = row.version + 1;
  await side.olderWrite({ ...row, deletedAt: null, updatedAt: side.clock.now(), version });
}

describe.each([
  ["a computer", () => laptop as Side],
  ["the cloud", () => cloud],
])("a stay of %s on an older version", (_, returned) => {
  let id: StarkeepId;

  /** A photo that this version added and deleted, and that the older one restored. */
  beforeEach(async () => {
    id = await addPhoto();
    await deletePhoto(desktop, id);
    await syncAll();
    expect(await everywhere(id)).toEqual(["Trash", "Trash", "Trash"]);
    await restoreOnOlderVersion(returned(), id);
    await returned().update();
  });

  it("[SYNC-644] keeps a photo restored there when the update comes before the next sync", async () => {
    await syncAll();
    expect(await everywhere(id)).toEqual(["library", "library", "library"]);
  });

  it("keeps the photo when this version records its measurements before that sync", async () => {
    const { db, clock } = returned();
    await changeLiveRecord(db, await read(returned(), id), clock);
    await syncAll();
    expect(await everywhere(id)).toEqual(["library", "library", "library"]);
  });

  it("lets a deletion after the update stand, and leaves the outdated time unused", async () => {
    await deletePhoto(returned(), id);
    expect((await read(returned(), id)).liveSince).toBeUndefined();
    await syncAll();
    expect(await everywhere(id)).toEqual(["Trash", "Trash", "Trash"]);
  });
});
