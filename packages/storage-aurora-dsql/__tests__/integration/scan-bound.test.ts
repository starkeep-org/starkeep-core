/**
 * A write that lands between the scans of one exchange, over the real stores:
 * a device with SQLite against two containers of the cloud on one Postgres.
 *
 * An exchange reads its tables one after the other. While one container
 * answers the device, the other one stores a row in a table that was already
 * read, then a row in a later one. PGlite has one connection, so the second
 * container writes just before the statement that reads the later table.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  serializeHLC,
  type HLCClock,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import {
  createInProcessSyncTransport,
  createSyncEngine,
  type AppSyncableNamespace,
  type SyncTransport,
} from "@starkeep/sync-engine";
import {
  createAppSpecificFactory,
  FILE_RECORDS_COLUMNS,
  FILE_RECORDS_TABLE_INFO,
} from "../../../common-data-api/src/index.js";
import {
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  SqliteDatabaseAdapter,
  appSyncableTableName,
  registerAppSyncableNamespace,
} from "../../../storage-sqlite/src/index.js";
import { nodeSqliteDriver } from "../../../storage-sqlite/src/node-entry.js";
import { createMemorySyncStateStore } from "../../../sync-engine/__tests__/sync-test-harness/memory-sync-state.js";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { createAppNodeWatermarks, createCloudSchema } from "../pg-cloud-schema.js";
import { dropAllUserSchemas } from "../pglite-reset.js";

const APP = "app";
const FILES = FILE_RECORDS_TABLE_INFO.name;
const COLUMNS = [
  { name: "id", type: "text", primaryKey: true, notNull: true },
  { name: "title", type: "text", primaryKey: false, notNull: false },
] as const;
/** The exchange scans the tables in this order, then the file index. */
const TABLES = ["albums", "photos"];
const NAMESPACE = {
  appId: APP,
  filesEnabled: true,
  tableNames: [...TABLES, FILES],
  tables: [
    ...TABLES.map((name) => ({ name, pkColumns: ["id"], columns: COLUMNS })),
    FILE_RECORDS_TABLE_INFO,
  ],
} as unknown as AppSyncableNamespace;
const namespaces = { get: () => NAMESPACE, list: () => [NAMESPACE] };

/** The tables that the statements of an idle exchange read, in their order. */
const IDLE_APP = [`"app_data"."app___starkeep_node_watermarks"`];
const IDLE_DRIVE = ["node_watermarks_records", "node_watermarks_labels", "records"].map(
  (table) => `"common_data"."${table}"`,
);

const pg = new PGlite();
afterAll(() => pg.close());

let now = 1_700_000_000_000;
const wallClockFunction = () => (now += 10);
const clockOf = (nodeId: string) => createHLCClock({ nodeId, wallClockFunction });

