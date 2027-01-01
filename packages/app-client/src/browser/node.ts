/**
 * The browser node (STA-95): one member's offline copy of one app's data, in
 * a SQLite replica in the origin-private file system, synced on two channels.
 *
 * - **The app's own channel** carries the app's private rows, scoped to the
 *   app's namespace, as the phone's private channel does (`createMobileNode`
 *   in starkeep-apps).
 * - **Drive's channel** carries the common records. The data server narrows a
 *   browser key's Drive exchange to the app's granted types, so the node keeps
 *   every record it receives.
 *
 * Both channels elide every file: a record's row and metadata arrive without
 * its bytes, and file reads stay online. Both post to
 * `<base>/apps/<appId>/sync/exchange`, Drive's with the channel header, since
 * an app's own address serves only the app's own paths.
 */
import {
  createHLCClock,
  deserializeHLC,
  DEFAULT_STAND_IN_STANDARDS,
  generateId,
  grantsOfAppAccess,
  maxHLC,
  parseAppAccess,
  type AppAccess,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import {
  appSyncableNamespaceTables,
  createAppSyncableTables,
  createReservedFileRecordsTable,
  createSharedCopyTables,
  registerAppSyncableNamespace,
  sharedCopyTableName,
  sqliteCompiler,
  upsertAppSyncableNamespace,
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  SqliteDatabaseAdapter,
  type AppSyncableDeclaration,
  type SqliteDriver,
} from "@starkeep/storage-sqlite";
import {
  adapterRecordStore,
  createAppSpecificFactory,
  sharedTableInfo,
  type AppSpecificOperations,
  type CommonRecordRouteContext,
} from "@starkeep/common-data-api";
import {
  createChannelSyncStateStore,
  createHttpSyncTransport,
  createSharedEntriesTransport,
  createSqliteSyncStateStore,
  createSqliteUploadQueueStore,
  createSyncEngine,
  type SyncEngine,
  type SyncResult,
} from "@starkeep/sync-engine";
import type { ObjectStorageAdapter } from "@starkeep/storage-adapter";
import type { OfflineSharedTable } from "./manifest.js";
import { createSharedCopyOfBrowser, type SharedCopyOfBrowser } from "./shared-copy.js";
import { readFact, writeFact } from "./sql.js";

/** Drive's app id, whose channel carries the common records. */
export const DRIVE_CHANNEL = "starkeep-drive";

/** Holds nothing and accepts nothing: rows only, every file elided. */
export const NO_FILES: ObjectStorageAdapter = {
  init: async () => {},
  close: async () => {},
  healthCheck: async () => true,
  put: async (key) => {
    throw new Error(`the browser node keeps no files (put ${key})`);
  },
  putStream: async (key) => {
    throw new Error(`the browser node keeps no files (putStream ${key})`);
  },
  get: async () => null,
  getStream: async () => null,
  has: async () => false,
  stat: async () => null,
  setTags: async () => {},
  restoreObject: async () => "already-in-progress",
  delete: async () => {},
  list: async () => ({ keys: [], objects: [], isTruncated: false }) as never,
};

/** The replica's fact holding the app's last known access. */
const ACCESS_FACT = "app_access";

const ELIDE_EVERY_FILE = {
  decide: () => ({ decision: "elide" as const, reason: "above-ceiling" as const }),
};

/** Signs one exchange on a channel: the app's own id, or Drive's. */
export type ExchangeSigner = (
  channel: string,
  path: string,
  body: string,
) => Promise<Record<string, string>>;

export interface BrowserNodeOptions {
  driver: SqliteDriver;
  /** The replica's file in the pool. */
  path: string;
  /**
   * This replica's HLC node id. Omitted, the replica keeps one of its own, made
   * on first open, so every reopen authors as the same node.
   */
  nodeId?: string;
  appId: string;
  declaration: AppSyncableDeclaration;
  /** The shared tables that the manifest marks with `offline`. */
  sharedTables?: readonly OfflineSharedTable[];
  /** A sync changed a shared entry, a right or a name. */
  onSharedChange?: () => void;
  userId: string;
  /**
   * The origin the page loaded from, such as `https://dice.cloud.example.com`.
   * Omitted, the node keeps the copy and runs no engine.
   */
  cloudOrigin?: string;
  sign?: ExchangeSigner;
  fetch?: typeof globalThis.fetch;
  /**
   * The app's installed grants and label keys, as the session probe answered
   * them. The replica keeps the last one it learned; with none learned, the
   * common-record routes go to the data proxy.
   */
  access?: AppAccess;
}

export interface BrowserNode {
  /** The replica's HLC node id, which a change notice names when this copy's exchange made the change. */
  readonly nodeId: string;
  readonly adapter: SqliteDatabaseAdapter;
  /** The row API over the replica, as the data servers serve it. */
  readonly view: AppSpecificOperations | null;
  /** The app's shared entries, or null for an app that marks no shared table. */
  readonly shared: SharedCopyOfBrowser | null;
  /** One sync of the app's own channel, with the shared entries. Null without a cloud. */
  readonly syncApp: (() => Promise<SyncResult>) | null;
  /**
   * Give the open replica the tables and fields of `declaration` that it lacks,
   * as when a tab with a newer version of the app opens beside this copy's tab.
   * The declaration holds the replica's own tables too, because it replaces
   * their entry in the registry.
   */
  addTables(declaration: AppSyncableDeclaration): Promise<void>;
  /**
   * The common-record routes over the replica, as the local data server
   * answers them, or null while the node knows no access for the app.
   */
  readonly commonRecords: CommonRecordRouteContext | null;
  /** Whether the app's last known access names common data. True while nothing is known. */
  readonly usesCommonData: boolean;
  /** Check later writes against `access`, and keep it for the next open. */
  setAccess(access: AppAccess): void;
  /** The app's own channel, or null without a cloud. */
  readonly appEngine: SyncEngine | null;
  /** Drive's channel, or null without a cloud. */
  readonly driveEngine: SyncEngine | null;
  close(): Promise<void>;
}

/** The node id the replica keeps for itself. */
function replicaNodeId(raw: ReturnType<SqliteDatabaseAdapter["getRawDatabase"]>): string {
  const found = readFact(raw, "node_id");
  if (found) return found;
  const id = generateId();
  writeFact(raw, "node_id", id);
  return id;
}

/**
 * Whether the cloud holds every change that this copy made before the sync. A
 * repair that stays behind brings back older rows, so it leaves none unsent.
 */
export function changesSent(result: SyncResult): boolean {
  if (result.stalled || result.refusedAuthors) return false;
  return result.complete || result.repairError !== undefined;
}

export async function createBrowserNode(o: BrowserNodeOptions): Promise<BrowserNode> {
  const adapter = new SqliteDatabaseAdapter({
    path: o.path,
    driver: o.driver,
    // The offline copy holds rows alone; see NO_FILES.
    migrate: { objects: "none" },
  });
  await adapter.init();
  const raw = adapter.getRawDatabase();
  const sharedTables = o.sharedTables ?? [];
  const register = (declaration: AppSyncableDeclaration) => {
    if (sharedTables.length === 0) {
      return registerAppSyncableNamespace(raw, o.appId, declaration);
    }
    // One write of the registry, because a registry without the shared tables in
    // between makes every copy load again.
    createAppSyncableTables(raw, o.appId, declaration.tables);
    if (declaration.files) createReservedFileRecordsTable(raw, o.appId);
    createSharedCopyTables(raw, o.appId, sharedTables);
    const own = appSyncableNamespaceTables(raw, o.appId, declaration);
    const infos = sharedTables.map(sharedTableInfo);
    upsertAppSyncableNamespace(raw, o.appId, own, declaration.files === true, infos);
  };
  register(o.declaration);
  const all = new SqliteAppSyncableNamespaceStore(raw);
  const only = {
    get: (id: string) => (id === o.appId ? all.get(id) : null),
    list: () => all.list().filter((ns) => ns.appId === o.appId),
  };
  const applier = new SqliteAppSyncableApplier(raw, only);
  const driveState = createSqliteSyncStateStore({ db: raw });
  const nodeId = o.nodeId ?? replicaNodeId(raw);
  // The clock starts again with each worker. It has to stay above every time
  // that this copy gave a change, or the cloud takes later changes for ones that
  // it has. A stored row's time only rises, so the highest one is above them all.
  // The clock takes over that one alone: a clock that runs ahead has 65,536
  // steps in all, and `receive` uses one for each time it is given.
  const newestTime = async (): Promise<HLCTimestamp | undefined> => {
    const byTable = await Promise.all([
      adapter.getNodeWatermarks(),
      adapter.getLabelNodeWatermarks(),
      ...only
        .list()
        .flatMap((ns) => ns.tables.map((t) => applier.getNodeWatermarks(o.appId, t.name))),
    ]);
    const held = byTable.flatMap((byWriter) => Object.values(byWriter));
    return held.length > 0 ? held.reduce((a, b) => maxHLC(a, b)) : undefined;
  };
  const initialState = await newestTime();
  const clock = createHLCClock({ nodeId, ...(initialState ? { initialState } : {}) });

  // The times of shared entries come from other people, so they have a clock of their own.
  const newestShared = sharedTables.flatMap(({ name }) => {
    const query = sqliteCompiler
      .selectFrom(sharedCopyTableName(o.appId, name))
      .select((eb) => eb.fn.max("updated_at").as("newest"))
      .compile();
    const { newest } = raw.prepare(query.sql).get() as { newest: string | null };
    return newest === null ? [] : [newest];
  });
  const sharedState = newestShared.length > 0 ? newestShared.sort().at(-1)! : null;
  const shared =
    sharedTables.length === 0
      ? null
      : createSharedCopyOfBrowser({
          db: raw,
          appId: o.appId,
          personId: o.userId,
          clock: createHLCClock({
            nodeId,
            ...(sharedState ? { initialState: deserializeHLC(sharedState) } : {}),
          }),
          onChange: () => o.onSharedChange?.(),
        });

  const transport = (channel: string) =>
    createHttpSyncTransport({
      baseUrl: `${o.cloudOrigin}/apps/${o.appId}`,
      ...(o.fetch ? { fetch: o.fetch } : {}),
      ...(o.sign
        ? {
            signRequest: (_method: string, path: string, body: string) =>
              o.sign!(channel, path, body),
          }
        : {}),
    });

  const plain = o.cloudOrigin ? transport(o.appId) : null;
  const withShared = plain && shared ? createSharedEntriesTransport(plain, shared.part) : null;
  const appEngine = o.cloudOrigin
    ? createSyncEngine({
        localDatabaseAdapter: adapter,
        localObjectStorage: NO_FILES,
        remoteObjectStorage: NO_FILES,
        transport: withShared ?? plain!,
        clock,
        syncState: createChannelSyncStateStore(raw, driveState, o.appId),
        syncCommonRecords: false,
        residency: ELIDE_EVERY_FILE,
        uploadQueue: createSqliteUploadQueueStore({ db: raw, channel: o.appId }),
        repairAuthor: nodeId,
        appSyncableSource: { namespaces: only, applier },
      })
    : null;
  const driveEngine = o.cloudOrigin
    ? createSyncEngine({
        localDatabaseAdapter: adapter,
        localObjectStorage: NO_FILES,
        remoteObjectStorage: NO_FILES,
        transport: transport(DRIVE_CHANNEL),
        clock,
        syncState: driveState,
        residency: ELIDE_EVERY_FILE,
        uploadQueue: createSqliteUploadQueueStore({ db: raw, channel: DRIVE_CHANNEL }),
        repairAuthor: nodeId,
      })
    : null;

  const appSpecific = createAppSpecificFactory({
    namespace: only,
    applier,
    fileStorage: NO_FILES,
    clock,
    userId: () => o.userId,
  });
  const openView = () => {
    if (only.get(o.appId)?.tables.length === 0) return null;
    const opened = appSpecific({ subjectType: "app", subjectId: o.appId });
    if (!opened) throw new Error(`${o.appId} declares no app-specific tables`);
    return opened;
  };
  let view = openView();

  let commonRecords: CommonRecordRouteContext | null = null;
  let usesCommonData = true;
  const learn = (access: AppAccess) => {
    usesCommonData = access.grants.length > 0;
    commonRecords = commonRecordContext(adapter, clock, nodeId, o.appId, access);
  };
  const setAccess = (access: AppAccess) => {
    writeFact(raw, ACCESS_FACT, JSON.stringify(access));
    learn(access);
  };
  if (o.access) setAccess(o.access);
  else {
    const cached = readFact(raw, ACCESS_FACT);
    const access = cached ? parseAppAccess(JSON.parse(cached)) : null;
    if (access) learn(access);
  }

  return {
    nodeId,
    adapter,
    get view() {
      return view;
    },
    shared,
    syncApp: appEngine
      ? () =>
          withShared
            ? withShared.sync(() => appEngine.sync(), { aborted: false })
            : appEngine.sync()
      : null,
    async addTables(declaration) {
      register(declaration);
      // A view knows the tables of the moment when it opened.
      view = openView();
      // The replica can hold rows of a table that the declaration at its open
      // did not name, and the clock has not seen their times.
      const newest = await newestTime();
      if (newest) clock.receive(newest);
    },
    get commonRecords() {
      return commonRecords;
    },
    get usesCommonData() {
      return usesCommonData;
    },
    setAccess,
    appEngine,
    driveEngine,
    close: () => adapter.close(),
  };
}

/**
 * The common-record routes' view of the replica. The copy keeps no bytes, so
 * every record answers `absent`, with no path and no URL; file reads go to the
 * data proxy.
 */
function commonRecordContext(
  adapter: SqliteDatabaseAdapter,
  clock: ReturnType<typeof createHLCClock>,
  copyId: string,
  appId: string,
  access: AppAccess,
): CommonRecordRouteContext {
  const grants = grantsOfAppAccess(access);
  const keys = new Set(access.labelKeys);
  return {
    appId,
    copyId,
    grants: () => grants,
    declaredLabelKeys: () => keys,
    database: adapter,
    records: adapterRecordStore(adapter, clock),
    clock,
    standards: () => DEFAULT_STAND_IN_STANDARDS,
    files: { has: async () => false, resolvePath: async () => null },
  };
}
