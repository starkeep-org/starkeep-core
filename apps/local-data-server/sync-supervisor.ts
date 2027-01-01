import type { RawDatabase } from "@starkeep/storage-adapter";
import {
  APP_NOT_ALLOWED,
  NO_COMMON_DATA,
  BytesDrainScheduler,
  DEPLOYMENT_SETTINGS_ROUTE,
  NoticeConnection,
  withUserToken,
  type AnyRecord,
  type CloudTokenSource,
  type LibrarySync,
  type NoticeConnectionOptions,
  type ReceivedChangeNotice,
} from "@starkeep/protocol-primitives";
import {
  HttpObjectStorageAdapter,
  SyncVersionMismatchError,
  blobCandidateForRecord,
  createHttpSyncTransport,
  createSharedEntriesTransport,
  createSqliteUploadQueueStore,
  createSyncEngine,
  createSyncVersionGate,
  type SharedEntriesPart,
  type SharedEntriesTransport,
  type SyncVersionUpdate,
} from "../../packages/sync-engine/src/index.js";
import type {
  ExchangeResult,
  SyncEngine,
  SyncOptions,
  SyncResult,
  SyncStateStore,
  AppSyncableNamespace,
  AppSyncableNamespaceStore,
  AppSyncableApplier,
  ScanCapableApplier,
  ResidencyHooks,
  SelfCheckOptions,
  UnstoredChange,
  VerifyResult,
} from "../../packages/sync-engine/src/types.js";
import type { UploaderStats } from "../../packages/sync-engine/src/uploader.js";
import type { DatabaseAdapter, ObjectStorageAdapter } from "@starkeep/storage-adapter";
import type { StarkeepSdk } from "../../packages/sdk/src/types.js";
import type { ReplicaProbe } from "../../packages/sync-engine/src/durability.js";
import { createPerAppSyncStateStore } from "./per-app-sync-state-store.js";
import { createEngineRunner, type EngineRunner } from "./engine-runner.js";
import { LOCAL_WATCHER_APP_ID } from "../../packages/admin-installer/src/iam.js";
import { TICKET_TOKEN_MIN_REMAINING_MS, noticeCloudClient } from "./notice-connection.js";

// In Node 24, allowing redirects clones the request and tees a streamed
// body. The unused branch retains every uploaded chunk. A presigned PUT
// targets one exact URL, so fail on a redirect and keep backpressure.
export const desktopSyncFetch: typeof globalThis.fetch = (input, init) =>
  globalThis.fetch(
    input,
    init?.method === "PUT" && init.body instanceof ReadableStream
      ? { ...init, redirect: "error" }
      : init,
  );

/**
 * The reserved app id of the Starkeep Drive channel — the single
 * channel that carries all common records. Mirrors
 * USER_DATA_OWNER_APP_ID in packages/admin-installer/src/iam.ts.
 */
export const DRIVE_APP_ID = "starkeep-drive";

/**
 * App ids that have no per-app cloud channel and therefore must never get a
 * per-app sync engine. The Drive engine carries their (common-data
 * only) writes; spinning a per-app channel for them would just produce a
 * permanent 403 loop because the cloud-side per-app IAM role doesn't exist.
 */
const NO_PER_APP_CHANNEL_APP_IDS: ReadonlySet<string> = new Set([
  DRIVE_APP_ID,
  LOCAL_WATCHER_APP_ID,
]);

/**
 * How long a one-off read from the cloud may take: the device record and the
 * deployment's settings. Node's `fetch` has no timeout of its own, and the
 * server awaits the device check at boot.
 */
const CLOUD_READ_TIMEOUT_MS = 10_000;

export interface AppRegistryEntry {
  readonly appId: string;
  readonly status: string;
}

export interface SyncSupervisorOptions {
  readonly sdk: StarkeepSdk;
  readonly databaseAdapter: DatabaseAdapter;
  readonly localObjectStorage: ObjectStorageAdapter;
  readonly localDb: RawDatabase;
  readonly cloudUrl: string;
  /**
   * Returns the current list of installed apps from the registry. The
   * supervisor calls it on startup and on `rescan()`.
   */
  readonly listInstalledApps: () => AppRegistryEntry[];
  readonly namespaceStore: AppSyncableNamespaceStore;
  readonly appApplier: AppSyncableApplier & ScanCapableApplier;
  readonly underlyingSyncStateStore: SyncStateStore;
  /** Idle interval between exchange ticks. A local write nudges an early tick. */
  readonly exchangeIntervalMs: number;
  /** Debounce window for local-change-recorded → exchange. */
  readonly nudgeDebounceMs: number;
  /**
   * Byte budget for one exchange round, passed through to every engine
   * (`SyncEngineOptions.maxBytes`). Engine default (25 MB) when omitted.
   *
   * The budget that binds on the Drive channel, which carries files. Per-app
   * channels mostly carry small rows and are bounded by {@link maxItems}
   * instead — which is why one pair of numbers suits every engine here and no
   * per-app knob is needed.
   */
  readonly maxBytes?: number;
  /**
   * Item cap for one exchange round, passed through to every engine
   * (`SyncEngineOptions.maxItems`). Engine default (1000) when omitted.
   */
  readonly maxItems?: number;
  /**
   * The residency decision, consulted before every inbound blob pull on every
   * channel, and the record of what landed. Handed to both the Drive engine
   * and each per-app engine, because both land bytes on the same disk.
   */
  readonly residency?: ResidencyHooks;
  /**
   * Work that follows each successful Drive-channel drain, on the same engine
   * and under the same exclusive use of it — the catalogue scan and the
   * acquisition pass, which fetch files a round declined and this node now
   * wants. A failure is logged and does not fail the drain.
   */
  readonly afterDriveDrain?: (
    engine: SyncEngine,
    signal: { readonly aborted: boolean },
  ) => Promise<void>;
  /**
   * This machine's sign-in, read at request time, or null when it is signed
   * out. While signed in, every call to the cloud carries the device client's
   * ID token and nothing else; the token names the person it syncs for. An
   * accessor rather than a value, because the sign-in changes while the server
   * runs. Signed out, no engine starts.
   */
  readonly getTokenSource: () => CloudTokenSource | null;
  /**
   * Whether the signed-in account has common data, so that the library syncs.
   * Without it the Drive channel has no engine and each app goes on (STA-634).
   * Call `rescan()` when the answer changes. Always true when left out.
   */
  readonly librarySyncs?: () => boolean;
  /** The computer's copy of an app's shared entries, for the app's own channel (STA-463). */
  readonly sharedEntriesOf?: (appId: string) => SharedEntriesPart;
  /**
   * This computer's node id. A change notice that names it as the origin
   * announces rows this computer already holds, so it starts no exchange.
   */
  readonly nodeId?: string;
  /**
   * The change notices (STA-353): with this set, the computer holds a notice
   * connection while it is signed in and the cloud offers notices. The server
   * passes `{}`; a test passes seams, such as a local broker's address.
   * Without it the channels run on their timers alone.
   */
  readonly notices?: Partial<
    Pick<NoticeConnectionOptions, "createSocket" | "brokerUrl" | "random" | "log">
  >;
  /** The clock that tells separate tries of a change apart. Tests set it. */
  readonly monotonicNow?: () => number;
  /** The clock and the random waits of the checks that nobody asks for. Tests set them. */
  readonly selfCheck?: SelfCheckOptions;
}

