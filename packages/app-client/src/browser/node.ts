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
 * The app's own channel also carries the entries that the users of the app keep
 * together, for an app that marks such a table with `offline` (STA-675). Each
 * exchange that pushes no own row takes them along, so they cost no request more
 * (`shared-copy.ts`).
 *
 * Both channels elide every file: a record's row and metadata arrive without
 * its bytes, and file reads stay online. Both post to
 * `<base>/apps/<appId>/sync/exchange`, Drive's with the channel header, since
 * an app's own address serves only the app's own paths.
 */
import {
  createHLCClock,
  DEFAULT_STAND_IN_STANDARDS,
  generateId,
  grantsOfAppAccess,
  maxHLC,
  NO_COMMON_DATA,
  parseAppAccess,
  type AppAccess,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import {
  countSharedCopies,
  emptyLog,
  registerAppSyncableNamespace,
  removeSharedCopies,
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  SqliteDatabaseAdapter,
  type AppSyncableDeclaration,
  type SentSharedSets,
  type SqliteDriver,
} from "@starkeep/storage-sqlite";
import {
  adapterRecordStore,
  createAppSpecificFactory,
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
  SyncRefusedError,
  type SyncEngine,
  type SyncResult,
} from "@starkeep/sync-engine";
import type { ObjectStorageAdapter } from "@starkeep/storage-adapter";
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
  /** A shared entry, a right, a name or the list of refused changes differs from before. */
  onSharedChange?: () => void;
}

/** What one sync of the app's own channel did. */
export interface AppChannelSync {
  readonly result: SyncResult;
  /** Why the shared entries did not sync, after the own rows did. */
  readonly sharedError?: unknown;
}

