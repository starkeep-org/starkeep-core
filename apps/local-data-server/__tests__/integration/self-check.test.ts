/**
 * The check that a computer runs without a request: the real supervisor and
 * SQLite against the fake cloud.
 *
 * In-process, because the check comes about once a week, and only a supervisor in
 * this process takes a clock from the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_TABLES,
  createDataRecord,
  createHLCClock,
  generateId,
  serializeHLC,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import { MockObjectStorageAdapter, type RawDatabase } from "@starkeep/storage-adapter";
import {
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  SqliteDatabaseAdapter,
  appSyncableTableName,
} from "@starkeep/storage-sqlite";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import {
  FAKE_CLOUD_ACCOUNT,
  FAKE_DEVICE_CLIENT_ID,
  FAKE_POOL_ID,
  startFakeCloud,
  type FakeCloud,
} from "@starkeep/testkit";
import { installLocal } from "../../../../packages/admin-installer/src/local/installer.js";
import { listAppRegistry } from "../../../../packages/admin-installer/src/local/registry.js";
import { createChangeNotifier } from "../../../../packages/sync-engine/src/change-notifier.js";
import { createSqliteSyncStateStore } from "../../../../packages/sync-engine/src/index.js";
import type { StarkeepSdk } from "../../../../packages/sdk/src/types.js";
import { createSyncSupervisor, type SyncSupervisor } from "../../sync-supervisor.js";
import { testAppManifest } from "../helpers.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PHOTOS = testAppManifest({
  id: "photos",
  name: "Photos",
  infraRequirements: {
    fileAccess: [],
    appSpecificSyncable: {
      files: false,
      tables: [
        {
          name: "albums",
          columns: [
            { name: "id", type: "text", primaryKey: true, notNull: true },
            { name: "title", type: "text" },
          ],
        },
      ],
    },
  },
});
const ALBUMS = appSyncableTableName("photos", "albums");

let cloud: FakeCloud;
let db: SqliteDatabaseAdapter;
let localDb: RawDatabase;
let supervisor: SyncSupervisor;
let now: number;
let computer: HLCClock;
let phone: HLCClock;

beforeEach(async () => {
  now = Date.UTC(2026, 0, 1);
  const wallClockFunction = () => now;
  computer = createHLCClock({ nodeId: "computer", wallClockFunction });
  phone = createHLCClock({ nodeId: "phone", wallClockFunction });
  cloud = await startFakeCloud();
  cloud.installApp(PHOTOS);
  db = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
  await db.init();
  localDb = db.getRawDatabase();
  installLocal(localDb, PHOTOS);
  const namespaceStore = new SqliteAppSyncableNamespaceStore(localDb);
  const localObjectStorage = new MockObjectStorageAdapter();
  await localObjectStorage.init();
  const signIn = cloud.pool.handle("AdminInitiateAuth", {
    UserPoolId: FAKE_POOL_ID,
    ClientId: FAKE_DEVICE_CLIENT_ID,
    AuthFlow: "ADMIN_USER_PASSWORD_AUTH",
    AuthParameters: { USERNAME: FAKE_CLOUD_ACCOUNT.email, PASSWORD: FAKE_CLOUD_ACCOUNT.password },
  }).body as { AuthenticationResult: { IdToken: string } };
  supervisor = createSyncSupervisor({
    sdk: { clock: computer, changeNotifier: createChangeNotifier() } as unknown as StarkeepSdk,
    databaseAdapter: db,
    localObjectStorage,
    localDb,
    cloudUrl: cloud.url,
    listInstalledApps: () => listAppRegistry(localDb),
    namespaceStore,
    appApplier: new SqliteAppSyncableApplier(localDb, namespaceStore),
    underlyingSyncStateStore: createSqliteSyncStateStore({ db: localDb }),
    exchangeIntervalMs: 600_000,
    nudgeDebounceMs: 10,
    getTokenSource: () => ({ current: async () => signIn.AuthenticationResult.IdToken }),
    monotonicNow: () => now,
    selfCheck: { now: wallClockFunction, random: () => 0 },
  });
  supervisor.start();
}, 30_000);

afterEach(async () => {
  await supervisor.stop();
  await cloud.close();
});

function album(side: RawDatabase, clock: HLCClock, id: string): void {
  const at = clock.now();
  side
    .prepare(`INSERT INTO "${ALBUMS}" (id, title, updated_at, node_id) VALUES (?, 'a', ?, ?)`)
    .run(id, serializeHLC(at), at.nodeId);
}

async function photo(side: SqliteDatabaseAdapter, clock: HLCClock) {
  const record = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: `sha256:${generateId()}`,
      objectStorageKey: "",
      mimeType: "image/jpeg",
      sizeBytes: 0,
    },
    clock,
  );
  await side.put(record);
  return record.id;
}

const albums = (side: RawDatabase) =>
  (side.prepare(`SELECT id FROM "${ALBUMS}" ORDER BY id`).all() as { id: string }[]).map(
    ({ id }) => id,
  );
const photos = (side: RawDatabase) =>
  (
    side.prepare(`SELECT id FROM ${LOCAL_TABLES.records} ORDER BY id`).all() as { id: string }[]
  ).map(({ id }) => id);

describe("a computer that nobody asks for a check", () => {
  it("[SYNC-798] gets lost photos and albums back on both sides within nine days", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push(await photo(db, computer), await photo(cloud.adapter, phone));
      album(localDb, computer, `computer-${i}`);
      album(cloud.db, phone, `phone-${i}`);
      now += 4 * DAY;
    }
    await supervisor.exchangeAll();
    const whole = { albums: albums(localDb), photos: photos(localDb) };
    expect(whole.albums).toHaveLength(6);
    expect(whole.photos).toHaveLength(6);
    expect({ albums: albums(cloud.db), photos: photos(cloud.db) }).toEqual(whole);

    for (const [side, own] of [
      [cloud.db, "computer-1"],
      [localDb, "phone-1"],
    ] as const) {
      side.prepare(`DELETE FROM "${ALBUMS}" WHERE id = ?`).run(own);
    }
    cloud.db.prepare(`DELETE FROM ${LOCAL_TABLES.records} WHERE id = ?`).run(ids[2]!);
    localDb.prepare(`DELETE FROM ${LOCAL_TABLES.records} WHERE id = ?`).run(ids[3]!);

    for (let day = 0; day < 6; day += 1) {
      now += DAY;
      await supervisor.exchangeAll();
    }
    expect(albums(cloud.db)).toHaveLength(5);
    for (let day = 0; day < 3; day += 1) {
      now += DAY;
      await supervisor.exchangeAll();
    }
    expect({ albums: albums(localDb), photos: photos(localDb) }).toEqual(whole);
    expect({ albums: albums(cloud.db), photos: photos(cloud.db) }).toEqual(whole);
  }, 30_000);
});