interface EngineEntry {
  readonly appId: string;
  readonly engine: SyncEngine;
  /** Brings the app's shared entries along with each sync, on an app's own channel. */
  readonly shared: SharedEntriesTransport | null;
  /** This channel's persisted sync positions — watermarks and repair floors. */
  readonly syncState: SyncStateStore;
  /** Idle tick timer — fires every exchangeIntervalMs unless nudged earlier. */
  tickTimer: NodeJS.Timeout | null;
  /** Local-write nudge timer — debounces local-change-recorded into one exchange. */
  nudgeTimer: NodeJS.Timeout | null;
  /** When the channel drains after bytes notices: at once, held in a burst, and once more after. */
  bytesDrains: BytesDrainScheduler;
  /** Detaches the engine→SDK change-event forwarding on engine teardown. */
  unsubscribeForwarding: () => void;
  lastExchangeAt: string | null;
  lastError: string | null;
  /** Whether the last round left rows here because the cloud's position never reaches them. */
  rowsWait: boolean;
  /** Whether the cloud refused the app to the account since the last sync that ran to its end. */
  refused: boolean;
  backoffMs: number;
  /**
   * Serializes everything that touches this engine — ticks, nudges,
   * `/sync/now`, `/sync/verify`, `resume()`. See `engine-runner.ts` for why an
   * engine cannot have two of them at once.
   */
  readonly runner: EngineRunner;
  /**
   * Set when this engine has been torn down, so a drain already running stops
   * at its next round boundary.
   *
   * `paused` is the global lever and covers `stop()` and `/sync/pause`. It does
   * not cover `rescan()` dropping one uninstalled app: that cleared the timers
   * and unsubscribed, then returned — leaving the `sync()` for an app that no
   * longer exists running for however long its backlog took, still writing that
   * app's `sync_state` rows. Per-entry, because the whole point is stopping one
   * engine while the others keep going.
   */
  stopped: boolean;
}

export interface SyncSupervisorStatus {
  readonly enabled: boolean;
  /**
   * The side that must update before this node syncs again, while this
   * node's sync version differs from the cloud's; null otherwise (STA-295,
   * SYNC-075, SYNC-077).
   */
  readonly updateRequired: SyncVersionUpdate | null;
  readonly syncPaused: boolean;
  /** Whether the library syncs, while the computer is signed in. */
  readonly library?: LibrarySync;
  readonly cloudUrl: string;
  readonly perApp: Array<{
    appId: string;
    lastExchangeAt: string | null;
    lastError: string | null;
    backoffMs: number;
    /** The channel's uploader: what is queued, blocked, in flight and sent. */
    uploads: UploaderStats;
  }>;
  /** Aggregated across all engines — null if no exchange has succeeded yet. */
  readonly lastExchangeAt: string | null;
  /** First non-null per-app error, or null if all healthy. */
  readonly lastError: string | null;
  readonly backoffMs: number;
  /** The channels a working change-notice connection covers; empty without one (STA-353). */
  readonly noticeChannels: string[];
}

export interface SyncSupervisor {
  start(): void;
  stop(): Promise<void>;
  pause(): void;
  resume(): Promise<void>;
  /**
   * Drive every engine now, bounded so an HTTP handler cannot block on a whole
   * backlog.
   *
   * `complete` is false when rounds remain — call again to continue. That is
   * deliberately the caller's decision: a first sync of a real library is
   * hundreds of rounds and hours of transfer, and a request that runs until it
   * finishes is a request that times out. Honours pause, so `/sync/pause`
   * stops one already in flight.
   *
   * With `rowsFor` it exchanges the rows alone, on the two channels that hold
   * what this app reads: common data and the app's own. It downloads no file,
   * starts the uploads and waits for none. It does wait for a sync of these
   * channels that already runs, with the files of that sync. The answer says
   * for each channel whether its rows are in step with the cloud, and nothing
   * about files. Common data always has an entry, which is false while the
   * library does not sync.
   */
  exchangeAll(options?: { rowsFor?: string }): Promise<ExchangeAllResult>;
  /**
   * Compare row counts with the cloud on every channel and arm repairs.
   *
   * For a person who asks. The engines run the same check by themselves about
   * once a week.
   */
  verifyAll(): Promise<Array<{ appId: string; result: VerifyResult | null; error: string | null }>>;
  /** Per channel, the changes that did not store (`SyncEngine.unstoredChanges`). */
  unstoredChanges(): Array<{ appId: string; changes: readonly UnstoredChange[] }>;
  /**
   * Reset per-app backoff and trigger an immediate exchange across every
   * engine. Use after a recoverable external state change (most notably an
   * id-token refresh) so engines sitting in long backoff after auth failures
   * resume their normal cadence right away instead of waiting up to 5 min.
   */
  kick(): void;
  /** Nudge a specific app's exchange to fire on the debounce window. */
  schedulePushFor(appId: string): void;
  status(): SyncSupervisorStatus;
  /**
   * Re-read the app registry and whether the library syncs, and reconcile: start
   * engines for newly-active apps, stop engines for apps no longer present, and
   * start or stop the Drive channel's engine. A stop deletes nothing.
   */
  rescan(): void;
  /**
   * Stop one app's engine and wait until nothing it started is still running.
   *
   * `rescan()` stops an uninstalled app's engine without waiting, because it
   * is synchronous. Deleting the app's data needs the wait: a drain that
   * finishes after the deletion writes the app's watermarks back. Resolves at
   * once for an app with no engine and no drain in flight.
   */
  stopAppAndDrain(appId: string): Promise<void>;
  /**
   * The cloud's object storage, as the Drive channel reaches it, for proving a
   * replica before this node lets bytes go. Null until the Drive engine runs.
   *
   * The Drive channel's file surface rather than a direct S3 client, because
   * it is the one every node already holds and the one whose `stat` reports
   * the stored checksum the durability predicate verifies.
   */
  cloudReplicaProbe(): ReplicaProbe | null;
  /**
   * Bring one common record's bytes to this node now, through the Drive
   * channel. The on-demand half of residency: a file above this node's
   * ceiling arrives when something asks for it, and stays until "Free up
   * space".
   *
   * The Drive channel rather than a presigned S3 URL, because only Drive's
   * role may read `common-data/` keys — the person's own identity reaches
   * `apps/admin/*` and nothing else. The phone takes the same route.
   *
   * Resolves false when the Drive engine is not running, when the record has
   * no file, or when the transfer failed.
   */
  fetchCommonDataBlob(record: AnyRecord): Promise<boolean>;

  /**
   * Put one common record's bytes back in the cloud, through the Drive channel.
   *
   * The repair for bytes the cloud has lost. Availability already reports `absent`
   * and reads and restores answer 409, so the loss is visible — and nothing
   * re-pushed it, because a round ships a record whose clock has moved and this
   * record's has not. A node still holding the file therefore had no way to put it
   * back, which this is.
   *
   * Idempotent: the transfer short-circuits when the cloud already holds the key.
   *
   * Resolves false when the Drive engine is not running, when the record has no
   * file, when this node does not hold the bytes, or when the upload failed.
   */
  pushCommonDataBlob(record: AnyRecord): Promise<boolean>;