export interface BrowserNode {
  /** The replica's HLC node id, which a change notice names when this copy's exchange made the change. */
  readonly nodeId: string;
  readonly adapter: SqliteDatabaseAdapter;
  /**
   * The row API over the replica, as the data servers serve it. Null for an app
   * that keeps no rows of a single person.
   */
  readonly view: AppSpecificOperations | null;
  /** The entries that the users of the app keep together, or null for an app that marks none. */
  readonly shared: SharedCopyOfBrowser | null;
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
  /** Check later writes against `access`, and keep it for the next open. */
  setAccess(access: AppAccess): void;
  /** The app's own channel, or null without a cloud. {@link syncApp} runs its syncs. */
  readonly appEngine: SyncEngine | null;
  /** One sync of the app's own channel, with the shared entries, or null without a cloud. */
  readonly syncApp: (() => Promise<AppChannelSync>) | null;
  /** Drive's channel, or null without a cloud. */
  readonly driveEngine: SyncEngine | null;
  /**
   * How many changes to common records this copy made that the cloud does not
   * hold, as the cloud last reported. Stops counting at `limit`.
   */
  waitingCommonChanges(limit: number): Promise<number>;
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

/** What one round on both channels did. */
export interface ChannelsRound {
  /** How many of the changes that waited before the round the cloud now holds. */
  readonly sent: number;
  /** Whether both channels brought and sent everything. */
  readonly complete: boolean;
  /** Why Drive's channel failed, after the app's own channel ended its part. */
  readonly driveError?: unknown;
  /** Why the shared entries did not sync. */
  readonly sharedError?: unknown;
}

/** Whether the app's installed access, as far as the copy knows it, names any common data. */
export function mayUseCommonData(node: BrowserNode): boolean {
  const common = node.commonRecords;
  return !common || common.grants().readableTypes.size > 0 || common.declaredLabelKeys().size > 0;
}

/**
 * One round on both channels: the app's rows, then Drive's records. `waiting`
 * is the number of changes that wait now. Each channel accounts for its own
 * part of them, so a refusal on Drive's channel leaves no sent row counted. One
 * change can move several common records, so their number says nothing about the
 * app's rows: while the app's own channel keeps one back, every change counts.
 *
 * The cloud refuses Drive's channel to an account without common data. With no
 * change to a common record waiting, that account misses nothing, and the round
 * ends as one on the app's own channel alone. Each round asks again, because a
 * cloud operator can give the account common data at any time.
 *
 * Throws what the app's own channel throws.
 */
export async function syncBothChannels(node: BrowserNode, waiting: number): Promise<ChannelsRound> {
  const common = waiting > 0 ? await node.waitingCommonChanges(waiting) : 0;
  const { result: app, sharedError } = await node.syncApp!();
  const failure = sharedError === undefined ? {} : { sharedError };
  const ownSent = changesSent(app) ? waiting - common : 0;
  const ownAlone = { sent: ownSent, complete: app.complete, ...failure };
  if (common === 0 && !mayUseCommonData(node)) return ownAlone;
  try {
    const drive = await node.driveEngine!.sync();
    const allSent = changesSent(app) && changesSent(drive);
    const complete = app.complete && drive.complete;
    return { sent: allSent ? waiting : ownSent, complete, ...failure };
  } catch (err) {
    const noCommonData = err instanceof SyncRefusedError && err.cloudCode === NO_COMMON_DATA;
    if (noCommonData && common === 0) return ownAlone;
    return { sent: ownSent, complete: false, driveError: err, ...failure };
  }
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
  registerAppSyncableNamespace(raw, o.appId, o.declaration);
  if (!o.declaration.shared?.some((table) => table.offline === true)) {
    // An update of the app took the last mark away, so the entries leave the copy.
    if (countSharedCopies(raw, o.appId).kept) removeSharedCopies(raw, o.appId);
    emptyLog(raw);
  }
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

  // A new version of the app in a second tab can bring the first shared table.
  let shared: SharedCopyOfBrowser | null = null;
  const openShared = (declaration: AppSyncableDeclaration) => {
    if (shared || !declaration.shared?.some((table) => table.offline === true)) return;
    shared = createSharedCopyOfBrowser({
      db: raw,
      appId: o.appId,
      personId: o.userId,
      nodeId,
      onChange: () => o.onSharedChange?.(),
    });
  };
  openShared(o.declaration);

  const appTransport = o.cloudOrigin
    ? createSharedEntriesTransport<SentSharedSets>(transport(o.appId), {
        request: (first) => shared?.part.request(first) ?? null,
        take: (sent, answer) => shared!.part.take(sent, answer),
        refused: () => shared?.part.refused(),
      })
    : null;
  const appEngine = appTransport
    ? createSyncEngine({
        localDatabaseAdapter: adapter,
        localObjectStorage: NO_FILES,
        remoteObjectStorage: NO_FILES,
        transport: appTransport,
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
  const setAccess = (access: AppAccess) => {
    writeFact(raw, ACCESS_FACT, JSON.stringify(access));
    commonRecords = commonRecordContext(adapter, clock, nodeId, o.appId, access);
  };
  if (o.access) setAccess(o.access);
  else {
    const cached = readFact(raw, ACCESS_FACT);
    const access = cached ? parseAppAccess(JSON.parse(cached)) : null;
    if (access) commonRecords = commonRecordContext(adapter, clock, nodeId, o.appId, access);
  }

  return {
    nodeId,
    adapter,
    get view() {
      return view;
    },
    async addTables(declaration) {
      registerAppSyncableNamespace(raw, o.appId, declaration);
      openShared(declaration);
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
    setAccess,
    appEngine,
    get shared() {
      return shared;
    },
    syncApp: appEngine
      ? async () => {
          let result: SyncResult | undefined;
          const own = async () => (result = await appEngine.sync());
          // An app without shared entries syncs as if this step were not there.
          if (!shared) return { result: await own() };
          try {
            await appTransport!.sync(own, { aborted: false });
          } catch (sharedError) {
            if (!result) throw sharedError;
            return { result, sharedError };
          }
          // The cloud may say nothing about the shared entries, as during a reinstall.
          const complete = result!.complete && appTransport!.inStep;
          return { result: { ...result!, complete } };
        }
      : null,
    driveEngine,
    async waitingCommonChanges(limit) {
      const reported = (await driveState.getPeerWatermarks())[nodeId];
      // Another writer's rows came from the cloud, so each counts as held there.
      const beyond = (held: Record<string, HLCTimestamp>) => {
        const { [nodeId]: _own, ...others } = held;
        return reported ? { ...others, [nodeId]: reported } : others;
      };
      const records = await adapter.querySince(beyond(await adapter.getNodeWatermarks()), limit);
      const labels = await adapter.queryLabelsSince(
        beyond(await adapter.getLabelNodeWatermarks()),
        limit,
      );
      return Math.min(limit, records.rows.length + labels.rows.length);
    },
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
