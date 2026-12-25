/**
 * A member's devices and cloud for the tests of the merge by field: real
 * SQLite stores, the row API that apps use, the real sync engine and the real
 * responder. Every exchange crosses the wire as JSON.
 */
import { DatabaseSync } from "node:sqlite";
import { createAppSpecificFactory } from "@starkeep/common-data-api";
import { createHLCClock } from "@starkeep/protocol-primitives";
import { MockDatabaseAdapter, MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import {
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  appSyncableTableName,
  initializeLocalSchema,
  registerAppSyncableNamespace,
} from "@starkeep/storage-sqlite";
import {
  createInProcessSyncTransport,
  createSyncEngine,
  type AppSyncableNamespace,
  type AppSyncableNamespaceStore,
  type SyncExchangeRequest,
  type SyncExchangeResponse,
  type SyncTransport,
} from "@starkeep/sync-engine";
import { createMemorySyncStateStore } from "../../../sync-engine/__tests__/sync-test-harness/memory-sync-state.js";

export type Row = Record<string, unknown>;

const APP = "todo";
const TABLE = "todos";
const FULL_NAME = appSyncableTableName(APP, TABLE);
const COLUMN = "_starkeep_field_hlcs";
const DECLARATION = {
  tables: [
    {
      name: TABLE,
      columns: [
        { name: "id", type: "text", primaryKey: true, notNull: true },
        { name: "title", type: "text" },
        { name: "due", type: "timestamp" },
        { name: "done", type: "boolean" },
        { name: "rank", type: "integer" },
      ],
    },
  ],
};
/** The app's fields. */
export const FIELDS = ["title", "due", "done", "rank"] as const;

/** The time that every device's clock follows, each with its own offset. */
export const time = { now: 1_700_000_000_000 };

/**
 * One device, or the cloud. An `old` one runs a version from before the merge:
 * its table has neither the column nor the mark, so its store keeps the later
 * row and its cloud names no merged table.
 */
export function createNode(
  nodeId: string,
  options: { readonly version?: "new" | "old"; readonly skewMs?: number } = {},
) {
  const db = new DatabaseSync(":memory:");
  initializeLocalSchema(db);
  const register = () => registerAppSyncableNamespace(db, APP, DECLARATION as never);
  register();
  /** Whether the registry says that this store merges the table. */
  let merges = options.version !== "old";
  if (!merges) db.exec(`ALTER TABLE ${FULL_NAME} DROP COLUMN ${COLUMN}`);
  const registry = new SqliteAppSyncableNamespaceStore(db);
  const asMarked = (ns: AppSyncableNamespace): AppSyncableNamespace =>
    merges ? ns : { ...ns, tables: ns.tables.map(({ fieldHlcs: _mark, ...table }) => table) };
  const namespaces: AppSyncableNamespaceStore = {
    get: (appId) => {
      const ns = registry.get(appId);
      return ns && asMarked(ns);
    },
    list: () => registry.list().map(asMarked),
  };
  const applier = new SqliteAppSyncableApplier(db, namespaces);
  const clock = createHLCClock({
    nodeId,
    wallClockFunction: () => time.now + (options.skewMs ?? 0),
  });
  const view = createAppSpecificFactory({
    namespace: namespaces,
    applier,
    fileStorage: {} as never,
    clock,
    userId: () => "u",
  })({ subjectType: "app", subjectId: APP } as never)!;
  /** Prepared for each read, because an update adds a column. */
  const select = (rest: string) => db.prepare(`SELECT * FROM ${FULL_NAME} ${rest}`);
  return {
    nodeId,
    clock,
    source: { namespaces, applier },
    records: new MockDatabaseAdapter(),
    files: new MockObjectStorageAdapter(),
    /** Install the version that merges on an `old` node. */
    update: () => {
      register();
      merges = true;
    },
    /** Go back to a version from before the merge. The table keeps its column. */
    goBack: () => void (merges = false),
    post: (row: Row) => view.insertRow(TABLE, row),
    patch: (id: string, patch: Row) => view.updateRow(TABLE, { id }, patch),
    remove: (id: string) => view.deleteRow(TABLE, { id }),
    /** What the app reads. */
    read: async (): Promise<Row[]> => {
      const page = await view.query(TABLE, { order: "id.asc" } as never);
      return ((page as { rows: Row[] }).rows ?? []).map((row) =>
        Object.fromEntries(["id", ...FIELDS].map((name) => [name, row[name]])),
      );
    },
    /** The stored row with the platform's columns, deleted or not. */
    stored: (id: string) => select("WHERE id = ?").get(id) as Row | undefined,
    /** Every stored row, deleted ones included. */
    all: () => select("ORDER BY id").all() as Row[],
  };
}
export type Node = ReturnType<typeof createNode>;

/** What crossed the wire, and a way to lose an answer after the cloud stored the request. */
export interface Wire {
  readonly sent: Row[];
  readonly received: Row[];
  loseAnswer: () => boolean;
}

/** The sync between one device and the cloud, as the device's engine runs it. */
export function connect(
  device: Node,
  cloud: Node,
  options: {
    readonly maxItems?: number;
    /** Change an answer on its way to the device. */
    readonly answer?: (response: SyncExchangeResponse) => SyncExchangeResponse;
  } = {},
) {
  const inner = createInProcessSyncTransport({
    databaseAdapter: cloud.records,
    clock: cloud.clock,
    objectStorage: cloud.files,
    syncCommonRecords: false,
    appSyncableSource: cloud.source,
  });
  const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const wire: Wire = { sent: [], received: [], loseAnswer: () => false };
  const transport: SyncTransport = {
    ...inner,
    async exchange(request: SyncExchangeRequest) {
      wire.sent.push(...((request.appSyncableRows ?? []) as unknown as Row[]));
      const response = json(await inner.exchange(json(request)));
      if (wire.loseAnswer()) throw new Error("the answer got lost");
      wire.received.push(...(response.appSyncableRows as unknown as Row[]));
      return options.answer ? options.answer(response) : response;
    },
  };
  const engine = createSyncEngine({
    localDatabaseAdapter: device.records,
    localObjectStorage: device.files,
    remoteObjectStorage: cloud.files,
    transport,
    clock: device.clock,
    syncState: createMemorySyncStateStore(),
    syncCommonRecords: false,
    appSyncableSource: device.source,
    ...(options.maxItems === undefined ? {} : { maxItems: options.maxItems }),
  });
  return {
    wire,
    async sync() {
      time.now += 10;
      return engine.sync();
    },
  };
}
export type Link = ReturnType<typeof connect>;