  /**
   * The deployment's settings document, read from the cloud's Drive channel:
   * the raw document, or null when none is set. Throws when the cloud cannot
   * answer. Signed as the Drive channel signs, so it works before the Drive
   * engine starts.
   */
  readDeploymentSettings(): Promise<unknown>;
}

/**
 * Whether a failed exchange means "this app has no cloud half yet" rather than
 * "something is wrong".
 *
 * A per-app channel starts as soon as the app is installed LOCALLY, while its
 * cloud half only exists after a cloud install, so the gap between the two is
 * expected and lasts as long as the operator takes. The cloud data server
 * names the condition exactly — 401 with `Unknown app: <id>` — and a SyncError
 * stack per tick for it reads as an authentication failure and buries the
 * errors that are real.
 *
 * Both halves of the match are required, and the app id is interpolated rather
 * than matched loosely, so no other 401 and no other app's absence can take
 * this branch. Everything else still logs in full.
 */
export function awaitingCloudInstall(message: string, appId: string): boolean {
  return message.includes("401") && message.includes(`Unknown app: ${appId}`);
}

/**
 * Whether a failed exchange of an app means "the account may not use this app"
 * (STA-351). A cloud operator's choice lasts until the operator changes it, so
 * a stack per retry says nothing new. The app's changes stay queued here.
 *
 * `NO_COMMON_DATA` says the same to an app: the account may use all apps, which
 * counts for none without common data, or the cloud is from before STA-634. Only
 * `APP_NOT_ALLOWED` ends the copy of the app's shared entries.
 */
export function accountMayNotUseApp(message: string): boolean {
  return (
    message.includes(" failed: 403 ") &&
    (message.includes(`"${APP_NOT_ALLOWED}"`) || message.includes(`"${NO_COMMON_DATA}"`))
  );
}

/**
 * Per-app namespace store: list() returns only this app's namespace (or
 * nothing if the app has no syncable namespace registered). `get()` honors
 * lookups for any appId because the applier may need to apply incoming rows
 * for the same app — but only `list()` drives which tables the engine scans.
 */
function narrowNamespaceStore(
  inner: AppSyncableNamespaceStore,
  appId: string,
): AppSyncableNamespaceStore {
  return {
    get(id: string): AppSyncableNamespace | null {
      return inner.get(id);
    },
    list(): AppSyncableNamespace[] {
      const ns = inner.get(appId);
      return ns ? [ns] : [];
    },
  };
}

/** What the status answers say about the library of a signed-in computer. */
export function librarySync(syncs: boolean): LibrarySync {
  return syncs ? { syncs } : { syncs, reason: "no-common-data" };
}

/** What {@link SyncSupervisor.exchangeAll} did. */
export interface ExchangeAllResult {
  applied: number;
  shipped: number;
  /** Whether every row and file is where it belongs. Absent with `rowsFor`, which does not look at files. */
  complete?: boolean;
  /**
   * With `rowsFor` alone. The rows of an app include the shared entries that this
   * computer keeps a copy of. `rowsComplete` is false while rows remain, after a
   * failed exchange, while sync is paused, and while the cloud or this computer
   * waits for an update.
   */
  perApp?: Array<{ appId: string; rowsComplete: boolean }>;
}

/**
 * Rounds one `/sync/now` will run per engine before handing control back.
 *
 * Enough to make visible progress on a backlog, small enough that the request
 * returns. `complete: false` tells the caller to ask again.
 */
const SYNC_NOW_MAX_ROUNDS = 50;

/**
 * How long one `/sync/now` waits for an engine's uploads after its rounds.
 *
 * Uploads run beside the rounds, so a drained sync says nothing about the
 * files. The request waits a little for them and answers `complete: false`
 * while any remain queued or in flight, and the caller asks again, as for
 * rounds.
 */
const SYNC_NOW_UPLOAD_MS = 10_000;

/** The sync error of a channel whose rows wait, because the cloud's position never reaches them. */
const ROWS_WAIT_ERROR = "Some changes on this computer do not reach the cloud.";

