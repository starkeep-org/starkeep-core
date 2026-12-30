/**
 * The cloud's store on Postgres and devices with SQLite, joined by the real
 * sync engine, for the tests of the size of one answer. A refusal stands in for
 * the function, which answers with at most 6 MB.
 */
import type { PGlite } from "@electric-sql/pglite";
import {
  createHLCClock,
  serializeHLC,
  type HLCClock,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import { MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import {
  createInProcessSyncTransport,
  createSyncEngine,
  type AppSyncableNamespace,
  type AppSyncableRowEntry,
  type ScanCapableApplier,
  type SyncExchangeRequest,
  type SyncExchangeResponse,
} from "@starkeep/sync-engine";
import {
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  SqliteDatabaseAdapter,
  appSyncableTableName,
  registerAppSyncableNamespace,
} from "../../storage-sqlite/src/index.js";
import { nodeSqliteDriver } from "../../storage-sqlite/src/node-entry.js";
import { createMemorySyncStateStore } from "../../sync-engine/__tests__/sync-test-harness/memory-sync-state.js";
import { DsqlAppSyncableApplier } from "../src/app-syncable/apply.js";
import { guardNodeWatermarks } from "../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../src/pg-timestamps.js";
import { guardSingleFlight } from "../src/single-flight.js";
import { createAppNodeWatermarks, createCloudSchema } from "./pg-cloud-schema.js";
import { dropAllUserSchemas } from "./pglite-reset.js";

export const APP = "app";
export const TABLES = ["albums", "photos"] as const;
export type Table = (typeof TABLES)[number];
/** What the function can send. */
export const FUNCTION_LIMIT = 6 * 1024 * 1024;

const COLUMNS = [
  { name: "id", type: "text", primaryKey: true, notNull: true },
  { name: "title", type: "text", primaryKey: false, notNull: false },
  { name: "note", type: "text", primaryKey: false, notNull: false },
] as const;
const NAMESPACE = {
  appId: APP,
  filesEnabled: false,
  tableNames: [...TABLES],
  tables: TABLES.map((name) => ({ name, pkColumns: ["id"], columns: COLUMNS })),
} as unknown as AppSyncableNamespace;
const namespaces = { get: () => NAMESPACE, list: () => [NAMESPACE] };

export interface Row {
  readonly id: string;
  readonly title: string | null;
  readonly note: string | null;
  readonly updated_at: string;
}

/** What the statements of the cloud brought and what its answers took. */
export interface Seen {
  statements: string[];
  /** The most bytes of the app's texts that one statement brought, and its rows. */
  mostText: { bytes: number; rows: number };
  answers: { bytes: number; rows: AppSyncableRowEntry[]; more: boolean }[];
}

export interface DeviceOptions {
  /** Changes a request before the cloud gets it. */
  readonly request?: (request: SyncExchangeRequest) => SyncExchangeRequest;
  /** Sees an answer before the device gets it. An error loses the answer. */
  readonly answer?: (
    answer: SyncExchangeResponse,
    request: SyncExchangeRequest,
  ) => void | Promise<void>;
}

/** Bytes of `answer` in the function's reply: the JSON as a text inside JSON. */
export const replyBytes = (answer: unknown): number =>
  Buffer.byteLength(JSON.stringify(JSON.stringify(answer)));

export async function createWorld(pg: PGlite) {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS app_data;
    ${TABLES.map(
      (t) => `CREATE TABLE app_data.${APP}__${t} (user_id TEXT NOT NULL, id TEXT NOT NULL,
        title TEXT, note TEXT, updated_at TEXT NOT NULL, node_id TEXT NOT NULL, deleted_at TEXT,
        PRIMARY KEY (user_id, id));
        CREATE INDEX ON app_data.${APP}__${t} (user_id, node_id, updated_at);`,
    ).join("\n")}`);
  await createAppNodeWatermarks(pg, `app_data.${APP}__`);

  let now = 1_700_000_000_000;
  const clockOf = (nodeId: string) =>
    createHLCClock({ nodeId, wallClockFunction: () => (now += 10) });
  const seen: Seen = { statements: [], mostText: { bytes: 0, rows: 0 }, answers: [] };
  /** Runs before each statement of the cloud, and may fail it. */
  const hooks = { before: async (_text: string): Promise<void> => {} };

  const client = guardSingleFlight(
    guardNodeWatermarks({
      async query(text: string, values?: unknown[]) {
        seen.statements.push(text);
        await hooks.before(text);
        const { rows } = await pg.query<Record<string, unknown>>(text, values, {
          parsers: PG_RAW_PARSERS,
        });
        const bytes = rows.reduce(
          (sum, r) =>
            sum +
            Buffer.byteLength(`${(r["title"] as string) ?? ""}${(r["note"] as string) ?? ""}`),
          0,
        );
        if (bytes > seen.mostText.bytes) seen.mostText = { bytes, rows: rows.length };
        return { rows };
      },
      async end() {},
    }),
    { onOverlap: "throw" },
  );

  const cloudClock = clockOf("cloud");
  /** One request's applier, as the broker builds it. */
  let applierOf = (): ScanCapableApplier =>
    new DsqlAppSyncableApplier(client, namespaces, "u") as unknown as ScanCapableApplier;

  async function answer(request: SyncExchangeRequest): Promise<SyncExchangeResponse> {
    const responder = createInProcessSyncTransport({
      databaseAdapter: {} as never,
      clock: cloudClock,
      objectStorage: new MockObjectStorageAdapter(),
      syncCommonRecords: false,
      appSyncableSource: { namespaces, applier: applierOf() },
    });
    const response = await responder.exchange(request);
    const bytes = replyBytes(response);
    seen.answers.push({
      bytes,
      rows: [...(response.appSyncableRows ?? [])],
      more: response.hasMore,
    });
    if (bytes > FUNCTION_LIMIT) throw new Error(`the function cannot send ${bytes} bytes`);
    return JSON.parse(JSON.stringify(response)) as SyncExchangeResponse;
  }

  /** Stores rows of one time, which another device sent, and raises their writer's mark. */
  async function store(
    at: HLCTimestamp,
    rows: readonly { table: Table; id: string; title: string; note?: string }[],
  ): Promise<void> {
    const time = serializeHLC(at);
    for (const { table, id, title, note } of rows) {
      await pg.query(
        `INSERT INTO app_data.${APP}__${table} VALUES ('u', $1, $2, $3, $4, $5, NULL)
         ON CONFLICT (user_id, id) DO UPDATE SET title = excluded.title, note = excluded.note,
           updated_at = excluded.updated_at, node_id = excluded.node_id`,
        [id, title, note ?? null, time, at.nodeId],
      );
    }
    for (const table of new Set(rows.map((r) => r.table))) {
      await pg.query(
        `INSERT INTO app_data.${APP}___starkeep_node_watermarks VALUES ('u', $1, $2, $3)
         ON CONFLICT (user_id, table_name, node_id) DO UPDATE SET updated_at = excluded.updated_at`,
        [table, at.nodeId, time],
      );
    }
  }

  /** Stores `count` rows of `table`, each with a time of its own. */
  async function fill(
    writer: HLCClock,
    count: number,
    title: (i: number) => string,
    { table = "photos" as Table, prefix = "row" } = {},
  ): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      const id = `${prefix}-${String(i).padStart(5, "0")}`;
      await store(writer.now(), [{ table, id, title: title(i) }]);
    }
  }

  async function createDevice(nodeId: string, options: DeviceOptions = {}) {
    const db = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
    await db.init();
    const raw = db.getRawDatabase();
    registerAppSyncableNamespace(raw, APP, {
      tables: TABLES.map((name) => ({ name, columns: COLUMNS })),
      files: false,
    } as never);
    const local = new SqliteAppSyncableNamespaceStore(raw);
    const applier = new SqliteAppSyncableApplier(raw, local);
    const clock = clockOf(nodeId);
    const engine = createSyncEngine({
      localDatabaseAdapter: db,
      localObjectStorage: new MockObjectStorageAdapter(),
      remoteObjectStorage: new MockObjectStorageAdapter(),
      transport: {
        async exchange(request) {
          const sent = JSON.parse(JSON.stringify(request)) as SyncExchangeRequest;
          const response = await answer(options.request?.(sent) ?? sent);
          await options.answer?.(response, request);
          return response;
        },
      },
      clock,
      syncState: createMemorySyncStateStore(),
      syncCommonRecords: false,
      appSyncableSource: { namespaces: local, applier },
    });
    return {
      engine,
      async add(id: string, title: string, table: Table = "albums"): Promise<void> {
        const timestamp = clock.now();
        await applier.apply({
          timestamp,
          appId: APP,
          table,
          op: "insert",
          row: { id, title, updated_at: serializeHLC(timestamp), deleted_at: null },
        });
      },
      rows: (table: Table): Row[] =>
        raw
          .prepare(
            `SELECT id, title, note, updated_at FROM ${appSyncableTableName(APP, table)} ORDER BY id`,
          )
          .all() as unknown as Row[],
    };
  }

  const cloudRows = async (table: Table): Promise<Row[]> =>
    (
      await pg.query<Row>(
        `SELECT id, title, note, updated_at FROM app_data.${APP}__${table} ORDER BY id COLLATE "C"`,
      )
    ).rows;

  return {
    seen,
    hooks,
    clockOf,
    answer,
    store,
    fill,
    createDevice,
    cloudRows,
    /** Changes the applier that each request gets, such as to one without a method. */
    changeApplier(change: (applier: ScanCapableApplier) => ScanCapableApplier) {
      const before = applierOf;
      applierOf = () => change(before());
    },
  };
}
export type World = Awaited<ReturnType<typeof createWorld>>;
export type Device = Awaited<ReturnType<World["createDevice"]>>;
