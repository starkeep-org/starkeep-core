/**
 * What an exchange reads while the cloud lacks files: the statements, the rows
 * and the questions to object storage, over the cloud's own stores on PGlite.
 *
 * Every device's idle exchange pays this, so one lost file must not make each of
 * them read the rows behind it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  serializeHLC,
  type DataRecord,
} from "@starkeep/protocol-primitives";
import { MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import {
  createInProcessSyncTransport,
  type AppSyncableNamespace,
  type SyncExchangeRequest,
  type Watermarks,
} from "@starkeep/sync-engine";
import {
  FILE_RECORDS_COLUMNS,
  FILE_RECORDS_TABLE_INFO,
} from "../../../common-data-api/src/index.js";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import { createDsqlByteCoverageStore } from "../../src/byte-coverage.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { guardSingleFlight } from "../../src/single-flight.js";
import type { DatabaseClient } from "../../src/types.js";
import { createAppNodeWatermarks, createCloudSchema } from "../pg-cloud-schema.js";

const DRIVE = "starkeep-drive";
const APP = "app";
const FILES = FILE_RECORDS_TABLE_INFO.name;
const NAMESPACE = {
  appId: APP,
  filesEnabled: true,
  tableNames: [FILES],
  tables: [FILE_RECORDS_TABLE_INFO],
} as unknown as AppSyncableNamespace;
const namespaces = { get: () => NAMESPACE, list: () => [NAMESPACE] };

/** More photos than one walk reads rows. */
const PHOTOS = 1_500;

interface Cost {
  statements: number;
  /** File rows that the database returned. */
  rows: number;
  /** Questions to object storage. */
  questions: number;
}

const pg = new PGlite();
afterAll(() => pg.close());

let cost: Cost;
let missing: ReadonlySet<string> = new Set();
let now = 1_700_000_000_000;
const clockOf = (nodeId: string) =>
  createHLCClock({ nodeId, wallClockFunction: () => (now += 10) });
const cloudClock = clockOf("cloud");

const storage = new MockObjectStorageAdapter();
storage.has = async (key) => {
  cost.questions += 1;
  return !missing.has(key);
};

function client(): DatabaseClient {
  return guardSingleFlight(
    guardNodeWatermarks({
      async query(text, values) {
        const { rows } = await pg.query<Record<string, unknown>>(text, values as unknown[], {
          parsers: PG_RAW_PARSERS,
        });
        if (!/^(begin|commit|rollback)/i.test(text.trim())) cost.statements += 1;
        if (/^select \* from/.test(text) && /"records"|_starkeep_sync_records"/.test(text)) {
          cost.rows += rows.length;
        }
        return { rows };
      },
      async end() {},
    }),
    { onOverlap: "throw" },
  );
}

/** One request to the Drive channel, on instances of its own, as in the cloud. */
async function drive(request: SyncExchangeRequest) {
  cost = { statements: 0, rows: 0, questions: 0 };
  const db = new AuroraDsqlDatabaseAdapter(
    { hostname: "pglite", region: "local" },
    { createClient: async () => client() },
    "u",
  );
  await db.init();
  cost.statements = 0;
  return createInProcessSyncTransport({
    databaseAdapter: db,
    clock: cloudClock,
    objectStorage: storage,
    syncCommonRecords: true,
    byteCoverage: createDsqlByteCoverageStore(client(), DRIVE, "u"),
  }).exchange(request);
}

/** One request to an app's own channel. */
async function appChannel(request: SyncExchangeRequest) {
  cost = { statements: 0, rows: 0, questions: 0 };
  return createInProcessSyncTransport({
    databaseAdapter: {} as never,
    clock: cloudClock,
    objectStorage: storage,
    syncCommonRecords: false,
    appSyncableSource: {
      namespaces: namespaces as never,
      applier: new DsqlAppSyncableApplier(client(), namespaces as never, "u"),
    },
    byteCoverage: createDsqlByteCoverageStore(client(), APP, "u"),
  }).exchange(request);
}

/** What the devices hold, so that every measured request is an idle one. */
let everything: Watermarks = {};

/** Asks until the bytes watermark rests. Returns the sum, and the next idle request's cost. */
async function rest(channel = drive, watermarks = everything) {
  const sum = { requests: 0, statements: 0, rows: 0, questions: 0 };
  for (let before = ""; ; ) {
    const { responderByteWatermarks } = await channel({ watermarks });
    const after = JSON.stringify(Object.entries(responderByteWatermarks!).sort());
    if (after === before) return { sum, idle: { ...cost }, mark: responderByteWatermarks! };
    before = after;
    sum.requests += 1;
    sum.statements += cost.statements;
    sum.rows += cost.rows;
    sum.questions += cost.questions;
  }
}

const photos = new Map<string, DataRecord[]>();

async function addPhotos(author: string): Promise<void> {
  const clock = clockOf(author);
  const added = Array.from({ length: PHOTOS }, (_, i) =>
    createDataRecord(
      {
        type: "image/jpeg",
        originAppId: "photos",
        contentHash: `${author}${i}`.padEnd(64, "0"),
        objectStorageKey: `common-data/image/${author}${i}`,
        mimeType: "image/jpeg",
        sizeBytes: 3_000_000,
        originalFilename: `IMG_${i}.jpg`,
      },
      clock,
    ),
  );
  for (let i = 0; i < PHOTOS; i += 500) {
    const records = added.slice(i, i + 500);
    everything = (await drive({ watermarks: everything, records })).responderWatermarks;
  }
  photos.set(author, added);
}

const forgetWalk = (app: string) =>
  pg.exec(`DELETE FROM app_data.${app.replace("-", "_")}___starkeep_byte_coverage`);
