/**
 * What the data server says about a change of the cloud that this computer
 * could not store: the real supervisor and SQLite against the fake cloud.
 *
 * In-process, because a change counts after three tries at least a minute apart,
 * and only a supervisor in this process takes a clock from the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_TABLES,
  createDataRecord,
  createHLCClock,
  serializeHLC,
  type AnyRecord,
} from "@starkeep/protocol-primitives";
import { MockObjectStorageAdapter } from "@starkeep/storage-adapter";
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
import {
  installLocal,
  uninstallLocal,
} from "../../../../packages/admin-installer/src/local/installer.js";
import { listAppRegistry } from "../../../../packages/admin-installer/src/local/registry.js";
import { createChangeNotifier } from "../../../../packages/sync-engine/src/change-notifier.js";
import { createSqliteSyncStateStore } from "../../../../packages/sync-engine/src/index.js";
import type { StarkeepSdk } from "../../../../packages/sdk/src/types.js";
import { notStoredAnswer } from "../../not-stored.js";
import { createSyncSupervisor, type SyncSupervisor } from "../../sync-supervisor.js";
import { testAppManifest } from "../helpers.js";

const id = { name: "id", type: "text", primaryKey: true, notNull: true };
const title = { name: "title", type: "text" };
const albums = { name: "albums", columns: [id, title] };
const photos = (version: string, tables: unknown[]) =>
  testAppManifest({
    id: "photos",
    name: "Photos",
    version,
    infraRequirements: { fileAccess: [], appSpecificSyncable: { files: false, tables } },
  });
const OLD = photos("1.0.0", [albums]);

let cloud: FakeCloud;
let db: SqliteDatabaseAdapter;
let supervisor: SyncSupervisor;
let now: number;
const phone = createHLCClock({ nodeId: "phone" });

beforeEach(async () => {
  now = 0;
  cloud = await startFakeCloud();
  db = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
  await db.init();
  const localDb = db.getRawDatabase();
  installLocal(localDb, OLD);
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
    sdk: {
      clock: createHLCClock({ nodeId: "computer" }),
      changeNotifier: createChangeNotifier(),
    } as unknown as StarkeepSdk,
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
  });
  supervisor.start();
}, 30_000);

afterEach(async () => {
  await supervisor.stop();
  await cloud.close();
});

/** Syncs every channel `count` times, a minute apart. */
async function syncs(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    now += 60_000;
    await supervisor.exchangeAll();
  }
}

const answer = () =>
  notStoredAnswer(supervisor.unstoredChanges(), {
    app: (appId) => {
      const app = listAppRegistry(db.getRawDatabase()).find((row) => row.appId === appId);
      return app ? { name: app.name, version: app.version } : null;
    },
    fileName: async (recordId) => (await db.get(recordId))?.originalFilename ?? null,
  });

/** A row that the phone wrote with a newer version of the app. */
function inCloud(table: string, row: Record<string, string>): void {
  const at = phone.now();
  const columns = { ...row, updated_at: serializeHLC(at), node_id: at.nodeId };
  const names = Object.keys(columns).map((name) => `"${name}"`);
  cloud.db
    .prepare(
      `INSERT INTO "${appSyncableTableName("photos", table)}" (${names.join(", ")})
       VALUES (${names.map(() => "?").join(", ")})`,
    )
    .run(...Object.values(columns));
}