beforeEach(async () => {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  const own = "updated_at TEXT NOT NULL, node_id TEXT NOT NULL, deleted_at TEXT";
  const fileColumns = FILE_RECORDS_COLUMNS.map(
    (c) => `${c.name} ${c.type} ${c.notNull ? "NOT NULL" : ""}`,
  );
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS app_data;
    ${TABLES.map(
      (t) => `CREATE TABLE app_data.${APP}__${t} (user_id TEXT NOT NULL, id TEXT NOT NULL,
        title TEXT, ${own}, PRIMARY KEY (user_id, id));`,
    ).join("\n")}
    CREATE TABLE app_data.${APP}__${FILES} (user_id TEXT NOT NULL, ${fileColumns.join(", ")},
      ${own}, PRIMARY KEY (user_id, id));`);
  await createAppNodeWatermarks(pg, `app_data.${APP}__`);
});

/** One container's request: a client of its own and the stores over it. */
async function container(
  clock: HLCClock,
  before: (text: string) => Promise<void> = async () => {},
) {
  const client = guardNodeWatermarks({
    async query(text: string, values?: unknown[]) {
      await before(text);
      const { rows } = await pg.query<Record<string, unknown>>(text, values, {
        parsers: PG_RAW_PARSERS,
      });
      return { rows };
    },
    async end() {},
  });
  const db = new AuroraDsqlDatabaseAdapter({} as never, { createClient: async () => client }, "u");
  await db.init();
  const applier = new DsqlAppSyncableApplier(client, namespaces, "u");
  const view = createAppSpecificFactory({
    namespace: namespaces,
    applier,
    fileStorage: {} as never,
    clock,
    userId: () => "u",
  })({ subjectType: "app", subjectId: APP } as never)!;
  return { db, applier, view, clock };
}
type Container = Awaited<ReturnType<typeof container>>;

/** A device with one engine per channel. `before` sees each statement of the cloud's answers. */
async function createDevice() {
  const db = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
  await db.init();
  const raw = db.getRawDatabase();
  registerAppSyncableNamespace(raw, APP, {
    tables: TABLES.map((name) => ({ name, columns: COLUMNS })),
    files: true,
  } as never);
  const local = new SqliteAppSyncableNamespaceStore(raw);
  const files = new MockObjectStorageAdapter();
  const answering = clockOf("cloud-1");
  const state = { before: async (_text: string): Promise<void> => {} };
  const engine = (channel: "app" | "drive") => {
    const drive = channel === "drive";
    const transport: SyncTransport = {
      async exchange(request) {
        const c = await container(answering, (text) => state.before(text));
        const responder = createInProcessSyncTransport({
          databaseAdapter: c.db,
          clock: c.clock,
          objectStorage: files,
          syncCommonRecords: drive,
          ...(drive ? {} : { appSyncableSource: { namespaces, applier: c.applier } }),
        });
        return JSON.parse(JSON.stringify(await responder.exchange(request)));
      },
    };
    return createSyncEngine({
      localDatabaseAdapter: db,
      localObjectStorage: new MockObjectStorageAdapter(),
      remoteObjectStorage: files,
      transport,
      clock: deviceClock,
      syncState: createMemorySyncStateStore(),
      syncCommonRecords: drive,
      // Rows only: no file in these tests has bytes.
      residency: { decide: async () => ({ decision: "decline", reason: "none" }) } as never,
      ...(drive
        ? {}
        : {
            appSyncableSource: {
              namespaces: local,
              applier: new SqliteAppSyncableApplier(raw, local),
            },
          }),
    });
  };
  const deviceClock = clockOf("phone");
  return {
    state,
    app: engine("app"),
    drive: engine("drive"),
    ids: (table: string) =>
      raw
        .prepare(`SELECT id FROM ${appSyncableTableName(APP, table)} ORDER BY id`)
        .all()
        .map((row) => (row as { id: string }).id),
    db,
  };
}

/** Whether a statement scans `table` for rows. An app's table is measured first. */
const scans = (table: string) => (text: string) =>
  /^select (\*|"updated_at", octet_length\()/.test(text) && text.includes(`${table}"`);

/** Run `write` once, before the first statement that scans `second` after `first`. */
function betweenScans(first: string, second: string, write: () => Promise<void>) {
  let read = false;
  let done = false;
  return async (text: string) => {
    if (scans(first)(text)) read = true;
    if (!read || done || !scans(second)(text)) return;
    done = true;
    await write();
  };
}

const insertRow = (c: Container, table: string, id: string) =>
  c.view.insertRow(table, { id, title: id });

async function insertFile(c: Container, id: string) {
  const timestamp = c.clock.now();
  const at = serializeHLC(timestamp);
  await c.applier.apply({
    timestamp,
    appId: APP,
    table: FILES,
    op: "insert",
    row: {
      id,
      object_storage_key: `apps/${APP}/u/${id}`,
      content_hash: id,
      mime_type: null,
      size_bytes: 1,
      original_filename: id,
      origin_app_id: APP,
      created_at: at,
      updated_at: at,
      node_id: timestamp.nodeId,
      deleted_at: null,
    },
  } as never);
}

async function insertPhoto(c: Container, name: string): Promise<StarkeepId> {
  const photo = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: APP,
      contentHash: `sha256:${name}`,
      objectStorageKey: "",
      mimeType: "image/jpeg",
      sizeBytes: 0,
      originalFilename: name,
    },
    c.clock,
  );
  await c.db.put(photo);
  await c.db.upsertLabels([
    {
      recordId: photo.id,
      appId: APP,
      key: "favourite",
      value: "",
      recordType: "image/jpeg",
      hlc: c.clock.now(),
    },
  ]);
  return photo.id;
}

describe("a row that another container stores between two scans reaches the device", () => {
  it.each([
    ["rows of two tables", "photos", (c: Container, id: string) => insertRow(c, "photos", id)],
    ["a row, then a file index entry", FILES, insertFile],
  ])("%s", async (_name, later, insertLater) => {
    const other = await container(clockOf("cloud-2"));
    await insertRow(other, "albums", "1");
    await insertLater(other, "1");
    const device = await createDevice();
    device.state.before = betweenScans("albums", later, async () => {
      await insertRow(other, "albums", "2");
      await insertLater(other, "2");
    });

    const during = await device.app.sync();
    // The round holds both new rows back, which is no stall and no backlog.
    expect(during).toMatchObject({ complete: true, stalled: false });
    expect([device.ids("albums"), device.ids(later)]).toEqual([["1"], ["1"]]);

    await device.app.sync();
    expect([device.ids("albums"), device.ids(later)]).toEqual([
      ["1", "2"],
      ["1", "2"],
    ]);
  });

  it("a photo, then its label", async () => {
    const other = await container(clockOf("cloud-2"));
    await insertPhoto(other, "first");
    const device = await createDevice();
    let late!: StarkeepId;
    device.state.before = betweenScans("records", "record_labels", async () => {
      late = await insertPhoto(other, "late");
    });

    await device.drive.sync();
    await device.drive.sync();

    expect(await device.db.get(late)).not.toBeNull();
    expect((await device.db.getLabelsByRecordIds([late])).get(late) ?? []).toHaveLength(1);
  });
});

// One read of each table's marks serves both the bound and the coverage report.
describe("an idle exchange", () => {
  it.each([
    ["app", IDLE_APP],
    ["drive", IDLE_DRIVE],
  ] as const)("reads each table's marks once on the %s channel", async (channel, expected) => {
    const other = await container(clockOf("cloud-2"));
    await insertRow(other, "albums", "1");
    await insertRow(other, "photos", "1");
    await insertPhoto(other, "first");
    const device = await createDevice();
    const engine = device[channel];
    await engine.sync();
    await engine.sync();

    const statements: string[] = [];
    device.state.before = async (text) => void statements.push(text);
    await engine.exchange();

    expect(statements.map((text) => /from ("[^ ]+")/.exec(text)?.[1] ?? text)).toEqual(expected);
  });
});