export function createSyncSupervisor(options: SyncSupervisorOptions): SyncSupervisor {
  const {
    sdk,
    databaseAdapter,
    localObjectStorage,
    localDb,
    cloudUrl,
    listInstalledApps,
    namespaceStore,
    appApplier,
    underlyingSyncStateStore,
    exchangeIntervalMs,
    nudgeDebounceMs,
    maxBytes,
    maxItems,
    residency,
    afterDriveDrain,
    getTokenSource,
    librarySyncs = () => true,
    sharedEntriesOf,
    nodeId,
    monotonicNow,
    selfCheck = {},
  } = options;

  const engines = new Map<string, EngineEntry>();
  let paused = false;
  /** Set by `start()`. The library's engine waits for it, and an app's does not. */
  let started = false;
  const cloudUrlBase = cloudUrl.replace(/\/+$/, "");

  // Rounds and uploads wait while this node's sync version differs from the
  // cloud's. Changes made meanwhile stay queued here, and sync resumes
  // without a restart once the versions match (STA-295).
  const versionGate = createSyncVersionGate({
    healthUrl: `${cloudUrlBase}/health`,
    onChange: (state) => {
      if (state.open) {
        console.log("[sync] the cloud's sync version matches this node's again; sync resumes.");
        if (!paused) for (const entry of engines.values()) entry.engine.uploader.start();
      } else {
        console.warn(`[sync] ${state.message} Sync waits until the versions match.`);
        for (const entry of engines.values()) entry.engine.uploader.stop();
      }
    },
  });

  /** Whether this machine is signed in, which is the one credential the cloud accepts. */
  function hasCredential(): boolean {
    return getTokenSource() !== null;
  }

  // Per-engine credentials, decided per request so a sign-in or sign-out takes
  // effect without rebuilding the engines. The channel's `fetch` (below) adds
  // the device client's ID token to every data-plane request, and the signer
  // adds nothing: the cloud's device-token branch accepts the token alone.
  //
  // Hard-fail when signed out. An engine that sent unsigned traffic would 401
  // on every tick and back off, and the cause would be easy to miss.
  function makeSignerFor(
    appId: string,
  ): (method: string, path: string, body?: string | Uint8Array) => Record<string, string> {
    if (!hasCredential()) {
      throw new Error(
        `[sync] this machine is not signed in, so app=${appId} cannot sync. ` +
          `Sign in from admin-web's "This machine" section.`,
      );
    }
    return () => {
      if (!getTokenSource())
        throw new Error("[sync] this machine signed out; sign in again to sync");
      return {};
    };
  }

  /**
   * The `fetch` one channel uses: the ID token goes on every request under the
   * channel's own URL while the machine is signed in. Presigned S3 and
   * CloudFront URLs, which the same adapters fetch, never see it.
   */
  function channelFetch(channelUrl: string): typeof globalThis.fetch {
    return (input, init) => {
      const tokens = getTokenSource();
      return tokens
        ? withUserToken(desktopSyncFetch, channelUrl, tokens)(input, init)
        : desktopSyncFetch(input, init);
    };
  }

  function makeEngineEntry(
    appId: string,
    engine: SyncEngine,
    syncState: SyncStateStore,
    baseUrl: string,
    shared: SharedEntriesTransport | null = null,
  ): void {
    // Each engine emits pull-side events (local-data-synced) on its own
    // internal notifier; forward them onto the SDK's unified notifier so the
    // /events SSE fan-out kicks on sync-applied remote changes too. The
    // supervisor's own nudge subscription filters on local-change-recorded,
    // so forwarding cannot feed back into an exchange loop.
    const unsubscribeForwarding = engine.changeNotifier.subscribe((event) =>
      sdk.changeNotifier.emit(event),
    );
    const entry: EngineEntry = {
      appId,
      engine,
      shared,
      syncState,
      tickTimer: null,
      nudgeTimer: null,
      bytesDrains: new BytesDrainScheduler({
        drain: async () => {
          await exchangeNow(entry);
          // A drain this one folded into may still run; wait for it.
          await drained(entry);
        },
        active: () => !paused && !entry.stopped,
      }),
      unsubscribeForwarding,
      lastExchangeAt: null,
      lastError: null,
      rowsWait: false,
      refused: false,
      backoffMs: exchangeIntervalMs,
      stopped: false,
      runner: createEngineRunner({ cancelled: () => paused || entry.stopped }),
    };
    engines.set(appId, entry);
    scheduleTick(entry);
    // Drain any pending local writes that accumulated before this engine
    // existed (server restart, install race). The first round that the version
    // gate lets run also starts the uploader.
    scheduleNudge(appId);
    console.log(`[sync] started loop for app=${appId} at ${baseUrl}`);
    notices?.channelsChanged();
  }

  /**
   * The Drive channel. It ships and applies *all* common records and
   * nothing app-specific (no appSyncableSource, syncCommonRecords true). It
   * runs independently of the installed-app set, so common-data sync is
   * identical before and after any app's cloud install. It runs while the
   * account has common data ({@link reconcileLibrary}).
   */
  /** The Drive channel's cloud storage, once its engine has started. */
  let driveRemoteStorage: HttpObjectStorageAdapter | null = null;

  function startDriveEngine(): void {
    if (engines.has(DRIVE_APP_ID)) return;
    const baseUrl = `${cloudUrlBase}/apps/${encodeURIComponent(DRIVE_APP_ID)}`;
    const driveSigner = makeSignerFor(DRIVE_APP_ID);
    const driveFetch = channelFetch(baseUrl);
    const transport = createHttpSyncTransport({
      baseUrl,
      signRequest: driveSigner,
      fetch: driveFetch,
    });
    const remoteStorage = new HttpObjectStorageAdapter({
      baseUrl: `${baseUrl}/files`,
      signRequest: driveSigner,
      fetch: driveFetch,
    });
    driveRemoteStorage = remoteStorage;
    const syncState = createPerAppSyncStateStore(localDb, underlyingSyncStateStore, DRIVE_APP_ID);
    const engine = createSyncEngine({
      localDatabaseAdapter: databaseAdapter,
      localObjectStorage,
      remoteObjectStorage: remoteStorage,
      transport,
      clock: sdk.clock,
      syncState,
      syncCommonRecords: true,
      maxBytes,
      maxItems,
      ...(residency ? { residency } : {}),
      ...(monotonicNow ? { monotonicNow } : {}),
      selfCheck,
      // The upload queue lives beside the records it names, one channel per
      // engine.
      uploadQueue: createSqliteUploadQueueStore({ db: localDb, channel: DRIVE_APP_ID }),
      // No appSyncableSource: the Drive channel never carries app-specific rows.
    });
    makeEngineEntry(DRIVE_APP_ID, engine, syncState, baseUrl);
  }

  function startEngineFor(appId: string): void {
    if (engines.has(appId)) return;

    const perAppBaseUrl = `${cloudUrlBase}/apps/${encodeURIComponent(appId)}`;
    const appSigner = makeSignerFor(appId);
    const appFetch = channelFetch(perAppBaseUrl);

    const http = createHttpSyncTransport({
      baseUrl: perAppBaseUrl,
      signRequest: appSigner,
      fetch: appFetch,
    });
    const shared = sharedEntriesOf
      ? createSharedEntriesTransport(http, sharedEntriesOf(appId))
      : null;
    const transport = shared ?? http;

    const remoteStorage = new HttpObjectStorageAdapter({
      baseUrl: `${perAppBaseUrl}/files`,
      signRequest: appSigner,
      fetch: appFetch,
    });

    const syncState = createPerAppSyncStateStore(localDb, underlyingSyncStateStore, appId);

    const narrowedNamespaces = narrowNamespaceStore(namespaceStore, appId);

    // Per-app channels carry only this app's app-specific rows. Common records
    // sync exclusively via the Drive channel, so syncCommonRecords is false
    // here.
    const engine = createSyncEngine({
      localDatabaseAdapter: databaseAdapter,
      localObjectStorage,
      remoteObjectStorage: remoteStorage,
      transport,
      clock: sdk.clock,
      syncState,
      syncCommonRecords: false,
      maxBytes,
      maxItems,
      ...(residency ? { residency } : {}),
      ...(monotonicNow ? { monotonicNow } : {}),
      selfCheck,
      uploadQueue: createSqliteUploadQueueStore({ db: localDb, channel: appId }),
      appSyncableSource: {
        namespaces: narrowedNamespaces,
        applier: appApplier,
      },
    });

    makeEngineEntry(appId, engine, syncState, perAppBaseUrl, shared);
  }

  function stopEngineFor(appId: string): void {
    const entry = engines.get(appId);
    if (!entry) return;
    // Set before anything else. Clearing the timers stops the *next* tick; this
    // stops the one that may be running right now, at its next round boundary.
    // Without it, `rescan()` dropping an app left that app's `sync()` draining
    // — issuing requests against a channel that no longer exists and writing
    // `sync_state` for an app that has been uninstalled.
    entry.stopped = true;
    entry.engine.uploader.stop();
    if (entry.tickTimer) clearTimeout(entry.tickTimer);
    if (entry.nudgeTimer) clearTimeout(entry.nudgeTimer);
    entry.bytesDrains.stop();
    entry.unsubscribeForwarding();
    engines.delete(appId);
    console.log(`[sync] stopped loop for app=${appId}`);
    notices?.channelsChanged();
  }

  /**
   * Wait for whatever a stopped engine was still doing.
   *
   * An empty body queued behind the runner: `run()` is strictly ordered, so this
   * resolves only once the drain ahead of it has finished, which is the
   * observable form of "nothing is still writing". `stop()` awaits these;
   * `rescan()` is synchronous by contract and cannot, so it settles them in the
   * background — the `stopped` flag has already made the drain short.
   */
  function drained(entry: EngineEntry): Promise<void> {
    return entry.runner.run(async () => {}).catch(() => undefined);
  }

  function scheduleTick(entry: EngineEntry): void {
    if (paused || entry.stopped) return;
    if (entry.tickTimer) clearTimeout(entry.tickTimer);
    entry.tickTimer = null;
    // A channel whose notice subscription holds waits for a notice or the
    // next renewal's catch-up instead of its idle timer. A failed drain
    // still backs off on the timer (SYNC-027), and a closed version gate keeps
    // the timer, so the gate's health check reopens sync within about a
    // minute of the cloud's update (SYNC-076).
    if (noticeWaits(entry)) return;
    entry.tickTimer = setTimeout(() => runExchangeOnce(entry), entry.backoffMs);
  }

  /** Starts the timer of each channel that has none, such as after the version gate closed. */
  function scheduleMissingTicks(): void {
    for (const entry of engines.values()) if (!entry.tickTimer) scheduleTick(entry);
  }

  /**
   * The abort signal one engine's drains read.
   *
   * Both flags are checked on each access rather than captured, so a drain
   * already in flight stops: `paused` is the global lever behind `/sync/pause`
   * and `stop()`, and `entry.stopped` is the per-engine one behind `rescan()`
   * dropping an uninstalled app.
   */
  function signalFor(entry: EngineEntry): { readonly aborted: boolean } {
    return {
      get aborted() {
        return paused || entry.stopped;
      },
    };
  }

  /**
   * Exclusive use of one engine for the duration of `body`.
   *
   * A caller that has to wait genuinely does have to wait: the work it asked
   * for is already happening, and its answer should describe the state after
   * that work rather than race it.
   */
  function withEngine<T>(entry: EngineEntry, body: () => Promise<T>): Promise<T> {
    return entry.runner.run(body);
  }

  /**
   * A per-round logger for one engine's `sync()`.
   *
   * One line per round that moved anything, so the log answers "when did this
   * node pull that row, and how long did its bytes take". An idle poll is left
   * out: it is a line every thirty seconds per engine, and the absence of a line
   * already says nothing arrived.
   */
  function roundLogger(entry: EngineEntry): (result: ExchangeResult, round: number) => void {
    let roundStartedAt = Date.now();
    return (result, round) => {
      const elapsedMs = Date.now() - roundStartedAt;
      roundStartedAt = Date.now();
      entry.rowsWait = (result.refusedAuthors?.length ?? 0) > 0;
      const moved = result.applied + result.shipped + result.elided + result.landed;
      if (moved === 0 && !result.blocked) return;
      console.log(
        `[sync] app=${entry.appId} round=${round} elapsedMs=${elapsedMs} ` +
          `applied=${result.applied} landed=${result.landed} landedBytes=${result.landedBytes} ` +
          `elided=${result.elided} shipped=${result.shipped} blocked=${result.blocked} ` +
          `hasMore=${result.hasMore} outboundHasMore=${result.outboundHasMore} ` +
          `bytesHasMore=${result.bytesHasMore}`,
      );
    };
  }

  /**
   * The sync error after a sync that ran to its end. The rest of the channel
   * works, so rows that the cloud does not keep change nothing about when the
   * channel syncs: no backoff, and no timer beside a notice connection.
   */
  function errorAfterSync(entry: EngineEntry): string | null {
    return entry.rowsWait ? ROWS_WAIT_ERROR : null;
  }

  /** A sync of the channel ran to its end. */
  function succeeded(entry: EngineEntry): void {
    entry.lastExchangeAt = new Date().toISOString();
    entry.lastError = errorAfterSync(entry);
    if (!entry.refused) return;
    entry.refused = false;
    // The account got the app back. The present ticket was signed without the
    // app, so the computer asks for a new one rather than wait for its end.
    if (!noticeCovered.has(entry.appId)) notices?.channelsChanged();
  }

  /** A sync of the channel failed. Answers whether the cloud refused the app to the account. */
  function failed(entry: EngineEntry, message: string): boolean {
    entry.lastError = message;
    const refused = entry.appId !== DRIVE_APP_ID && accountMayNotUseApp(message);
    // An outage in between leaves the refusal as the last word about the app.
    if (refused) entry.refused = true;
    return refused;
  }

  /** The gate's answer for every channel at once, with a failed check as their sync error. */
  async function gateOpen(ask: () => Promise<boolean>): Promise<boolean> {
    try {
      return await ask();
    } catch (err) {
      for (const entry of engines.values()) entry.lastError = (err as Error).message;
      return false;
    }
  }

  /**
   * One sync of a channel. It throws when the engine gave up because the cloud
   * could not read one of the channel's tables, or left a repair behind that the
   * cloud did not take: no notice tells this computer when to try again, so the
   * channel needs its timer (SYNC-027).
   */
  async function syncChannel(entry: EngineEntry): Promise<void> {
    failOnWorkWithoutNotice(await syncEngineOf(entry));
  }

  /** One sync of a channel's engine, with the app's shared entries. */
  function syncEngineOf(
    entry: EngineEntry,
    options: Pick<SyncOptions, "maxRounds" | "downloadFiles"> = {},
  ): Promise<SyncResult> {
    const signal = signalFor(entry);
    const personal = () => entry.engine.sync({ signal, onRound: roundLogger(entry), ...options });
    return entry.shared ? entry.shared.sync(personal, signal) : personal();
  }

  function failOnWorkWithoutNotice(result: SyncResult): void {
    if (result.repairError !== undefined) {
      throw new Error(`The cloud did not take a repair: ${result.repairError}`);
    }
    if (result.stalled && result.peerCoverageDegraded) {
      throw new Error("The cloud could not read all of the app's tables. Sync tries again.");
    }
  }

  async function driveDrain(entry: EngineEntry): Promise<void> {
    try {
      // A closed gate skips the round without an error: the cloud is reachable,
      // and the wait is the operator's update, not a fault (SYNC-075). A cloud
      // that has never answered is a fault, which the gate throws.
      if (!(await versionGate.allows())) return;
      // Uploads run beside the rounds, continuously, with the engine's
      // defaults: small stand-ins first, the same order and lanes as a phone.
      if (!paused && !entry.stopped) entry.engine.uploader.start();
      // sync(), not one exchange(): a round is bounded by the byte budget, so a
      // backlog needs many of them and running one per timer tick would make a
      // large first sync take hours of wall clock doing nothing in between.
      // The loop stops as soon as both directions are drained, which in steady
      // state is after the first (pull-only) round.
      await syncChannel(entry);
      succeeded(entry);
      entry.backoffMs = exchangeIntervalMs;
      if (entry.appId === DRIVE_APP_ID && afterDriveDrain) {
        try {
          await afterDriveDrain(entry.engine, signalFor(entry));
        } catch (err) {
          console.warn(`[residency] acquisition after the Drive drain failed:`, err);
        }
      }
    } catch (err) {
      if (err instanceof SyncVersionMismatchError) {
        versionGate.block(err);
        return;
      }
      // The engine stopped meanwhile, so its last request may have met a refusal
      // that says nothing new: the account lost common data, or the app is gone.
      if (entry.stopped) return;
      const message = (err as Error).message;
      const repeated = entry.lastError === message;
      const refused = failed(entry, message);
      entry.backoffMs = Math.min(entry.backoffMs * 2, 5 * 60 * 1000);
      if (awaitingCloudInstall(message, entry.appId)) {
        // Say it once per run of the condition. The backoff above already
        // spaces the retries out; what made this noisy was a stack per tick.
        if (!repeated) {
          console.warn(
            `[sync] app=${entry.appId} has no cloud half yet — the data server ` +
              `does not know it. Install it in the cloud to start syncing; ` +
              `retrying meanwhile with backoff.`,
          );
        }
      } else if (refused) {
        if (!repeated) {
          console.warn(
            `[sync] app=${entry.appId}: the signed-in account may not use this app on the ` +
              `cloud. The person's own rows wait on this computer and sync once a cloud operator ` +
              `gives the app back; retrying meanwhile with backoff.`,
          );
        }
      } else {
        console.error(`[sync] exchange failed for app=${entry.appId}:`, err);
      }
    }
  }

  async function runExchangeOnce(entry: EngineEntry): Promise<void> {
    entry.tickTimer = null;
    // Folds into a drain already running rather than starting a second one.
    // Only the caller that owned the drain reschedules the idle tick — a
    // folded-in caller returns immediately, and restarting the timer from there
    // would arm it while the drain is still going.
    const owned = await entry.runner.drain(() => driveDrain(entry));
    if (owned && !paused) scheduleTick(entry);
  }

  // ── Change notices (STA-353) ────────────────────────────────────────────────

  /** The channels a working notice connection covers. */
  let noticeCovered = new Set<string>();

  /** Whether a channel waits for notices rather than its idle timer. */
  function noticeWaits(entry: EngineEntry): boolean {
    const failed = entry.lastError !== null && entry.lastError !== ROWS_WAIT_ERROR;
    return noticeCovered.has(entry.appId) && !failed && versionGate.state().open;
  }

  /** Clears a channel's idle tick and runs its exchange now. */
  function exchangeNow(entry: EngineEntry): Promise<void> {
    if (entry.tickTimer) {
      clearTimeout(entry.tickTimer);
      entry.tickTimer = null;
    }
    return runExchangeOnce(entry);
  }

  function onNotice(appId: string, notice: ReceivedChangeNotice): void {
    const entry = engines.get(appId);
    if (!entry || paused) return;
    // This computer's own exchange made the change, so it holds it already.
    if (nodeId !== undefined && notice.origin === nodeId) return;
    if (notice.kind !== "bytes") {
      void exchangeNow(entry);
      return;
    }
    // A bytes notice: drain now and once more a few seconds later, or, in a
    // burst such as an import, at a slowing pace (`BytesDrainScheduler` in
    // protocol-primitives).
    entry.bytesDrains.onBytesNotice();
  }

  function onCoverage(channelIds: string[]): void {
    const before = noticeCovered;
    noticeCovered = new Set(channelIds);
    for (const entry of engines.values()) {
      const covered = noticeCovered.has(entry.appId);
      if (noticeWaits(entry) && entry.tickTimer) {
        clearTimeout(entry.tickTimer);
        entry.tickTimer = null;
      } else if (!covered && before.has(entry.appId) && !entry.tickTimer) {
        // The connection went: the channel's timer starts again.
        scheduleTick(entry);
      }
    }
  }

  const tokenSourceProxy = (): CloudTokenSource | null => getTokenSource();
  const driveChannelUrl = `${cloudUrlBase}/apps/${encodeURIComponent(DRIVE_APP_ID)}`;
  const notices: NoticeConnection | null =
    options.notices === undefined
      ? null
      : new NoticeConnection({
          ...noticeCloudClient({
            channelUrl: driveChannelUrl,
            fetch: channelFetch(driveChannelUrl),
            ensureFreshToken: async () => {
              await tokenSourceProxy()?.current({ minRemainingMs: TICKET_TOKEN_MIN_REMAINING_MS });
            },
          }),
          channels: () => Array.from(engines.keys()),
          onNotice,
          onCatchUp: (channelIds) => {
            for (const appId of channelIds) {
              const entry = engines.get(appId);
              if (entry && !paused) void exchangeNow(entry);
            }
          },
          onCoverage,
          ...options.notices,
        });

  function scheduleNudge(appId: string): void {
    const entry = engines.get(appId);
    if (!entry) return;
    if (paused) return;
    if (entry.nudgeTimer) return;
    entry.nudgeTimer = setTimeout(async () => {
      entry.nudgeTimer = null;
      if (entry.tickTimer) {
        clearTimeout(entry.tickTimer);
        entry.tickTimer = null;
      }
      await runExchangeOnce(entry);
    }, nudgeDebounceMs);
  }

  // Local-write routing: nudge only the engine that owns the affected data
  // plane. Shape-A convention:
  //   - `local-change-recorded` with no originAppId → common-record write,
  //     owned by the Drive channel. While the library does not sync, the write
  //     waits here, and the next engine finds it.
  //   - `local-change-recorded` with originAppId set → app-specific write,
  //     owned by that app's per-app engine (no-op if the app has no engine,
  //     e.g. Drive / watcher whose writes ride the Drive channel).
  sdk.changeNotifier.subscribe((event) => {
    if (event.eventType !== "local-change-recorded") return;
    if (paused) return;
    const targetAppId = event.originAppId ?? DRIVE_APP_ID;
    scheduleNudge(targetAppId);
    // A local write may name a new file: an import, a derived stand-in.
    engines.get(targetAppId)?.engine.uploader.nudge();
  });

  /** Drains of stopped engines still in flight, by app. */
  const pendingDrains = new Map<string, Promise<void>>();

  /**
   * Start or stop the library's engine, by whether the account has common data.
   *
   * A stop leaves every record, file and stored position on this computer, so the
   * next engine goes on where the last one stopped, as after a restart of the
   * process. It starts only once the last work of the old one has ended: two
   * engines on one channel would write each other's positions back
   * (`engine-runner.ts`). An upload that still runs holds nothing up. A file that
   * goes up twice is the same file, and an uploader compares its stored cursors
   * before it moves them.
   */
  function reconcileLibrary(): void {
    if (!started || !hasCredential()) return;
    const entry = engines.get(DRIVE_APP_ID);
    if (!librarySyncs()) {
      if (!entry) return;
      stopEngineFor(DRIVE_APP_ID);
      driveRemoteStorage = null;
      trackDrain(DRIVE_APP_ID, entry);
      return;
    }
    if (entry) return;
    const lastWork = pendingDrains.get(DRIVE_APP_ID);
    if (lastWork) {
      void lastWork.then(reconcileLibrary);
      return;
    }
    // Drive failing to start is serious — it is the channel that carries all
    // common data — but it is not a reason for the per-app channels not to
    // run. Same argument as the per-app loop in `rescan`: one channel's
    // failure must not silently take the others with it.
    try {
      startDriveEngine();
    } catch (err) {
      console.error(`[sync] could not start the Drive channel; common data will not sync:`, err);
    }
  }

  function rescan(): void {
    // No credential, no engine: every request would be refused.
    if (!hasCredential()) return;
    // The library first, then the per-app channels.
    reconcileLibrary();
    // Exclude apps that have no per-app cloud channel (Drive and the built-in
    // local-watcher): their writes ride the Drive engine, and
    // spinning a per-app engine for them would just 403 forever.
    const desired = new Set(
      listInstalledApps()
        .filter((a) => a.status === "active")
        .map((a) => a.appId)
        .filter((appId) => !NO_PER_APP_CHANNEL_APP_IDS.has(appId)),
    );
    for (const appId of desired) {
      if (engines.has(appId)) continue;
      // Installed again during the last round of its old engine. As for the
      // library, the next engine waits for the end of that round.
      const lastWork = pendingDrains.get(appId);
      if (lastWork) {
        void lastWork.then(() => {
          if (started) rescan();
        });
        continue;
      }
      try {
        startEngineFor(appId);
      } catch (err) {
        // One app's problem is one app's problem. `makeSignerFor` throws when a
        // registry row has no hmac_secret — deliberately, because unsigned
        // traffic would 401 in a loop that is easy to miss — but it threw from
        // inside this loop, so every app sorted after the broken one silently
        // never got an engine at all. The loud failure was loud about the wrong
        // scope: nothing said *which* apps had stopped syncing, or that any had.
        console.error(
          `[sync] could not start the loop for app=${appId}; other apps are unaffected:`,
          err,
        );
      }
    }
    for (const appId of Array.from(engines.keys())) {
      if (NO_PER_APP_CHANNEL_APP_IDS.has(appId)) continue;
      if (desired.has(appId)) continue;
      const entry = engines.get(appId)!;
      stopEngineFor(appId);
      // Not awaited: `rescan()` is synchronous by contract and its callers are
      // registry-change handlers. `stopped` is what makes this short. Tracked,
      // so `stopAppAndDrain` can wait for it.
      trackDrain(appId, entry);
    }
  }

  function trackDrain(appId: string, entry: EngineEntry): Promise<void> {
    const drain = drained(entry);
    pendingDrains.set(appId, drain);
    void drain.finally(() => {
      if (pendingDrains.get(appId) === drain) pendingDrains.delete(appId);
    });
    return drain;
  }

  async function stopAppAndDrain(appId: string): Promise<void> {
    const entry = engines.get(appId);
    if (entry) {
      stopEngineFor(appId);
      trackDrain(appId, entry);
    }
    await pendingDrains.get(appId);
  }

  return {
    stopAppAndDrain,
    cloudReplicaProbe() {
      return driveRemoteStorage ? { nodeId: "cloud", storage: driveRemoteStorage } : null;
    },

    // Not serialized behind the engine runner. The fetch writes no sync state,
    // and a person waiting on one photo should not wait behind a drain; a
    // fetch for a key a round is moving joins that transfer instead.
    async fetchCommonDataBlob(record) {
      const entry = engines.get(DRIVE_APP_ID);
      const candidate = blobCandidateForRecord(record);
      if (!entry || !candidate) return false;
      return entry.engine.fetchBlob(
        {
          fileHash: record.contentHash || candidate.objectStorageKey,
          objectStorageKey: candidate.objectStorageKey,
          sizeBytes: record.sizeBytes,
          ...(record.mimeType ? { mimeType: record.mimeType } : {}),
        },
        candidate,
      );
    },

    async pushCommonDataBlob(record) {
      const entry = engines.get(DRIVE_APP_ID);
      const candidate = blobCandidateForRecord(record);
      if (!entry || !candidate) return false;
      // This node must actually hold the bytes. Without the check the transfer
      // would read nothing and report a failure that reads as a network problem.
      if (!(await localObjectStorage.has(candidate.objectStorageKey))) return false;
      return entry.engine.pushBlob({
        fileHash: record.contentHash || candidate.objectStorageKey,
        objectStorageKey: candidate.objectStorageKey,
        sizeBytes: record.sizeBytes,
        ...(record.mimeType ? { mimeType: record.mimeType } : {}),
      });
    },

    async readDeploymentSettings() {
      // Signed over the path below the app, as the sync transport signs.
      const channelUrl = `${cloudUrlBase}/apps/${encodeURIComponent(DRIVE_APP_ID)}`;
      const url = `${channelUrl}${DEPLOYMENT_SETTINGS_ROUTE}`;
      const res = await channelFetch(channelUrl)(url, {
        method: "GET",
        headers: makeSignerFor(DRIVE_APP_ID)("GET", DEPLOYMENT_SETTINGS_ROUTE),
        signal: AbortSignal.timeout(CLOUD_READ_TIMEOUT_MS),
      });
      if (!res.ok)
        throw new Error(`the cloud answered ${res.status} for the deployment's settings`);
      const body = (await res.json()) as { settings?: unknown };
      return body.settings ?? null;
    },

    start() {
      if (!hasCredential()) {
        console.warn(
          "[sync] this machine is not signed in, so no channel starts. Sign in from admin-web.",
        );
        return;
      }
      started = true;
      rescan();
      if (!paused) notices?.start();
    },

    /**
     * Stop, and mean it.
     *
     * Clearing the timers is not stopping: a tick's drain is a whole `sync()`
     * with no `maxRounds`, so a first upload in progress keeps issuing requests
     * and keeps writing `sync_state` long after the supervisor is nominally
     * down. On a shutdown path that is a process that will not exit; in a test
     * it is a worker that outlives its file.
     *
     * `paused` is the lever, because `syncSignal` reads it on every access and
     * the loop checks the signal after every round — so setting it here is what
     * actually ends a drain in flight. It stays set: `stop()` is a teardown, not
     * a pause, and a supervisor that has been stopped should not quietly resume
     * on the next tick that happens to be armed.
     */
    async stop() {
      paused = true;
      started = false;
      notices?.stop();
      const stopping = Array.from(engines.values());
      for (const appId of Array.from(engines.keys())) {
        stopEngineFor(appId);
      }
      await Promise.all([...stopping.map(drained), ...pendingDrains.values()]);
    },

    pause() {
      paused = true;
      notices?.stop();
      for (const entry of engines.values()) {
        entry.bytesDrains.stop();
        entry.engine.uploader.stop();
        if (entry.tickTimer) {
          clearTimeout(entry.tickTimer);
          entry.tickTimer = null;
        }
        if (entry.nudgeTimer) {
          clearTimeout(entry.nudgeTimer);
          entry.nudgeTimer = null;
        }
      }
    },

    async resume() {
      paused = false;
      if (hasCredential()) notices?.start();
      const open = await gateOpen(() => versionGate.allows());
      if (open) for (const entry of engines.values()) entry.engine.uploader.start();
      await Promise.all(
        Array.from(engines.values()).map(async (entry) => {
          if (!open) {
            scheduleTick(entry);
            return;
          }
          await withEngine(entry, async () => {
            try {
              await syncChannel(entry);
              succeeded(entry);
              entry.backoffMs = exchangeIntervalMs;
            } catch (err) {
              if (err instanceof SyncVersionMismatchError) {
                versionGate.block(err);
                return;
              }
              if (entry.stopped) return;
              failed(entry, (err as Error).message);
              console.error(`[sync] resume exchange failed for app=${entry.appId}:`, err);
            }
          });
          scheduleTick(entry);
        }),
      );
    },

    async exchangeAll({ rowsFor } = {}) {
      const rowsOnly = rowsFor !== undefined;
      const entries = Array.from(engines.values()).filter(
        ({ appId }) => !rowsOnly || appId === DRIVE_APP_ID || appId === rowsFor,
      );
      let applied = 0;
      let shipped = 0;
      let complete = true;
      const rowsDone = new Set<string>();
      const answer = (): ExchangeAllResult => {
        const libraryRuns = !started || engines.has(DRIVE_APP_ID);
        // Without common data, the library's place is this computer alone, so its
        // files owe nothing. An engine that is about to start does.
        if (!rowsOnly) {
          const appWaits = [...pendingDrains.keys()].some(
            (appId) => appId !== DRIVE_APP_ID && !engines.has(appId),
          );
          return {
            applied,
            shipped,
            complete: complete && (libraryRuns || !librarySyncs()) && !appWaits,
          };
        }
        const perApp = entries.map(({ appId }) => ({ appId, rowsComplete: rowsDone.has(appId) }));
        // An app that asks for the newest rows must not take a missing entry as a yes.
        if (!libraryRuns && !entries.some(({ appId }) => appId === DRIVE_APP_ID)) {
          perApp.unshift({ appId: DRIVE_APP_ID, rowsComplete: false });
        }
        if (pendingDrains.has(rowsFor) && !perApp.some(({ appId }) => appId === rowsFor)) {
          perApp.push({ appId: rowsFor, rowsComplete: false });
        }
        return { applied, shipped, perApp };
      };
      // "Sync now" asks the cloud's version at once rather than waiting out
      // the gate's poll.
      if (!(await gateOpen(() => versionGate.refresh()))) {
        scheduleMissingTicks();
        complete = false;
        return answer();
      }
      for (const entry of entries) {
        // The engine stopped while another channel synced. A new one may run on
        // its positions by now.
        if (entry.stopped) {
          complete = false;
          continue;
        }
        try {
          // Bounded, and cancellable by /sync/pause. A round is deliberately
          // small, so "sync everything" over a real backlog is hundreds of
          // rounds and hours of transfer — running that inside a request would
          // hold the connection open for the duration and ignore a pause. The
          // caller polls by asking again while `complete` is false.
          const r = await withEngine(entry, () =>
            syncEngineOf(entry, { maxRounds: SYNC_NOW_MAX_ROUNDS, downloadFiles: !rowsOnly }),
          );
          applied += r.applied;
          shipped += r.shipped;
          if (!r.complete) complete = false;
          // "Sync now" is a person asking to try again: lift a network pause,
          // look for new files, and wait a little for the uploads. Stops early
          // on a pause, which a request cannot outwait.
          const uploader = entry.engine.uploader;
          uploader.nudge();
          if (r.stalled) {
            // Not an error — the watermarks are intact and the next attempt
            // resumes — but it is the difference between "done" and "wedged",
            // and silence here is how a stuck transfer looks like success.
            console.warn(
              `[sync] exchangeAll stalled for app=${entry.appId}: a round made no progress with work outstanding`,
            );
          }
          // Settled before the wait for the uploads: an exchange that fails during
          // that wait keeps its error and its timer.
          failOnWorkWithoutNotice(r);
          succeeded(entry);
          if (r.complete) {
            entry.backoffMs = exchangeIntervalMs;
            // The wait of an earlier failure ends, and a channel with notices needs no timer.
            if (entry.tickTimer) scheduleTick(entry);
          }
          if (rowsOnly) {
            const sharedInStep = entry.shared?.inStep ?? true;
            if (r.complete && !entry.rowsWait && sharedInStep) rowsDone.add(entry.appId);
            // The files of the received rows are still owed.
            if (r.applied > 0) scheduleNudge(entry.appId);
            continue;
          }
          if (entry.stopped) continue;
          const uploadDeadline = Date.now() + SYNC_NOW_UPLOAD_MS;
          const engineSignal = signalFor(entry);
          const uploads = await uploader.drain({
            signal: {
              get aborted() {
                return (
                  engineSignal.aborted ||
                  Date.now() > uploadDeadline ||
                  uploader.stats().state === "paused"
                );
              },
            },
            deadlineAt: uploadDeadline,
          });
          if (uploads.queued.fast.count + uploads.queued.full.count + uploads.inFlight.count > 0) {
            complete = false;
          }
        } catch (err) {
          complete = false;
          if (err instanceof SyncVersionMismatchError) {
            versionGate.block(err);
            scheduleMissingTicks();
            break;
          }
          if (entry.stopped) continue;
          failed(entry, (err as Error).message);
          console.error(`[sync] exchangeAll failed for app=${entry.appId}:`, err);
          // A channel that waited for notices has no timer yet.
          if (!entry.tickTimer) scheduleTick(entry);
        }
      }
      return answer();
    },

    /**
     * Run the integrity check on every channel, for a person who asks.
     *
     * Each engine also checks by itself about once a week (`selfCheck`), because
     * only the check sees a row lost from the *middle* of an author's range. The
     * coverage watermark cannot. This check does not wait for that day, and it
     * repairs also what a check repaired less than 30 days ago.
     */
    async verifyAll() {
      const out: Array<{
        appId: string;
        result: VerifyResult | null;
        error: string | null;
      }> = [];
      for (const entry of engines.values()) {
        try {
          // Under the lock: the check writes repair and inbound floors, and a
          // round running concurrently would overwrite them from a stale read.
          // It also syncs when a change is on its way, as "Sync now" does.
          const { lastSync, ...result } = await withEngine(entry, () =>
            entry.engine.checkNow({
              maxRounds: SYNC_NOW_MAX_ROUNDS,
              signal: signalFor(entry),
              onRound: roundLogger(entry),
            }),
          );
          out.push({ appId: entry.appId, result, error: null });
          // Fetch what is missing here at once, also when the tables differ and
          // the check gave no answer. A channel with change notices has no timer
          // that would do it.
          if (result.missingLocally > 0 || entry.engine.unstoredChanges().length > 0) {
            scheduleNudge(entry.appId);
          }
          if (lastSync) {
            try {
              failOnWorkWithoutNotice(lastSync);
            } catch (err) {
              entry.lastError = (err as Error).message;
              if (!entry.tickTimer && !paused) scheduleTick(entry);
            }
          }
        } catch (err) {
          out.push({ appId: entry.appId, result: null, error: (err as Error).message });
          console.error(`[sync] verify failed for app=${entry.appId}:`, err);
        }
      }
      return out;
    },

    unstoredChanges() {
      return Array.from(engines.values(), ({ appId, engine }) => ({
        appId,
        changes: engine.unstoredChanges(),
      }));
    },

    kick() {
      if (paused) return;
      for (const entry of engines.values()) {
        if (entry.tickTimer) {
          clearTimeout(entry.tickTimer);
          entry.tickTimer = null;
        }
        entry.backoffMs = exchangeIntervalMs;
        // Fire-and-forget; runExchangeOnce reschedules the next tick itself.
        void runExchangeOnce(entry);
      }
    },

    schedulePushFor: scheduleNudge,

    status() {
      const perApp = Array.from(engines.values()).map((e) => ({
        appId: e.appId,
        lastExchangeAt: e.lastExchangeAt,
        lastError: e.lastError,
        backoffMs: e.backoffMs,
        uploads: e.engine.uploader.stats(),
      }));
      const lastExchangeAt = perApp.reduce<string | null>(
        (acc, e) => (e.lastExchangeAt && (!acc || e.lastExchangeAt > acc) ? e.lastExchangeAt : acc),
        null,
      );
      const lastError = perApp.find((e) => e.lastError !== null)?.lastError ?? null;
      const backoffMs = perApp.reduce<number>(
        (acc, e) => Math.max(acc, e.backoffMs),
        exchangeIntervalMs,
      );
      const gate = versionGate.state();
      return {
        enabled: engines.size > 0,
        updateRequired: gate.open ? null : gate.update,
        syncPaused: paused,
        ...(hasCredential() ? { library: librarySync(librarySyncs()) } : {}),
        cloudUrl: cloudUrlBase,
        perApp,
        lastExchangeAt,
        lastError,
        backoffMs,
        noticeChannels: [...noticeCovered],
      };
    },

    rescan,
  };
}