const keys = (records: readonly DataRecord[]) => new Set(records.map((r) => r.objectStorageKey));

beforeAll(async () => {
  await createCloudSchema(pg);
  const fileColumns = FILE_RECORDS_COLUMNS.map(
    (c) => `${c.name} ${c.type} ${c.notNull ? "NOT NULL" : ""}`,
  );
  const coverage = `(user_id text NOT NULL, node_id text NOT NULL, hlc text NOT NULL,
    PRIMARY KEY (user_id, node_id))`;
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS app_data;
    CREATE TABLE app_data.starkeep_drive___starkeep_byte_coverage ${coverage};
    CREATE TABLE app_data.${APP}___starkeep_byte_coverage ${coverage};
    CREATE TABLE app_data.${APP}__${FILES} (user_id TEXT NOT NULL, ${fileColumns.join(", ")},
      updated_at TEXT NOT NULL, node_id TEXT NOT NULL, deleted_at TEXT, PRIMARY KEY (user_id, id));
  `);
  await createAppNodeWatermarks(pg, `app_data.${APP}__`);
  await addPhotos("a");
}, 120_000);

describe("an idle exchange", () => {
  it("costs the same wherever and however many files the cloud lacks", async () => {
    const all = photos.get("a")!;
    const cases: [string, readonly DataRecord[]][] = [
      ["the oldest", all.slice(0, 1)],
      ["one in the middle", all.slice(750, 751)],
      ["one with 100 photos after it", all.slice(-101, -100)],
      ["one with 10 photos after it", all.slice(-11, -10)],
      ["the 680 oldest", all.slice(0, 680)],
      ["every second", all.filter((_, i) => i % 2 === 0)],
      ["all", all],
    ];
    const found: Record<string, Cost> = {};
    for (const [name, lost] of cases) {
      missing = keys(lost);
      await forgetWalk(DRIVE);
      found[name] = (await rest()).idle;
    }
    // The missing file's row, and the one that tells there are more.
    const expected = { statements: 4, rows: 2, questions: 1 };
    expect(found).toEqual(Object.fromEntries(cases.map(([name]) => [name, expected])));

    missing = keys(all.slice(-1));
    await forgetWalk(DRIVE);
    expect((await rest()).idle).toEqual({ statements: 4, rows: 1, questions: 1 });
  }, 120_000);

  it("reads no row and asks nothing when every file is there", async () => {
    missing = new Set();
    await forgetWalk(DRIVE);
    expect((await rest()).idle).toEqual({ statements: 3, rows: 0, questions: 0 });
  }, 120_000);

  it("costs the same on an app's own channel", async () => {
    const clock = clockOf("a");
    const rows = Array.from({ length: PHOTOS }, (_, i) => {
      const timestamp = clock.now();
      const at = serializeHLC(timestamp);
      const key = `apps/${APP}/u/f${i}`;
      const row = {
        id: `f${i}`,
        object_storage_key: key,
        content_hash: `f${i}`,
        mime_type: null,
        size_bytes: 1,
        original_filename: `f${i}`,
        origin_app_id: APP,
        created_at: at,
        updated_at: at,
        node_id: "a",
        deleted_at: null,
      };
      return { timestamp, appId: APP, table: FILES, op: "insert" as const, row };
    });
    missing = new Set([`apps/${APP}/u/f0`]);
    let held: Watermarks = {};
    for (let i = 0; i < PHOTOS; i += 500) {
      const appSyncableRows = rows.slice(i, i + 500);
      held = (await appChannel({ watermarks: held, appSyncableRows })).responderWatermarks;
    }
    expect((await rest(appChannel, held)).idle).toEqual({ statements: 3, rows: 2, questions: 1 });
  }, 120_000);
});

describe("the exchanges that pass the files", () => {
  it("read about as many rows as they pass", async () => {
    const all = photos.get("a")!;
    missing = new Set();
    await forgetWalk(DRIVE);
    const first = await rest();
    expect(first.mark).toEqual({ a: all.at(-1)!.updatedAt });

    /** The sum from the arrival of a photo's file, the last one to arrive, to rest. */
    const arrival = async (photo: DataRecord) => {
      missing = keys([photo]);
      await forgetWalk(DRIVE);
      await rest();
      missing = new Set();
      const { sum, mark } = await rest();
      expect(mark).toEqual(first.mark);
      return sum;
    };
    const oldest = await arrival(all[0]!);
    const nearTheEnd = await arrival(all.at(-101)!);
    const newest = await arrival(all.at(-1)!);

    // A walk that reads one page of 1,000 rows in each exchange takes as many
    // requests and questions. It takes 36 statements and 4,418 rows for all
    // photos, 6 statements and 101 rows for the last 101, and the same as here for
    // the newest alone.
    const all1500 = { requests: 6, statements: 42, rows: 1_516, questions: 1_500 };
    expect(first.sum).toEqual(all1500);
    expect(oldest).toEqual(all1500);
    expect(nearTheEnd).toEqual({ requests: 1, statements: 7, rows: 102, questions: 101 });
    expect(newest).toEqual({ requests: 1, statements: 6, rows: 1, questions: 1 });
  }, 120_000);
});

describe("an idle exchange with three authors", () => {
  it("reads and asks once for each author with a missing file", async () => {
    await addPhotos("b");
    await addPhotos("c");
    const oldest = (author: string) => photos.get(author)!.slice(0, 1);
    missing = keys(["a", "b", "c"].flatMap(oldest));
    await forgetWalk(DRIVE);
    expect((await rest()).idle).toEqual({ statements: 6, rows: 6, questions: 3 });

    missing = keys(oldest("a"));
    await forgetWalk(DRIVE);
    expect((await rest()).idle).toEqual({ statements: 4, rows: 2, questions: 1 });
  }, 120_000);
});