describe("the changes that this computer could not store", () => {
  it("names the table and the app's version, until an update of the app brings the table", async () => {
    const stories = { name: "stories", columns: [id, title] };
    cloud.installApp(photos("2.0.0", [albums, stories]));
    inCloud("stories", { id: "story-1", title: "Summer" });
    await syncs(2);
    expect((await answer()).channels).toEqual([]);
    await syncs(1);

    const { channels } = await answer();
    expect(channels).toMatchObject([
      {
        appId: "photos",
        app: { name: "Photos", version: "1.0.0" },
        changes: [
          {
            at: { nodeId: "phone" },
            change: { kind: "appRow", table: "stories", rowId: "story-1" },
            cause: "app-too-old",
            holdsBack: false,
          },
        ],
      },
    ]);
    // The columns of the row stay out.
    expect(JSON.stringify(channels)).not.toContain("Summer");
    const check = (await supervisor.verifyAll()).find(({ appId }) => appId === "photos");
    expect(check?.result).toMatchObject({ settled: true, missingLocally: 1 });

    installLocal(db.getRawDatabase(), photos("2.0.0", [albums, stories]));
    await syncs(1);
    expect((await answer()).channels).toEqual([]);
  });

  it("[SYNC-737] calls the app too old for a field that its table lacks, until an update of the app brings the field", async () => {
    const mood = { name: "mood", type: "text" };
    const newer = photos("2.0.0", [{ ...albums, columns: [id, title, mood] }]);
    cloud.installApp(newer);
    inCloud("albums", { id: "album-1", title: "Summer", mood: "sunny" });
    await syncs(3);
    const { channels } = await answer();
    expect(channels).toMatchObject([
      {
        app: { name: "Photos", version: "1.0.0" },
        changes: [
          {
            change: { kind: "appRow", table: "albums", rowId: "album-1" },
            cause: "app-too-old",
            error: expect.stringContaining('no field "mood"'),
          },
        ],
      },
    ]);
    // The error names the field, and the values of the row stay out.
    expect(JSON.stringify(channels)).not.toMatch(/Summer|sunny/);

    installLocal(db.getRawDatabase(), newer);
    await syncs(1);
    expect((await answer()).channels).toEqual([]);
    const stored = db
      .getRawDatabase()
      .prepare(`SELECT id, mood FROM "${appSyncableTableName("photos", "albums")}"`)
      .all();
    expect(stored).toEqual([{ id: "album-1", mood: "sunny" }]);
  });

  it("names nothing of an app that is no longer installed", async () => {
    const stories = { name: "stories", columns: [id, title] };
    cloud.installApp(photos("2.0.0", [albums, stories]));
    inCloud("stories", { id: "story-1", title: "Summer" });
    await syncs(3);
    expect((await answer()).channels).toHaveLength(1);

    uninstallLocal(db.getRawDatabase(), "photos");
    supervisor.rescan();
    expect((await answer()).channels).toEqual([]);
  });

  it("tries a change again after a check that gave no answer", async () => {
    const mood = { name: "mood", type: "text" };
    const stories = { name: "stories", columns: [id, title] };
    cloud.installApp(photos("2.0.0", [{ ...albums, columns: [id, title, mood] }, stories]));
    inCloud("albums", { id: "album-1", title: "Summer", mood: "sunny" });
    await syncs(3);
    expect((await answer()).channels).toMatchObject([{ changes: [{ cause: "app-too-old" }] }]);

    db.getRawDatabase().exec(
      `ALTER TABLE "${appSyncableTableName("photos", "albums")}" ADD COLUMN "mood" text`,
    );
    now += 60_000;
    // The cloud has a table more, and no change of that table failed here.
    const check = (await supervisor.verifyAll()).find(({ appId }) => appId === "photos");
    expect(check?.result).toMatchObject({ supported: false });
    await vi.waitFor(async () => expect((await answer()).channels).toEqual([]), 5_000);
  });

  it("names the file of a label, and no name for a file that is not here", async () => {
    cloud.installApp(OLD);
    const photo = createDataRecord(
      {
        type: "image/jpeg",
        originAppId: "photos",
        contentHash: "sha256:1",
        objectStorageKey: "",
        mimeType: "image/jpeg",
        sizeBytes: 0,
        originalFilename: "photo-1.jpg",
      },
      phone,
    );
    await cloud.adapter.put(photo);
    await syncs(1);
    db.getRawDatabase().exec(
      `CREATE TRIGGER refuse BEFORE INSERT ON "${LOCAL_TABLES.recordLabels}"
       BEGIN SELECT RAISE(ABORT, 'the label does not store'); END`,
    );
    const label = async (record: Pick<AnyRecord, "id" | "type">, nodeId: string) => {
      const at = { ...phone.now(), nodeId };
      await cloud.adapter.putLabel({
        recordId: record.id,
        appId: "photos",
        key: "faces",
        value: "Sam",
        recordType: record.type,
        createdAt: at,
        updatedAt: at,
        nodeId,
        deletedAt: null,
      });
    };
    await label(photo, "phone");
    await label({ id: "unknown-photo" as AnyRecord["id"], type: "image/jpeg" }, "tablet");
    await syncs(3);

    const { channels } = await answer();
    expect(channels).toMatchObject([{ appId: "starkeep-drive" }]);
    const labels = channels[0]!.changes.map(({ at, error, labelledFile }) => ({
      from: at.nodeId,
      error,
      labelledFile,
    }));
    expect(labels).toHaveLength(2);
    expect(labels).toContainEqual({
      from: "phone",
      error: "the label does not store",
      labelledFile: "photo-1.jpg",
    });
    expect(labels).toContainEqual({
      from: "tablet",
      error: "the label does not store",
      labelledFile: null,
    });
    expect(JSON.stringify(channels)).not.toContain("Sam");
  });
});
