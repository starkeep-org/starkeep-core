import { yieldSlotToIncoming } from "./stand-in-slots.js";
import {
  type DataRecord,
  compareHLC,
  deserializeHLC,
  isCategoryId,
  serializeHLC,
  type AnyRecord,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import type { ObjectStorageAdapter } from "@starkeep/storage-adapter";

/**
 * Default round budget, sized for a laptop on a home connection.
 *
 * Deliberately small in bytes. The round is the unit of lost work — a dropped
 * response costs one round's re-scan and re-upload — and on a blob channel the
 * bytes are the cost, not the row count. Handsets override both downward; see
 * `photos-mobile/src/node.ts`.
 */
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Item cap, which binds on channels whose rows carry no blobs (labels,
 * captions, vision results). Much larger than the byte budget implies, because
 * a thousand rows of text is a small request and forcing it into ten rounds
 * would be pure round-trip overhead.
 */
const DEFAULT_MAX_ITEMS = 1000;

/**
 * How many blobs move at once within one round.
 *
 * Above one purely to fill the pipe: a single-stream 3 MB upload does not
 * saturate a fast link, so a sequential round is mostly idle. Bounded because
 * each in-flight transfer costs memory, and a handset has little.
 */
const DEFAULT_TRANSFER_CONCURRENCY = 4;

/**
 * Cap on rounds in one `sync()` call.
 *
 * A backstop, not a tuning knob: a loop driven by the peer's own "there is
 * more" answer terminates on its own, and a run that hits this bound means
 * something is not converging. Abandoning is free — the watermarks make the
 * next call resume where this one stopped — so the cap costs nothing but
 * bounds a pathological loop.
 */
const DEFAULT_MAX_ROUNDS = 10_000;

/**
 * How many shipments of an author in a row may start with the same row in one
 * sync. The author's rows then wait {@link REPEAT_RETRY_MS} or for a newer row
 * of the author, and the sync goes on with everything else.
 *
 * A shipment starts right above the peer's position or a repair floor, so the
 * same first row says that neither moved past it. Two, because one repeat
 * brings a reading of the peer's coverage that failed once.
 */
const SHIPMENTS_OF_ONE_ROW = 2;

/**
 * How long repeated rows wait within one sync. A long sync tries them again as
 * often as the timer of an idle device would, so a fault of a moment does not
 * hold them back until a long download ends.
 */
const REPEAT_RETRY_MS = 30_000;

/**
 * After how many syncs in a row the rows of an author count as stuck: the peer
 * answered each shipment that started with the same row, refused nothing by
 * name, and its position never reached the row. The peer then runs a version
 * that keeps a newer version of the row to itself, or this node cannot store
 * the version that the peer returned, or the peer lost the row.
 *
 * Stuck rows go out again only together with a newer row of their author. One
 * sync is not enough, because a lost answer or a repair also sends rows twice.
 *
 * The count lives on the engine instance. A restart forgets it, which costs a
 * few more shipments, and a stored count would need a migration of its own.
 */
const SYNCS_UNTIL_STUCK = 3;

/** Syncs in a row that may refuse a repair before the repair ends. */
const MAX_REPAIR_REFUSALS = 3;

/** Tries of one {@link SyncEngine.checkNow} to find a moment without changes. */
const CHECK_TRIES = 5;

/** Separate tries after which a row that got nowhere stands still. */
const TRIES_BEFORE_STILL = 3;

/** Tries closer together than this are one try: they can meet one fault. */
const TRY_SPACING_MS = 60_000;

/**
 * The rows of one writer that the receiving side did not take, in one direction.
 *
 * `noteTry` counts the tries after each round. After three separate tries the
 * rows stand still, and two places treat them apart: `judge` counts them as
 * missing in place of waiting for them, and a round that carries a repair leaves
 * them to the next round.
 */
interface RejectedRows {
  /** The last row that went across. */
  readonly position: HLCTimestamp | undefined;
  /** The times of the last separate tries, oldest first. */
  readonly tries: readonly number[];
  /** The newest row that the last try covered. */
  readonly newest: HLCTimestamp;
  /** The check whose sync made the last try, or null. */
  readonly check: symbol | null;
}
import type {
  AcquireResult,
  AppSyncableRowEntry,
  CheckNowResult,
  ExchangeOptions,
  ExchangeResult,
  FileSyncEngine,
  FileSyncManifest,
  SyncEngine,
  SyncEngineOptions,
  SyncExchangeResponse,
  SyncOptions,
  SyncRecordItem,
  SyncResult,
  TransferOutcome,
  UnstoredCause,
  UnstoredChange,
  VerifyResult,
  Watermarks,
} from "./types.js";
import { COMMON_DATA_DIGEST_SCOPE, appTableScope } from "./types.js";
import { createChangeNotifier } from "./change-notifier.js";
import { createMemoryUploadQueueStore } from "./upload-queue-store.js";
import { createUploadTarget, createUploader } from "./uploader.js";
import { createFileSyncEngine } from "./file-sync-engine.js";
import { groupInboundByNodeId, inboundItemHlc, type InboundItem } from "./inbound-order.js";
import {
  changeLiveRecord,
  GUARDED_WRITE_ATTEMPTS,
  applyRecordMetadata,
  applyRepairFloors,
  armRepairFloors,
  bucketsPeerIsMissing,
  deleteRecordMetadata,
  restoreRecordMetadata,
  digestIsScoped,
  foldDigestScopes,
  loadMetadataForRecords,
  mergeDigestBuckets,
  MissingFieldError,
  repairFloorsFor,
  scopeDigestBuckets,
  totalRows,
  DEFAULT_BUCKET_PREFIX_LENGTH,
  type DigestBucket,
  type RepairFloor,
  type RepairFloors,
} from "@starkeep/storage-adapter";
import {
  afterJudged,
  afterMoving,
  currentRecord,
  isDue,
  everyRepair,
  repairsInBudget,
  startCheck,
  type CheckRecord,
  type Judged,
  type ChooseRepairs,
  type StoredStop,
} from "./check-schedule.js";
import { SyncRefusedError } from "./errors.js";
import { mergeRecord } from "./merge-record.js";
import { advanceWatermark, justBelow, mergeWatermarks } from "./watermarks.js";
import {
  computeCeilings,
  cutRound,
  scanBound,
  withinBound,
  type RoundItem,
  type StreamTruncation,
} from "./round-cut.js";
import type { BlobCandidate, ResidencyVerdict } from "./residency-policy.js";
import { planByteWindow } from "./byte-window.js";
import {
  advanceBytesWatermark,
  blobCandidateForRecord,
  cloudExcludedRecords,
  FILE_RECORDS_TABLE,
  fileRowOfAppRow,
  fileRowOfRecord,
  manifestForAppRow,
  manifestForRecord,
  scanFileRows,
  type FileRow,
  type FileRowSources,
} from "./file-rows.js";

export { blobCandidateForRecord };

/**
 * What the outbound backlog check found.
 *
 * Two facts rather than one because a table that would not read is not a table
 * with nothing in it, and the two callers want opposite things from that:
 * `sync()` may safely guess "nothing owed" (the pushing round re-reads it and
 * logs properly), while `verify()` must decline the comparison entirely.
 */
interface OutboundBacklog {
  /** Something is owed to the peer, as far as we could see. */
  readonly owed: boolean;
  /** Every stream on this channel answered. False means `owed` is a guess. */
  readonly readable: boolean;
}

/**
 * The shape of "no check was performed", which is not the shape of "checked and
 * found nothing wrong". Every guard in `verify()` that declines to compare
 * returns this, so a caller cannot mistake a refusal for a clean bill of health.
 *
 * `supported: false` is **in the constant**, not added by each call site. It was
 * the other way round — a constant declaring `true` and five callers each
 * remembering to spread it and override the field. All five did remember. The
 * sixth would not have, and the failure mode of forgetting is the worst one
 * available here: a verification that answers "clean" when nothing was verified
 * is how a divergence stays undiscovered, which is the entire thing `verify()`
 * exists to prevent. A caller that genuinely checked says `supported: true`
 * explicitly, which is one site rather than five and reads as a claim rather
 * than as the absence of an override.
 */
const NOT_VERIFIED: VerifyResult = {
  supported: false,
  settled: false,
  localRows: 0,
  peerRows: 0,
  missingAtPeer: 0,
  missingLocally: 0,
  pendingUpload: 0,
  pendingDownload: 0,
  filesOwed: 0,
  filesOwedCapped: false,
};

/**
 * How many owed files `verify()` counts before it stops, unless the options
 * say otherwise. Enough to tell "a few" from "many"; a person reading "10000+
 * files still to upload" needs no exact figure.
 */
const DEFAULT_FILES_OWED_CAP = 10_000;

/**
 * Sync engine: drives one version-vector exchange round per tick.
 *
 * Rows and files move on two watermarks. Rows ship as soon as a round runs,
 * and the rows watermark advances past every row that applied. Files follow
 * against a **bytes watermark**: this node's own for downloads, and the peer's
 * reported one for uploads. A file that fails holds only the bytes watermark,
 * so its row still shows and later rows still arrive. See `file-rows.ts`.
 *
 * Common records (SR) and app-record rows in the reserved `_starkeep_sync_records`
 * table (AR) are interleaved per nodeId in HLC order so the contiguous-prefix
 * rule covers both streams, for rows and for files alike. Without that, a
 * per-nodeId watermark could leapfrog a failed item.
 *
 * There is no scan-everything reconciliation pass. There is no `sync_status`.
 * Steady state issues zero storage HEAD requests: the watermark deltas tell
 * us exactly which records (and therefore which blobs) need attention.
 */
export function createSyncEngine(options: SyncEngineOptions): SyncEngine {
  const {
    localDatabaseAdapter,
    localObjectStorage,
    remoteObjectStorage,
    transport,
    clock,
    syncState,
    appSyncableSource,
    syncCommonRecords = true,
    residency,
  } = options;

  // Round budget. Bytes bind on a blob channel, item count on a row channel;
  // see the cut in `exchange()` for why both are needed and why neither alone
  // is enough.
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  const filesOwedCap = options.filesOwedCap ?? DEFAULT_FILES_OWED_CAP;
  const transferConcurrency = Math.max(
    1,
    options.transferConcurrency ?? DEFAULT_TRANSFER_CONCURRENCY,
  );

  const changeNotifier = createChangeNotifier();
  const fileSyncEngine = createFileSyncEngine();

  /**
   * Per author: up to where the peer answered a push without halting. Its own
   * coverage can stay below this for good, because a newer version by another
   * author replaces a row there. In memory only: the next push asks again, and
   * a push that the peer refuses ends the claim for its authors.
   */
  let takenByPeer: Watermarks = {};
  /**
   * Per direction and author: rows that the peer refuses, or that this node
   * cannot store. The check waits for rows that move, and never for rows that
   * stand still. A restart counts again, except with `selfCheck`, whose record
   * keeps the tries.
   *
   * `shippedInVain` holds the opposite: rows that the peer answered for without a
   * refusal, although its coverage never reaches them.
   */
  const rejectedRows = {
    up: new Map<string, RejectedRows>(),
    down: new Map<string, RejectedRows>(),
  };
  /** Never goes back and never jumps ahead, so a changed clock makes no tries separate. */
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  /** The {@link SyncEngine.checkNow} under way, or the sync that a due check follows. */
  let check: symbol | null = null;
  /**
   * Whether the last sync ran until nothing was left to do or nothing moved. A
   * sync that its caller or the round cap stopped did not, nor one that threw.
   */
  let syncEnded = false;
  /**
   * Whether the uploader still has what an earlier process told it, so that a
   * stored `offered` holds. An upload queue in memory starts empty.
   */
  let queueRemembers = options.uploadQueue !== undefined;
  /**
   * Set once a push that held the repairs of several authors failed. Each round
   * then repairs one author, which shows whose repair the peer does not take.
   * Lasts until the next sync.
   */
  let repairOneByOne = false;
  /**
   * Authors whose repair failed alone, with the error. The next sync tries
   * again: more rounds of the same sync would count one fault of the cloud
   * several times.
   */
  const setAside = new Map<string, string>();
  /** Per direction and author: the last separate try that stopped inside the repair. */
  const repairStops = { up: new Map<string, number>(), down: new Map<string, number>() };

  async function loadOwnWatermarks(): Promise<Watermarks> {
    if (!syncState) return {};
    return syncState.getWatermarks();
  }

  async function loadPeerWatermarks(): Promise<Watermarks> {
    if (!syncState) return {};
    return syncState.getPeerWatermarks();
  }

  async function loadRepairFloors(): Promise<RepairFloors> {
    if (!syncState) return {};
    return syncState.getRepairFloors();
  }

  async function loadInboundFloors(): Promise<RepairFloors> {
    if (!syncState) return {};
    return syncState.getInboundFloors();
  }

  /**
   * Have the uploader read the files of each armed repair again, once for each
   * repair.
   *
   * At the start of an exchange, because its answer can move the peer's bytes
   * watermark past the lost rows while they are still missing there. Not at the
   * check that armed the repair: the repair can also bring back a row that the
   * peer loses after the check, and that row's file must be offered too.
   *
   * The uploader stores its marks first and the flag follows, so a stop in
   * between only makes the next exchange ask again. A repair that an older
   * version stored has no flag, and gets its files the same way.
   *
   * A repair with `ownFiles` is left out. See {@link offerFilesOf}.
   */
  async function offerRepairFiles(): Promise<void> {
    if (!syncState) return;
    const floors = await loadRepairFloors();
    const waiting = Object.entries(floors).filter(
      ([, f]) => !f.ownFiles && (!f.offered || !queueRemembers),
    );
    if (waiting.length === 0) return;
    uploads.readAgain(
      applyRepairFloors({}, Object.fromEntries(waiting)),
      await loadPeerWatermarks(),
    );
    // The uploader sees the lowered watermark now. Seen after the first
    // exchange, the drop would make it read the same files a second time.
    uploads.afterExchange(null);
    await syncState.setRepairFloors({
      ...floors,
      ...Object.fromEntries(waiting.map(([author, f]) => [author, { ...f, offered: true }])),
    });
    queueRemembers = true;
  }

  /**
   * Offer the files of the rows that a repair with `ownFiles` ships. The queue
   * remembers them before the rows leave. When the queue cannot take them, the
   * uploader reads all files above the repair again, so none is forgotten.
   */
  async function offerFilesOf(
    repairs: RepairFloors,
    records: readonly AnyRecord[],
    appRows: readonly AppSyncableRowEntry[],
  ): Promise<void> {
    const own = Object.fromEntries(Object.entries(repairs).filter(([, f]) => f.ownFiles));
    const rows = [
      ...records.map(fileRowOfRecord),
      ...appRows.filter(({ table }) => table === FILE_RECORDS_TABLE).map(fileRowOfAppRow),
    ].filter(({ hlc }) => own[hlc.nodeId]);
    if (rows.length === 0 || (await uploads.offer(rows))) return;
    uploads.readAgain(applyRepairFloors({}, own), await loadPeerWatermarks());
  }

  /**
   * Bucketed row counts over **this channel's** data plane.
   *
   * Scoped the same way every other operation on the channel is: the Drive
   * channel digests common records and labels, a per-app channel digests that
   * app's tables. A digest that always covered common records would compare a
   * per-app channel against rows it never carries — arming floors for a repair
   * the channel cannot perform, and reporting divergence that means nothing.
   */
  async function localBucketDigest(
    prefixLength: number,
  ): Promise<{ buckets: DigestBucket[]; scopes: string[]; complete: boolean }> {
    const buckets: DigestBucket[] = [];
    const scopes: string[] = [];
    let complete = true;
    if (syncCommonRecords) {
      scopes.push(COMMON_DATA_DIGEST_SCOPE);
      try {
        buckets.push(
          ...scopeDigestBuckets(
            await localDatabaseAdapter.bucketDigest(prefixLength),
            COMMON_DATA_DIGEST_SCOPE,
          ),
        );
      } catch (err) {
        console.warn(`[sync] bucketDigest failed for common records: ${(err as Error).message}`);
        complete = false;
      }
    }
    if (appSyncableSource) {
      for (const ns of appSyncableSource.namespaces.list()) {
        for (const tableInfo of ns.tables) {
          const scope = appTableScope(ns.appId, tableInfo.name);
          scopes.push(scope);
          try {
            buckets.push(
              ...scopeDigestBuckets(
                await appSyncableSource.applier.bucketDigest(
                  ns.appId,
                  tableInfo.name,
                  prefixLength,
                ),
                scope,
              ),
            );
          } catch (err) {
            console.warn(
              `[sync] bucketDigest failed for ${ns.appId}.${tableInfo.name}: ${(err as Error).message}`,
            );
            // A table we could not count is not a table we hold nothing in.
            // Treating the failure as a zero makes every bucket in it look like
            // a hole — the loudest possible false alarm, and one that would arm
            // a full-library repair in both directions.
            complete = false;
          }
        }
      }
    }
    return { buckets: mergeDigestBuckets(buckets), scopes: scopes.sort(), complete };
  }

  /**
   * Is anything owed to the peer right now?
   *
   * Deliberately asks for a single row rather than counting: the delta scans
   * short-circuit on the per-author watermark comparison, so with nothing owed
   * this is one grouped index read per stream and no table access at all.
   *
   * The round that follows repeats those grouped reads, which looks like an
   * obvious thing to thread through and is not worth it. Caching them would
   * mean holding a snapshot of `MAX(updated_at)` across rounds while rows are
   * being written underneath — trading two index-only reads for a staleness
   * bug on the scan the whole design rests on. Pay the reads.
   *
   * `up` replaces the position that the next push starts from, for the check.
   */
  async function hasOutboundBacklog(up?: Watermarks): Promise<OutboundBacklog> {
    // Stuck rows send nothing, so they are no backlog until a newer row lands.
    const peerWatermarks =
      up ??
      mergeWatermarks(
        lowerToFloors(await loadPeerWatermarks(), await loadRepairFloors()),
        stuckRows(),
      );
    // `readable` exists because the two callers want opposite things from a
    // stream that would not read. `sync()` only needs to know whether to spend a
    // pull-first round, and guessing "no backlog" there costs nothing — the
    // pushing round that follows reads the same rows and logs the failure
    // properly. `verify()` is about to compare row counts and arm repairs off
    // the answer, and for that a swallowed error is a comparison it should have
    // declined: an unreadable stream would read as a drained outbound side, so
    // every bucket it holds gets reported as loss on the peer's end.
    let readable = true;
    // The common-record probes are inside the guard for the same reason the
    // app-table loop below is. On the Drive channel these are the *only* two
    // streams, so without the guard both callers would get an exception in place
    // of `readable: false`. `localBucketDigest` catches the same failure, so one
    // fault gives one answer, `supported: false`.
    if (syncCommonRecords) {
      try {
        if ((await localDatabaseAdapter.querySince(peerWatermarks, 1)).rows.length > 0) {
          return { owed: true, readable: true };
        }
        if ((await localDatabaseAdapter.queryLabelsSince(peerWatermarks, 1)).rows.length > 0) {
          return { owed: true, readable: true };
        }
      } catch (err) {
        console.warn(`[sync] backlog check failed for common records: ${(err as Error).message}`);
        readable = false;
      }
    }
    if (appSyncableSource) {
      for (const ns of appSyncableSource.namespaces.list()) {
        for (const tableInfo of ns.tables) {
          try {
            const page = await appSyncableSource.applier.scanSince(
              ns.appId,
              tableInfo.name,
              peerWatermarks,
              1,
            );
            if (page.rows.length > 0) return { owed: true, readable };
          } catch (err) {
            console.warn(
              `[sync] backlog check failed for ${ns.appId}.${tableInfo.name}: ${(err as Error).message}`,
            );
            readable = false;
          }
        }
      }
    }
    return { owed: false, readable };
  }

  // Without a state store, the two bytes watermarks live as long as the engine.
  // Tests and one-off engines run that way; every real node has a store.
  let memoryByteWatermarks: Watermarks | null = null;
  let memoryPeerByteWatermarks: Watermarks | null = null;

  async function loadByteWatermarks(): Promise<Watermarks | null> {
    return syncState ? syncState.getByteWatermarks() : memoryByteWatermarks;
  }

  async function saveByteWatermarks(watermarks: Watermarks): Promise<void> {
    if (syncState) await syncState.setByteWatermarks(watermarks);
    else memoryByteWatermarks = watermarks;
  }

  async function loadPeerByteWatermarks(): Promise<Watermarks | null> {
    return syncState ? syncState.getPeerByteWatermarks() : memoryPeerByteWatermarks;
  }

  async function savePeerByteWatermarks(watermarks: Watermarks): Promise<void> {
    if (syncState) await syncState.setPeerByteWatermarks(watermarks);
    else memoryPeerByteWatermarks = watermarks;
  }

  /** This channel's file-bearing rows, on this node. */
  const localFileRows: FileRowSources = {
    records: syncCommonRecords ? localDatabaseAdapter : null,
    fileTables: appSyncableSource
      ? appSyncableSource.namespaces
          .list()
          .filter((ns) => ns.tables.some((t) => t.name === FILE_RECORDS_TABLE))
          .map((ns) => ({
            appId: ns.appId,
            scanSince: (watermarks: Watermarks, limit: number) =>
              appSyncableSource.applier.scanSince(ns.appId, FILE_RECORDS_TABLE, watermarks, limit),
          }))
      : [],
  };

  /**
   * Uploads, beside the round. The uploader reads the watermark the round
   * saves — lowered to the floor of a repair without `ownFiles`, so it offers
   * the files above the floor again — and writes only its own tables. See
   * `uploader.ts`.
   */
  // The uploader's clock, so the time an exchange began and the time a file
  // was sent compare on one scale.
  const uploaderClock = options.uploaderTimers
    ? () => options.uploaderTimers!.now()
    : () => Date.now();
  const uploads = createUploader({
    sources: localFileRows,
    records: syncCommonRecords ? localDatabaseAdapter : null,
    localObjectStorage,
    target: createUploadTarget(remoteObjectStorage),
    store: options.uploadQueue ?? createMemoryUploadQueueStore(),
    loadCloudBytes: async () => {
      const peer = await loadPeerByteWatermarks();
      if (peer === null) return null;
      const floors = Object.entries(await loadRepairFloors()).filter(([, f]) => !f.ownFiles);
      return lowerToFloors(peer, Object.fromEntries(floors));
    },
    ...(options.uploaderTimers ? { timers: options.uploaderTimers } : {}),
  });

  /**
   * Keys a "not yet" download found missing at the peer, with when. Skipped
   * for {@link PEER_LACKS_RETRY_MS}, for the mirror of the reason above:
   * retrying the same missing files every round would crowd out the ones that
   * have arrived. Cleared when a sync starts.
   */
  const peerLacks = new Map<string, number>();

  /**
   * Per author: the last shipment that started at the peer's position, until
   * the position reaches its first row.
   */
  const shippedInVain = new Map<string, Attempt>();
  /** Whether the round is part of a sync. A single round ships whatever is not stuck. */
  let insideSync = false;

  /** Per author with stuck rows: its newest row, up to which everything waits. */
  function stuckRows(): Watermarks {
    const out: Watermarks = {};
    for (const [nodeId, last] of shippedInVain) {
      if (last.syncsInVain >= SYNCS_UNTIL_STUCK) out[nodeId] = last.newest;
    }
    return out;
  }

  /**
   * Whether the rows of an author wait this round. A newer row than the last
   * time goes out at once: it lifts the peer's position over the rows before it.
   */
  function waits({ first, newest }: Span): boolean {
    const last = shippedInVain.get(first.nodeId);
    if (!last || compareHLC(last.first, first) !== 0 || compareHLC(last.newest, newest) !== 0) {
      return false;
    }
    if (last.syncsInVain >= SYNCS_UNTIL_STUCK) return true;
    return (
      insideSync &&
      last.times >= SHIPMENTS_OF_ONE_ROW &&
      performance.now() - last.at < REPEAT_RETRY_MS
    );
  }

  /** Counts one more sync for each author whose rows the peer answered for and does not report. */
  function judgeAttempts(peer: Watermarks): void {
    for (const [nodeId, last] of shippedInVain) {
      if (!isAbove(last.first, peer[nodeId])) shippedInVain.delete(nodeId);
      else if (last.times > 0 && last.answered) last.syncsInVain += 1;
    }
  }

  function rememberBounded<T>(store: Map<T, number>, key: T): void {
    if (store.size >= TRANSFER_MEMORY_LIMIT) store.clear();
    store.set(key, Date.now());
  }

  async function localHas(key: string): Promise<boolean> {
    try {
      return await localObjectStorage.has(key);
    } catch (err) {
      console.warn(`[sync] could not check local storage for ${key}: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * Where the files this node may lack begin, per author.
   *
   * A node with no bytes watermark yet starts from `initial`, its rows
   * watermark before this round. An inbound repair re-receives rows in a range
   * this node may have lost, and their files are owed again as much as the
   * rows are: a bytes watermark above the repair would never look at them. So
   * the walk starts no higher than the repair's floor. Files still here are
   * found present at once, and declined files are decided again under the
   * current policy.
   */
  async function owedFilesFrom(
    stored: Watermarks | null,
    initial: Watermarks,
  ): Promise<Watermarks> {
    return lowerToFloors(stored ?? initial, await loadInboundFloors());
  }

  /**
   * Owe the file of a row that lands below this node's bytes watermark, where
   * no file pass would look for it. The watermark falls to just below the row,
   * and it is stored before the row, so a failed download or a restart leaves
   * the file owed.
   */
  async function oweFileBelow(
    at: HLCTimestamp,
    file: FileSyncManifest | null,
    initial: Watermarks,
  ): Promise<void> {
    if (!file || (await localHas(file.objectStorageKey))) return;
    const bytes = (await loadByteWatermarks()) ?? initial;
    if (isAbove(at, bytes[at.nodeId])) return;
    await saveByteWatermarks({ ...bytes, [at.nodeId]: justBelow(at) });
  }

  /**
   * Fetch nothing, and record where a later round must start. A rows-only
   * round does this in place of {@link downloadOwedFiles}, and so does a round
   * whose file scan will not read.
   *
   * Saving nothing would lose files in two cases, because the round goes on to
   * move what {@link owedFilesFrom} reads. A node with no bytes watermark would
   * start from a rows watermark that has since passed this round's rows. And a
   * repair retires its floor once its rows are in, files or not.
   */
  async function leaveFilesOwed(initial: Watermarks): Promise<FilePassResult> {
    const stored = await loadByteWatermarks();
    const from = await owedFilesFrom(stored, initial);
    if (stored === null || !sameWatermarks(stored, from)) await saveByteWatermarks(from);
    return EMPTY_FILE_PASS;
  }

  /**
   * Download the files this node wants and lacks, and advance its bytes
   * watermark over what it now holds.
   *
   * Works from this node's own rows, not from the round's response. A file is
   * owed from the moment its row lands until it arrives or is declined, and
   * the bytes watermark is the only record of that: the rows watermark has
   * already moved past the row, so the peer will not send it again.
   *
   * `peerBytes` decides how loud a failure is. At or below it, the peer has
   * said it holds the file, and a failed download is a fault. Above it, the
   * file is usually still on its way up from the node that wrote it.
   */
  async function downloadOwedFiles(
    peerBytes: Watermarks | null,
    initial: Watermarks,
  ): Promise<FilePassResult> {
    const stored = await loadByteWatermarks();
    const from = await owedFilesFrom(stored, initial);
    const scan = await scanFileRows(localFileRows, from, maxItems);
    if (!scan.readable) return { ...(await leaveFilesOwed(initial)), failed: true };

    interface Classified {
      readonly row: FileRow;
      satisfied: boolean;
      elided: boolean;
      readonly available: boolean;
      verdict: ResidencyVerdict | null;
    }
    const classified: Classified[] = [];
    const owed: Classified[] = [];
    let failed = false;
    for (const row of scan.rows) {
      const entry: Classified = {
        row,
        satisfied: false,
        elided: false,
        available: false,
        verdict: null,
      };
      if (!row.manifest || (await localHas(row.manifest.objectStorageKey))) {
        classified.push({ ...entry, satisfied: true });
        continue;
      }
      if (residency && row.candidate) {
        // Caught: `decide` is a host callback doing real I/O, and a throw here
        // must cost one file a round, not the round.
        try {
          entry.verdict = await residency.decide(row.candidate);
        } catch (err) {
          console.warn(
            `[sync] residency decide failed for ${row.itemId} (${row.manifest.objectStorageKey}): ${(err as Error).message}`,
          );
          failed = true;
          classified.push(entry);
          continue;
        }
        if (entry.verdict.decision === "elide") {
          classified.push({ ...entry, satisfied: true, elided: true });
          continue;
        }
      }
      const peer = peerBytes?.[row.hlc.nodeId];
      const available =
        peerBytes === null || (peer !== undefined && compareHLC(row.hlc, peer) <= 0);
      const owedEntry: Classified = { ...entry, available };
      classified.push(owedEntry);
      owed.push(owedEntry);
    }

    const now = Date.now();
    const plan = planByteWindow(
      owed.map((c) => ({ value: c, hlc: c.row.hlc, bytes: c.row.manifest!.sizeBytes })),
      {
        headBytes: maxBytes,
        opportunisticBytes: maxBytes,
        opportunisticMaxFiles: OPPORTUNISTIC_MAX_FILES,
        // Files the peer has said it holds come before files it may not, and
        // a file found missing a moment ago waits its turn.
        opportunisticOrder: (c) => (c.available ? 0 : 1),
        skip: (c) => {
          const at = peerLacks.get(c.row.manifest!.objectStorageKey);
          return !c.available && at !== undefined && now - at < PEER_LACKS_RETRY_MS;
        },
      },
    );

    let transferred = 0;
    let transferredBytes = 0;
    let landedSinceEvent: StarkeepId[] = [];
    let lastLandedEventAt = Date.now();
    const announceLanded = (): void => {
      if (landedSinceEvent.length === 0) return;
      changeNotifier.emit({
        eventType: "local-data-synced",
        recordIds: landedSinceEvent,
        timestamp: clock.now(),
      });
      landedSinceEvent = [];
      lastLandedEventAt = Date.now();
    };

    // One transfer per key: content-addressed keys can be shared by two rows.
    const byKey = groupByKey(
      [...plan.head, ...plan.opportunistic],
      (c) => c.row.manifest!.objectStorageKey,
    );
    await forEachConcurrent([...byKey.values()], transferConcurrency, async (sharing) => {
      const first = sharing[0]!;
      const manifest = first.row.manifest!;
      const quiet = sharing.every((c) => !c.available);
      const outcome = await transferOutcomeSafe(
        manifest,
        remoteObjectStorage,
        localObjectStorage,
        fileSyncEngine,
        "download",
        first.row.itemId,
        quiet,
      );
      if (outcome === "failed") {
        if (quiet) rememberBounded(peerLacks, manifest.objectStorageKey);
        else failed = true;
        return;
      }
      peerLacks.delete(manifest.objectStorageKey);
      if (outcome === "transferred") {
        transferred += 1;
        transferredBytes += manifest.sizeBytes;
      }
      for (const c of sharing) {
        // Recorded only once the bytes are here, so the node's record of what
        // it holds describes the disk. A failure reports the file unsatisfied
        // even though the bytes arrived: the next pass finds them present and
        // the record is written then.
        if (residency?.onLanded && c.row.candidate && c.verdict) {
          try {
            await residency.onLanded(c.row.candidate, c.verdict);
          } catch (err) {
            console.warn(
              `[sync] residency accounting failed for ${c.row.itemId} (${manifest.objectStorageKey}): ${(err as Error).message}`,
            );
            failed = true;
            continue;
          }
        }
        c.satisfied = true;
        if (c.row.recordId !== null) landedSinceEvent.push(c.row.recordId);
      }
      if (Date.now() - lastLandedEventAt >= LANDED_EVENT_INTERVAL_MS) announceLanded();
    });
    announceLanded();

    const next = advanceBytesWatermark(
      from,
      classified.map((c) => ({ hlc: c.row.hlc, satisfied: c.satisfied })),
      scan.ceilings,
    );
    const moved = !sameWatermarks(stored ?? initial, next);
    if (stored === null || moved) await saveByteWatermarks(next);

    // Declined files count once, in the round the watermark passes them. A
    // declined file above a stuck one is decided again every round until then,
    // and counting each decision would read as progress that is not happening.
    const elided = classified.filter((c) => {
      const passed = next[c.row.hlc.nodeId];
      return c.elided && passed !== undefined && compareHLC(c.row.hlc, passed) <= 0;
    }).length;

    const taken = new Set<Classified>([...plan.head, ...plan.opportunistic]);
    const availableLeftOver = owed.some((c) => c.available && !taken.has(c));
    return {
      transferred,
      transferredBytes,
      elided,
      failed,
      moved,
      hasMore: availableLeftOver || (scan.ceilings.size > 0 && moved),
    };
  }

  /**
   * Count the files this node still owes the peer: rows above the peer's
   * bytes watermark (lowered to any repair floor) whose file this node holds
   * and may send to the cloud. The uploader's discovery takes the same rows.
   */
  async function countOwedFiles(
    peerBytes: Watermarks,
  ): Promise<{ readonly count: number; readonly capped: boolean } | null> {
    const from = lowerToFloors(peerBytes, await loadRepairFloors());
    const scan = await scanFileRows(localFileRows, from, filesOwedCap);
    if (!scan.readable) return null;
    const held: FileRow[] = [];
    for (const row of scan.rows) {
      if (!row.manifest) continue;
      if (await localHas(row.manifest.objectStorageKey)) held.push(row);
    }
    const excluded = await cloudExcludedRecords(
      localDatabaseAdapter,
      held.flatMap((row) => (row.recordId === null ? [] : [row.recordId])),
    );
    const owed = new Set(
      held
        .filter((row) => row.recordId === null || !excluded.has(row.recordId))
        .map((row) => row.manifest!.objectStorageKey),
    );
    // Rows past where the scan stopped may name more: the count is a floor.
    const capped = owed.size >= filesOwedCap || scan.ceilings.size > 0;
    return { count: Math.min(owed.size, filesOwedCap), capped };
  }

  /**
   * The peer refused the repair of `author` and took the same round without it.
   * A fault of a moment looks the same, so only a repair that the peer refuses
   * in {@link MAX_REPAIR_REFUSALS} syncs in a row ends.
   */
  async function countRefusal(author: string, err: SyncRefusedError): Promise<void> {
    const { [author]: floor, ...others } = await loadRepairFloors();
    if (!syncState || !floor) return;
    const refusals = (floor.refusals ?? 0) + 1;
    const ends = refusals >= MAX_REPAIR_REFUSALS;
    if (ends) setAside.delete(author);
    console.warn(
      `[sync] the peer refused the repair of ${author}, ${refusals} in a row${ends ? ", so it ends" : ""}: ${err.message}`,
    );
    await syncState.setRepairFloors(
      ends ? others : { ...others, [author]: { ...floor, refusals } },
    );
  }

  /**
   * Whether a repair that stopped at one of its own rows made a separate try. A
   * peer or a store that fails for a few seconds must not end a repair.
   */
  function isSeparateStop(direction: Map<string, number>, author: string): boolean {
    const at = monotonicNow();
    const last = direction.get(author);
    if (last !== undefined && at - last < TRY_SPACING_MS) return false;
    direction.set(author, at);
    return true;
  }

  /** The position of each author on the way up and down, repairs included. */
  async function positions(): Promise<{ up: Watermarks; down: Watermarks }> {
    return {
      up: lowerToFloors(
        mergeWatermarks(await loadPeerWatermarks(), takenByPeer),
        await loadRepairFloors(),
      ),
      down: lowerToFloors(await loadOwnWatermarks(), await loadInboundFloors()),
    };
  }

  /**
   * Take note of an answered round in one direction. A round that moved no
   * position is a try for every row up to `newest`, also for a row that waits
   * behind the ones that stopped the round.
   *
   * A round that moved one clears the count of each author that moved. It also
   * clears the count of an author without a row in the round: that one waits
   * for its turn in a queue that moves.
   *
   * A round that left out the stopped rows of an author says nothing of them.
   */
  function noteTry(
    direction: Map<string, RejectedRows>,
    round: {
      readonly moved: boolean;
      readonly position: Watermarks;
      readonly newest: Watermarks;
      readonly offered: ReadonlySet<string>;
      readonly leftOut?: ReadonlySet<string>;
    },
  ): void {
    const at = monotonicNow();
    for (const author of new Set([...direction.keys(), ...Object.keys(round.newest)])) {
      if (round.leftOut?.has(author)) continue;
      const before = direction.get(author);
      const from = round.position[author];
      const newest = round.newest[author];
      const arrived = !newest || (from && compareHLC(from, newest) >= 0);
      // A position that fell belongs to a repair below the same stopped rows.
      const climbed = before && from && (!before.position || compareHLC(from, before.position) > 0);
      if (arrived || climbed || (round.moved && !round.offered.has(author))) {
        direction.delete(author);
      }
      if (arrived || round.moved) continue;
      const tries = direction.get(author)?.tries ?? [];
      const last = tries.at(-1);
      const separate = last === undefined || at - last >= TRY_SPACING_MS;
      direction.set(author, {
        position: from,
        tries: separate ? [...tries, at].slice(-TRIES_BEFORE_STILL) : tries,
        newest,
        check,
      });
    }
  }

  /**
   * The changes that this node could not store, by their time, which names the
   * writer as well. One round notes the first change of each writer that failed,
   * and the first one among the versions that the peer returned for a pushed row.
   * A writer has two when a lost change fails beside one that holds its newer
   * changes back.
   *
   * `rejectedRows` counts tries for the check. This keeps what a person needs to
   * know about the change, also after a repair gave it up, and on a full disk,
   * where a round fails before `rejectedRows` counts. In memory only.
   */
  const unstored = new Map<string, UnstoredChange & { readonly tries: readonly number[] }>();

  /** See {@link SyncEngine.unstoredChanges}. */
  const unstoredNow = (): readonly UnstoredChange[] =>
    [...unstored.values()]
      .filter(({ tries }) => tries.length === TRIES_BEFORE_STILL)
      .map(({ tries: _, ...change }) => change);

  /** Whether the installed version of the app declares no table for `change`. */
  function lacksTable(change: UnstoredChange["change"]): boolean {
    if (change.kind !== "appRow") return false;
    const tables = appSyncableSource?.namespaces.get(change.appId)?.tables;
    return tables !== undefined && !tables.some(({ name }) => name === change.table);
  }

  /** The change of `item`, and why it did not store, as far as this node can tell. */
  function explain(
    item: InboundItem,
    error: Error,
  ): Pick<UnstoredChange, "change" | "cause" | "error"> {
    // The app's manifest decides whether the app is too old, and not the error:
    // a declared table or field that the database lacks says nothing about the
    // version.
    const tables =
      item.kind === "appRow"
        ? appSyncableSource?.namespaces.get(item.entry.appId)?.tables
        : undefined;
    const table = tables?.find(({ name }) => item.kind === "appRow" && name === item.entry.table);
    const tooOld =
      table && error instanceof MissingFieldError
        ? !table.columns.some(({ name }) => name === error.field)
        : tables && !table;
    let cause: UnstoredCause = tooOld ? "app-too-old" : "other";
    if (/\bdisk is full\b/.test(error.message)) cause = "disk-full";
    return { change: describeChange(item, table?.pkColumns), cause, error: error.message };
  }

  /**
   * Take note of an answered round: `failed` holds the first and the last change
   * of each writer that did not store, and `returned` the same of the returned
   * versions. A change that the round had to bring, and that did not fail, is here
   * or replaced by a newer version. So is a returned version that did not fail.
   */
  function noteUnstored(
    failed: ReadonlyMap<string, FailedChanges>,
    returned: ReadonlyMap<string, FailedChanges>,
    round: {
      /** The positions that the request named. */
      readonly asked: Watermarks;
      /** This node's own positions, without repairs. */
      readonly own: Watermarks;
      /** The newest change of each writer that the peer holds. */
      readonly newest: Watermarks;
      readonly inbound: ReadonlyMap<string, readonly InboundItem[]>;
      readonly hasMore: boolean;
    },
  ): void {
    for (const [key, { at }] of unstored) {
      const author = at.nodeId;
      const asked = isAbove(at, round.asked[author]);
      const stop = (asked ? failed : returned).get(author);
      if (stop && !isAbove(inboundItemHlc(stop.item), at)) continue;
      const items = round.inbound.get(author) ?? [];
      const last = items.at(-1);
      const settled = asked
        ? !round.hasMore || (last && !isAbove(at, inboundItemHlc(last)))
        : items.some((item) => compareHLC(inboundItemHlc(item), at) === 0);
      if (settled) unstored.delete(key);
    }
    const now = monotonicNow();
    for (const [author, { item, error, last: lastFailed }] of [...failed, ...returned]) {
      const at = inboundItemHlc(item);
      const key = serializeHLC(at);
      const tries = unstored.get(key)?.tries ?? [];
      const last = tries.at(-1);
      const separate = last === undefined || now - last >= TRY_SPACING_MS;
      // The newer changes of the same answer are here, unless they failed as well.
      // The ones behind the answer never come, because each round starts at `at`.
      const newest = round.newest[author];
      const received = inboundItemHlc(round.inbound.get(author)!.at(-1)!);
      const newerMissing =
        isAbove(inboundItemHlc(lastFailed), at) || (newest && isAbove(newest, received));
      unstored.set(key, {
        at,
        ...explain(item, error),
        holdsBack: isAbove(at, round.own[author]) && !!newerMissing,
        tries: separate ? [...tries, now].slice(-TRIES_BEFORE_STILL) : tries,
      });
    }
  }

  const standsStill = (stop: RejectedRows | undefined): stop is RejectedRows =>
    stop?.tries.length === TRIES_BEFORE_STILL;

  /**
   * Per author: up to where the rows stand still, for the check under way. The
   * last try has to be one of its own, because what held the rows can be over
   * since an earlier one.
   */
  function stillUpTo(direction: Map<string, RejectedRows>): Watermarks {
    const out: Watermarks = {};
    for (const [author, stop] of direction) {
      if (check && stop.check === check && standsStill(stop)) out[author] = stop.newest;
    }
    return out;
  }

  const standing = (direction: Map<string, RejectedRows>) =>
    Object.keys(stillUpTo(direction)).length > 0;

  type RoundOptions = ExchangeOptions & Pick<SyncOptions, "signal">;

  /**
   * One round. `withRepairs` false leaves the repairs towards the peer out of
   * it: their rows stay here, and their floors keep their place. A `signal`
   * that aborted keeps a failed round from running again.
   */
  async function exchangeRound(
    options: RoundOptions | undefined,
    withRepairs: boolean,
  ): Promise<ExchangeResult> {
    if (withRepairs) await offerRepairFiles();
    // A pull-only round ships nothing and scans nothing outbound. It exists
    // so a sync session can **pull before it pushes**: `peerWatermarks` is a
    // cache of what the peer last said about itself, and after a round whose
    // response was lost it is stale-low, so pushing against it re-ships items
    // the peer already took.
    //
    // This is not an extra round trip to justify. The round still carries our
    // own watermarks and still takes delivery of everything the peer has for
    // us — it does the entire inbound half of the sync. The reason it has
    // nothing to push is simply that we have not yet learned what the peer
    // needs.
    let push = options?.push ?? true;
    const ownWatermarks = await loadOwnWatermarks();
    // What we *advertise* is what the responder scans above, so an inbound
    // repair is expressed by advertising less than we hold. Same trick as the
    // outbound floors, same reason it has to be a separate map: `ownWatermarks`
    // is recomputed from what lands every round and would swallow the
    // correction immediately. Understating coverage is always safe — it costs
    // a re-ship, and LWW makes the re-ship a no-op.
    const advertisedWatermarks = lowerToFloors(ownWatermarks, await loadInboundFloors());
    // Repair, when one is outstanding, is expressed by lowering the bound the
    // scan already takes — not by a second scan and not by a branch. The
    // scans below cannot tell a repair from an ordinary round.
    let priorPeerWatermarks = await loadPeerWatermarks();
    let priorPeerByteWatermarks = await loadPeerByteWatermarks();

    // Rows go ahead of their files only to a peer that reports which files it
    // holds. A peer that cannot would accept rows whose uploads nothing then
    // remembers: this node's scan starts above the peer's rows watermark, and
    // the uploader works from a bytes watermark the peer never sends. So
    // the first push to a peer asks first, with an exchange that carries and
    // returns no rows (`limit: 0`; see `verify()` for why that ships nothing).
    // The answer is stored, so the question is asked once per peer.
    let pushWithheld = false;
    if (push && priorPeerByteWatermarks === null) {
      const probe = await transport.exchange({ watermarks: advertisedWatermarks, limit: 0 });
      if (probe.responderByteWatermarks) {
        priorPeerByteWatermarks = probe.responderByteWatermarks;
        await savePeerByteWatermarks(probe.responderByteWatermarks);
        // The probe's coverage is fresher than the cache, by the reasoning
        // behind the pull-first round.
        priorPeerWatermarks =
          probe.coverageComplete === false
            ? mergeWatermarksUpward(priorPeerWatermarks, probe.responderWatermarks)
            : probe.responderWatermarks;
        if (syncState) await syncState.setPeerWatermarks(priorPeerWatermarks);
      } else {
        console.warn(
          "[sync] peer does not report a bytes watermark; pushing nothing until it does. Deploy the current cloud data server.",
        );
        push = false;
        pushWithheld = true;
      }
    }

    const armed = Object.entries(await loadRepairFloors()).filter(([a]) => !setAside.has(a));
    const repairs: RepairFloors = Object.fromEntries(
      !withRepairs ? [] : repairOneByOne ? armed.slice(0, 1) : armed,
    );
    // Per author: up to where the peer held the rows at some time. Its answers
    // return the rows that it took, so this node's own position says so as well,
    // also after the peer lost its newest row.
    const lastTaken = mergeWatermarks(priorPeerWatermarks, ownWatermarks);
    const peerWatermarks = lowerToFloors(priorPeerWatermarks, repairs);

    // ---------------------------------------------------------------------
    // Outbound: gather SR records and AR/AW rows the peer hasn't seen, then
    // walk per nodeId in HLC order with a contiguous-prefix rule. Rows ship
    // without waiting for their files: the uploader sends files beside the
    // round, against the peer's bytes watermark.
    // ---------------------------------------------------------------------
    //
    // Every scan below is a **delta scan**: the per-nodeId watermark filter
    // is pushed into the query, which seeks the `(node_id, updated_at)` index
    // once per author instead of reading the table and discarding whatever
    // the peer already has. That is what makes round N cost the same as round
    // 1. Reading every row every round would make a node that has shipped 30k
    // of 60k records read 30k rows to find the next 100.
    //
    // There is no cursor loop, and none is needed: every row that
    // comes back is genuinely owed, so `limit` rows is a full page by
    // construction. What gets left behind is not resumed from a token — the
    // peer's watermark has not advanced past it, so the next round selects it
    // again from the top. `hasMore` here therefore answers "should we run
    // another round?", not "where do I continue from?".
    let outboundHasMore = false;

    // Every stream reports how far it got, per author. Those marks are the
    // whole reason a shipment can be cut safely: the coverage watermark spans
    // all of them, so an item may only ship once *every* stream can vouch
    // that nothing older is still owed for its author. See `round-cut.ts`.
    const truncations: StreamTruncation[] = [];
    const candidates: RoundItem<OutboundItem>[] = [];
    let unreadableStream = false;

    // The marks of every table, before the first scan: rows that this node's
    // apps store during the scans wait for the next round. See `scanBound`.
    const marks: Watermarks[] = [];
    if (push && syncCommonRecords) {
      try {
        marks.push(
          await localDatabaseAdapter.getNodeWatermarks(),
          await localDatabaseAdapter.getLabelNodeWatermarks(),
        );
      } catch (err) {
        console.warn(
          `[sync] exchange could not read the marks of the common records: ${(err as Error).message}`,
        );
        unreadableStream = true;
      }
    }
    if (push && appSyncableSource) {
      for (const ns of appSyncableSource.namespaces.list()) {
        for (const tableInfo of ns.tables) {
          try {
            marks.push(await appSyncableSource.applier.getNodeWatermarks(ns.appId, tableInfo.name));
          } catch (err) {
            console.warn(
              `[sync] exchange could not read the marks of ${ns.appId}.${tableInfo.name}: ${(err as Error).message}`,
            );
            unreadableStream = true;
          }
        }
      }
    }

    // A round with a repair leaves out the rows that stand still. With such a row,
    // the peer would refuse the repair or stop at the row, and the repair would
    // send its span again in every sync. The next round offers the row. The round
    // after a failed repair leaves it out too, or it would hide whether the peer
    // refuses the repair alone.
    const leftOut = new Set(
      withRepairs && Object.keys(repairs).length === 0
        ? []
        : [...rejectedRows.up].filter(([, stop]) => standsStill(stop)).map(([author]) => author),
    );
    const bound = scanBound(marks);

    // Only the Drive channel ships common records. Per-app channels set
    // syncCommonRecords=false and leave this empty — they carry only
    // app-specific rows.
    if (push && syncCommonRecords) {
      // Caught for the same reason the app-table scan below is: an unreadable
      // common-record stream must not throw out of `exchange()` and `sync()`.
      // A stream that would not read might hold rows older than anything
      // else this round would ship, for any author — so the round ships
      // nothing and asks to be retried, rather than shipping a prefix with a
      // hole underneath it.
      try {
        const page = await localDatabaseAdapter.querySince(peerWatermarks, maxItems);
        truncations.push(page.truncated);
        for (const rec of page.rows) {
          candidates.push({
            value: { kind: "record", record: rec },
            hlc: rec.updatedAt,
            // Rows travel ahead of their files, so a row costs no byte
            // budget: its upload is the uploader's business, paced
            // there. Charging rows for their files would make a row wait
            // behind every earlier file from its author.
            bytes: 0,
          });
        }

        // Labels are common data too, so the same channel rule and the same
        // delta scan apply. A label is a row, never a blob, so it costs no
        // byte budget.
        const labelPage = await localDatabaseAdapter.queryLabelsSince(peerWatermarks, maxItems);
        truncations.push(labelPage.truncated);
        for (const label of labelPage.rows) {
          candidates.push({
            value: { kind: "label", label },
            hlc: label.updatedAt,
            bytes: 0,
          });
        }
      } catch (err) {
        console.warn(`[sync] exchange scan failed for common records: ${(err as Error).message}`);
        unreadableStream = true;
      }
    }

    // AR/AW scan. Every registered table is scanned every round, each with
    // the full item budget rather than a share of a running total. A table
    // skipped for lack of budget would be a stream that enumerated nothing,
    // which forces every author's ceiling to "nothing safe" and shuts the
    // round down entirely — a far worse outcome than reading a few hundred
    // extra indexed rows. The cut below discards the surplus.
    if (push && appSyncableSource) {
      for (const ns of appSyncableSource.namespaces.list()) {
        for (const tableInfo of ns.tables) {
          try {
            const page = await appSyncableSource.applier.scanSince(
              ns.appId,
              tableInfo.name,
              peerWatermarks,
              maxItems,
            );
            truncations.push(page.truncated);
            for (const entry of page.rows) {
              candidates.push({
                value: { kind: "appRow", entry },
                hlc: entry.timestamp,
                bytes: 0,
              });
            }
          } catch (err) {
            console.warn(
              `[sync] exchange scanSince failed for ${ns.appId}.${tableInfo.name}: ${(err as Error).message}`,
            );
            // A table we could not read might hold rows older than anything
            // else this round would ship, for any author. Treating that as
            // "nothing owed" is what opens a gap, so the round ships nothing
            // and asks to be retried.
            unreadableStream = true;
          }
        }
      }
    }

    const ceilings = computeCeilings(truncations);
    // Only the author's own repair carries a lost newest row. Such a row lies above
    // the peer's position, so any other round offers it like a new one. The last
    // try of a repair goes without it, because the peer may refuse this row and
    // take the older ones.
    const shipsUpTo = (author: string) => {
      const repair = repairs[author];
      const carriesNewest = repair && (repair.refusals ?? 0) < MAX_REPAIR_REFUSALS - 1;
      return (carriesNewest ? lastTaken : priorPeerWatermarks)[author];
    };
    for (const author of leftOut) {
      const ceiling = ceilings.get(author);
      const last = shipsUpTo(author);
      // The scan stopped behind the repair, so it read every row of it.
      if (ceiling && (!last || compareHLC(ceiling, last) >= 0)) ceilings.delete(author);
    }
    const mayShip = candidates.filter(
      ({ hlc }) => !leftOut.has(hlc.nodeId) || !isAbove(hlc, shipsUpTo(hlc.nodeId)),
    );
    // Authors whose rows stay here this round: re-shipping them has not worked,
    // over several syncs or within this one. They leave the round before the
    // cut, because their rows would otherwise fill its budget, and the rows of
    // the other authors would wait with them.
    const suppressedThisRound = new Set<string>();
    // Only rows that this round may send. A row that landed during the scans
    // would otherwise count as sent, and wait with the repeated ones.
    const owed = spanOfEach(
      mayShip.filter((c) => withinBound(c, bound)).map((c) => c.hlc),
      bound,
    );
    for (const [nodeId, span] of Object.entries(owed)) {
      if (waits(span)) suppressedThisRound.add(nodeId);
    }
    // An author of whom this node owes nothing any more has no stuck rows. Each
    // scan returns at least one row of every author with owed rows.
    if (push && !unreadableStream) {
      const stillOwed = new Set(candidates.map((c) => c.hlc.nodeId));
      for (const nodeId of [...shippedInVain.keys()]) {
        if (!stillOwed.has(nodeId)) shippedInVain.delete(nodeId);
      }
    }

    // A pull offers no row, and neither does a round that could not read a table.
    const offersRows = push && !unreadableStream;
    const cut = unreadableStream
      ? { taken: [] as RoundItem<OutboundItem>[], hasMore: true }
      : cutRound(
          mayShip.filter((c) => !suppressedThisRound.has(c.hlc.nodeId)),
          ceilings,
          bound,
          { maxBytes, maxItems },
        );
    // Rows that wait are still owed. Without them in this answer, a repair floor
    // below retires over a hole that nothing filled.
    if (cut.hasMore || suppressedThisRound.size > 0) outboundHasMore = true;

    const cappedRecords: AnyRecord[] = [];
    const cappedLabels: RecordLabel[] = [];
    const cappedAppRows: AppSyncableRowEntry[] = [];
    for (const item of cut.taken) {
      if (item.value.kind === "record") cappedRecords.push(item.value.record);
      else if (item.value.kind === "label") cappedLabels.push(item.value.label);
      else cappedAppRows.push(item.value.entry);
    }

    const outboundByNode = groupOutboundByNodeId(cappedRecords, cappedLabels, cappedAppRows);

    const outboundRecords: AnyRecord[] = [];
    const outboundLabels: RecordLabel[] = [];
    const outboundAppRows: AppSyncableRowEntry[] = [];

    // Highest position actually shipped per author this round, from which the
    // repair floors climb.
    const shippedHighWater: Record<string, HLCTimestamp> = {};
    for (const [nodeId, items] of outboundByNode) {
      // Every row ships. A row never waits for its file: the file is
      // owed to the peer until the peer's bytes watermark passes it, and the
      // uploader works from that watermark. See
      // `SyncExchangeResponse.responderByteWatermarks`.
      for (const item of items) {
        if (item.kind === "record") {
          outboundRecords.push(item.record);
        } else if (item.kind === "label") {
          outboundLabels.push(item.label);
        } else {
          outboundAppRows.push(item.entry);
        }
        const hlc = outboundItemHlc(item);
        const seen = shippedHighWater[nodeId];
        if (seen === undefined || compareHLC(hlc, seen) > 0) {
          shippedHighWater[nodeId] = hlc;
        }
      }
    }
    if (suppressedThisRound.size > 0) {
      console.warn(
        `[sync] not pushing ${suppressedThisRound.size} author(s) — repeatedly re-shipped without the peer's coverage advancing: ${[...suppressedThisRound].join(", ")}`,
      );
    }

    // Attach each shipping record's metadata row, read once for the whole
    // shipment rather than per record.
    //
    // Read here, after the cut, rather than at scan time: only the records that
    // actually ship need a row, and reading at scan time would pay for metadata
    // of records the round's budget cut off. A read failure is not allowed to fail the round — the
    // record row is the thing that must move, and metadata that missed this
    // round rides the next one.
    let outboundItems: SyncRecordItem[] = outboundRecords;
    if (outboundRecords.length > 0) {
      try {
        const metadataById = await loadMetadataForRecords(localDatabaseAdapter, outboundRecords);
        if (metadataById.size > 0) {
          outboundItems = outboundRecords.map((record) => {
            const metadata = metadataById.get(record.id);
            return metadata ? { ...record, metadata } : record;
          });
        }
      } catch (err) {
        console.warn(`[sync] outbound metadata read failed: ${(err as Error).message}`);
      }
    }

    await offerFilesOf(repairs, outboundRecords, outboundAppRows);

    const exchangeStartedAt = uploaderClock();
    let response: SyncExchangeResponse;
    try {
      response = await transport.exchange({
        watermarks: advertisedWatermarks,
        records: outboundItems.length > 0 ? outboundItems : undefined,
        labels: outboundLabels.length > 0 ? outboundLabels : undefined,
        appSyncableRows: outboundAppRows.length > 0 ? outboundAppRows : undefined,
        takesWinningVersions: true,
        limit: maxItems,
        maxBytes,
      });
    } catch (err) {
      // The peer fails a push whole, so one row of a repair that it never
      // takes would hold back every new row behind it for good. The round runs
      // again without the repair. When that round fails too, as in an outage
      // or with a new row at fault, it throws, and every repair stays.
      const inPush = Object.keys(repairs).filter((author) => shippedHighWater[author]);
      if (options?.signal?.aborted) throw err;
      if (inPush.length === 0) {
        // The peer's own answer to the rows, unlike an outage.
        if (err instanceof SyncRefusedError && offersRows) {
          // What it took of these authors before, it may have lost since.
          takenByPeer = Object.fromEntries(
            Object.entries(takenByPeer).filter(([author]) => !shippedHighWater[author]),
          );
          noteTry(rejectedRows.up, {
            moved: false,
            position: (await positions()).up,
            newest: bound,
            offered: new Set(outboundByNode.keys()),
          });
        }
        throw err;
      }
      if (inPush.length === 1) setAside.set(inPush[0]!, (err as Error).message);
      else repairOneByOne = true;
      const result = await exchangeRound(options, false);
      if (inPush.length === 1 && err instanceof SyncRefusedError) {
        await countRefusal(inPush[0]!, err);
      }
      return { ...result, progressed: true };
    }

    // Authors the responder stopped applying part-way through. Our shipment
    // for them left this node fine and was then discarded, so it is a failure
    // this side has no other way to see: the scans both report drained and the
    // round nonetheless landed nothing. Treated as a blocked shipment from here
    // on: the floors hold, and the round reports `blocked`.
    const haltedByPeer = new Set(response.haltedAuthors ?? []);
    if (haltedByPeer.size > 0) {
      console.warn(
        `[sync] peer halted ${haltedByPeer.size} author(s) this round: ${[...haltedByPeer].join(", ")}`,
      );
    }
    const taken = Object.entries(shippedHighWater).filter(([author]) => !haltedByPeer.has(author));
    const nowTaken = mergeWatermarks(takenByPeer, Object.fromEntries(taken));
    // Whether this round moved a position, on each way.
    let upMoved = !sameWatermarks(takenByPeer, nowTaken);
    let downMoved = false;
    takenByPeer = nowTaken;

    // ---------------------------------------------------------------------
    // Inbound: apply rows per nodeId in HLC order, interleaving SR snapshots
    // and AR/AW rows. The rows watermark advances past every row that
    // applied; files follow in the download pass, which keeps its own
    // watermark. peerWatermarks needs no per-item bookkeeping here: the
    // responder reports its coverage in `responderWatermarks` (computed
    // after applying our outbound), which replaces the whole map below.
    // ---------------------------------------------------------------------
    // A per-app channel (syncCommonRecords=false) must never apply common
    // records. The responder shouldn't ship them, but guard inbound too so
    // the channel split holds even if a peer over-ships.
    if (!syncCommonRecords && (response.records?.length ?? 0) > 0) {
      console.warn(
        `[sync] dropped ${response.records?.length ?? 0} common record(s) received on a per-app channel (syncCommonRecords=false)`,
      );
    }
    // Labels are common data too, so the same guard applies. Without this
    // the channel split would hold for records and silently not for
    // labels — the kind of gap that gets left out because the responder
    // "shouldn't" ship them.
    if (!syncCommonRecords && (response.labels?.length ?? 0) > 0) {
      console.warn(
        `[sync] dropped ${response.labels?.length ?? 0} record label(s) received on a per-app channel (syncCommonRecords=false)`,
      );
    }
    const mergedTables = new Set(response.mergedTables ?? []);
    const inboundByNode = groupInboundByNodeId(
      syncCommonRecords ? response.records : [],
      syncCommonRecords ? (response.labels ?? []) : [],
      response.appSyncableRows,
    );
    const appliedIds: StarkeepId[] = [];
    const ownSafeAdvance = new Map<string, HLCTimestamp>();
    let elidedCount = 0;

    // Authors whose inbound run broke on a row that would not apply. It
    // gates inbound-floor retirement: the floor is the only thing still
    // asking the peer for the rows underneath the hole.
    const inboundBrokeFor = new Set<string>();

    // Rows first, every one of them, then files in their own pass.
    //
    // A row never waits for a file: a round carrying a 40 MB video would keep
    // every row behind it out of the database for the length of the download.
    // A grid needs only the row to paint a placeholder, so rows apply and are
    // announced at once. The rows watermark advances past every row that
    // applied, stopping at the first that did not, and files are owed against
    // the separate bytes watermark until they land. `brokenAt` holds that
    // first failed row.
    const brokenAt = new Map<string, number>();
    const failed = new Map<string, FailedChanges>();
    const failedReturns = new Map<string, FailedChanges>();
    // A row at or below the position that this node named is no part of the run.
    // The peer returns it as the newer version of a row that this node pushed
    // (`transports/winning-versions.ts`).
    const isReturned = (hlc: HLCTimestamp) => !isAbove(hlc, advertisedWatermarks[hlc.nodeId]);
    const markBroken = (nodeId: string, index: number, item: InboundItem, error: Error): void => {
      const returned = isReturned(inboundItemHlc(item));
      const noted = returned ? failedReturns : failed;
      // An author's items come in order, so the first call names the first failure.
      const first = noted.get(nodeId);
      if (first) {
        first.last = item;
        return;
      }
      noted.set(nodeId, { item, error, last: item });
      // This node pushes its older version again, and the peer answers again.
      if (!returned) brokenAt.set(nodeId, index);
    };

    for (const [nodeId, items] of inboundByNode) {
      for (const [index, item] of items.entries()) {
        if (item.kind === "record") {
          // The passenger comes off before the row goes to `put`. Splitting
          // here rather than letting the adapter ignore an unknown field
          // keeps the two writes visibly separate — one is a whole snapshot,
          // the other is a column merge that deliberately is not.
          const { metadata: incomingMetadata, ...snapshot } = item.record;
          let current = await localDatabaseAdapter.get(snapshot.id);
          // What this node holds for the record afterwards. The metadata
          // cascade reads *this* rather than the incoming snapshot, because
          // the two disagree whenever the snapshot lost: a losing tombstone
          // leaves the record live, and a losing live row leaves it deleted.
          // See the responder's copy.
          let held: DataRecord = snapshot;
          // Set when the merge changed what this node holds.
          let applied = false;

          // Everything that writes this record is inside one guard, and a
          // failure inside it takes the record out of the round rather than
          // the round out of the exchange.
          //
          // This is what `inboundBrokeFor` collects: a row that would not
          // apply. A file that would not download is not in it, because files
          // download after every row has applied, against the bytes
          // watermark. An unguarded throw here escapes `exchange()`, so no
          // watermark advances, no other author's items are processed, the
          // peer re-ships the same row next round and the failure repeats
          // until someone reads a log: one row stops all sync for the app, in
          // both directions, permanently.
          //
          // No cause is enumerated deliberately. The point of this guard is
          // that an unknown one costs a record instead of an app. Holding the
          // watermark is what makes the loss temporary:
          // the peer keeps offering the row, so a fix landing later applies
          // it without anyone re-driving anything.
          try {
            if (isReturned(snapshot.updatedAt)) {
              await oweFileBelow(snapshot.updatedAt, manifestForRecord(snapshot), ownWatermarks);
            }
            for (let attempt = 1; ; attempt += 1) {
              const merged = current
                ? mergeRecord(current, snapshot, clock)
                : { row: snapshot, write: true };
              held = merged.row;
              if (!merged.write) break;
              clock.receive(snapshot.updatedAt);
              // A stand-in from the cloud already won its slot there. A local
              // stand-in holding the same slot lost, and is tombstoned before
              // the winner lands — see `stand-in-slots.ts`.
              if (!held.deletedAt) {
                const loser = await yieldSlotToIncoming(localDatabaseAdapter, held, clock);
                if (loser) appliedIds.push(loser.id);
                // This node's rows have to land in the order of their change
                // times, and the look at the slot let other writes go first.
                if (compareHLC(held.updatedAt, snapshot.updatedAt) !== 0) {
                  held = { ...held, updatedAt: clock.now() };
                }
              }
              // A local change can land between the read above and this write.
              // The write then does nothing, and the merge runs again on the
              // row that landed.
              if (
                await localDatabaseAdapter.putSnapshot(held, {
                  replaces: current?.updatedAt ?? null,
                })
              ) {
                applied = true;
                break;
              }
              if (attempt === GUARDED_WRITE_ATTEMPTS) {
                throw new Error(`record ${snapshot.id} kept changing during ${attempt} writes`);
              }
              current = await localDatabaseAdapter.get(snapshot.id);
            }

            // **Outside** the LWW guard, deliberately. An equal or older record
            // row can still carry columns this node lacks — which is the common
            // case, not the corner one, while peers converge onto this wire
            // format — and the record's clock does not move when metadata is
            // written, so a stale-looking row is no evidence about its
            // metadata.
            //
            // A tombstone cascades instead: `applyRecordDelete` tombstones the
            // metadata row, and a synced delete has to do the same or the
            // record's dimensions outlive it on every peer but the one it was
            // deleted on. Tombstoned rather than dropped, which is what lets a
            // restore bring the row back.
            if (held.deletedAt) {
              await deleteRecordMetadata(localDatabaseAdapter, held, held.deletedAt);
            } else if (current?.deletedAt) {
              // A restore arriving. The cascade mirrors the delete's, and it has
              // to run whether or not a metadata passenger came with the row: a
              // row whose columns are all null ships nothing, and a tombstoned
              // metadata row nobody lifted is a restored photograph with no
              // dimensions. Asked only of a record this node held as deleted, so
              // the ordinary round pays nothing for it.
              await restoreRecordMetadata(localDatabaseAdapter, held);
            }
            if (!held.deletedAt && incomingMetadata) {
              const owedBack = await applyRecordMetadata(
                localDatabaseAdapter,
                snapshot,
                incomingMetadata,
                // Only worth asking when we already held the record: one we
                // have never seen cannot have a metadata row to preserve.
                { detectOwedBack: current !== null },
              );
              // The peer is behind on this record and has no way to find out.
              // A metadata write reaches sync only through the record's clock,
              // so two nodes each writing a different column each bump the same
              // record and one of those bumps loses the row's LWW — leaving the
              // loser holding the better row with nothing to say so. Moving our
              // clock re-ships the merged row.
              //
              // Not an unconditional bump: this fires only while the snapshot
              // names a strict subset of what we hold, and the reply to it
              // names the union, against which the same test is false on both
              // sides. See `applyRecordMetadata`.
              if (owedBack) await changeLiveRecord(localDatabaseAdapter, held, clock);
            }
          } catch (err) {
            console.warn(
              `[sync] record ${snapshot.id} from ${nodeId} would not apply: ${(err as Error).message}`,
            );
            markBroken(nodeId, index, item, err as Error);
            continue;
          }

          // Only announce a row newly applied this round. A file arriving
          // later for a row the node already held announces itself when it
          // lands, and a snapshot that lost to this node's own copy changed
          // nothing, as in the label branch below.
          if (applied) appliedIds.push(snapshot.id);
        } else if (item.kind === "label") {
          const incoming = item.label;
          // HLC LWW on the label's own row, which is the whole reason
          // labels are a separate table: a record's whole-row LWW would
          // otherwise let a concurrent metadata update eat a label.
          //
          // `value` is part of the row's identity, so each value of a
          // set-valued key gets its own LWW domain. Looking up without it
          // would compare an incoming `faces=Bob` against whichever row
          // happened to be found — and drop it as stale.
          //
          // Guarded like a record: a label that does not store holds back its
          // own writer's later changes, and nothing else.
          try {
            const current = await localDatabaseAdapter.getLabel(
              incoming.recordId,
              incoming.appId,
              incoming.key,
              incoming.value,
            );
            if (current === null || compareHLC(current.updatedAt, incoming.updatedAt) < 0) {
              clock.receive(incoming.updatedAt);
              // putLabel, not upsertLabels: this writes the snapshot verbatim
              // including its tombstone, so an inbound retraction stays
              // retracted instead of being revived.
              // Surface the labelled record as changed. Nothing on the record
              // row moved — a label write must never touch records.updated_at
              // — but subscribers key on record ids. A write the guard kept out
              // (a newer local label landed since the read) changed nothing.
              if (await localDatabaseAdapter.putLabel(incoming)) {
                appliedIds.push(incoming.recordId);
              }
            }
          } catch (err) {
            console.warn(
              `[sync] label "${incoming.key}" of ${incoming.recordId} from ${nodeId} would not apply: ${(err as Error).message}`,
            );
            markBroken(nodeId, index, item, err as Error);
            continue;
          }
        } else {
          const entry = item.entry;
          if (!appSyncableSource) {
            // No applier configured — skip without advancing own watermark
            // (we have no way to durably accept this row).
            markBroken(nodeId, index, item, new Error("this node stores no rows of apps"));
            continue;
          }
          try {
            clock.receive(entry.timestamp);
            if (isReturned(entry.timestamp)) {
              await oweFileBelow(entry.timestamp, manifestForAppRow(entry), ownWatermarks);
            }
            const merges = mergedTables.has(appTableScope(entry.appId, entry.table));
            await appSyncableSource.applier.apply(entry, undefined, merges ? { clock } : undefined);
          } catch (err) {
            console.warn(
              `[sync] appSyncableRow apply failed (app=${entry.appId} table=${entry.table}): ${(err as Error).message}`,
            );
            markBroken(nodeId, index, item, err as Error);
            continue;
          }
        }
      }
    }

    // Before a position is saved: on a full disk, that fails and ends the round.
    noteUnstored(failed, failedReturns, {
      asked: advertisedWatermarks,
      own: ownWatermarks,
      newest: response.responderWatermarks,
      inbound: inboundByNode,
      hasMore: response.hasMore,
    });

    // Every row is in. Say so now, before the first download, so a reader
    // paints the round's placeholders while its bytes are still moving.
    if (appliedIds.length > 0) {
      changeNotifier.emit({
        eventType: "local-data-synced",
        recordIds: [...appliedIds],
        timestamp: clock.now(),
      });
    }

    // The peer's bytes watermark as of this response. Absent from a peer too
    // old to track files, which keeps the previous value; `null` means no
    // report has ever arrived, and every download is then expected to work.
    const peerByteWatermarks = response.responderByteWatermarks ?? priorPeerByteWatermarks;

    // Files after rows. Downloads only: uploads run in the uploader, beside
    // the round, and learn from the watermark saved here.
    const download =
      options?.downloadFiles === false
        ? await leaveFilesOwed(ownWatermarks)
        : await downloadOwedFiles(peerByteWatermarks, ownWatermarks);
    if (response.responderByteWatermarks) {
      await savePeerByteWatermarks(response.responderByteWatermarks);
    } else if (push && (outboundRecords.length > 0 || outboundAppRows.length > 0)) {
      console.warn(
        "[sync] peer stopped reporting a bytes watermark after rows were shipped; uploads continue from its last report",
      );
    }
    elidedCount += download.elided;

    for (const [nodeId, items] of inboundByNode) {
      let stop = brokenAt.get(nodeId) ?? items.length;
      if (brokenAt.has(nodeId)) {
        inboundBrokeFor.add(nodeId);
        // Never split an HLC. A row before the failed one may share its HLC,
        // and advancing to it would claim the failed row too: the peer ships
        // only above this watermark, so the row would never be offered again
        // (`specs/exchange-round`, finding 4). Stop below the whole HLC; the
        // rows of it that applied re-ship and LWW absorbs them.
        const failed = inboundItemHlc(items[stop]!);
        while (stop > 0 && compareHLC(inboundItemHlc(items[stop - 1]!), failed) === 0) stop -= 1;
      }
      if (stop > 0) ownSafeAdvance.set(nodeId, inboundItemHlc(items[stop - 1]!));
    }

    // ---------------------------------------------------------------------
    // Persist updated watermarks.
    // ---------------------------------------------------------------------
    // Did this round change anything that survives it?
    //
    // Counting applied/shipped/elided is not enough to answer that. A repair
    // round re-receives rows the peer already has, applies none of them —
    // they are LWW no-ops — and still makes real progress by advancing its
    // floor. Judging it by item counts would call it stalled and abandon the
    // repair one roundful in. What matters is whether any persisted position
    // moved, because if none did, the next request is byte-identical to this
    // one and running it again cannot help.
    //
    // Rows the peer halted are not counted, and that is what keeps the loop
    // from spinning. A shipment the responder discarded left our side looking
    // busy — the rows went out, `shipped` is non-zero — while changing nothing
    // anywhere; counting it as progress would make a peer whose apply fails
    // persistently run every round of the budget re-sending the same row.
    // Excluded here, the stall detector sees the round for what it is and
    // `sync()` returns `complete: false, stalled: true`.
    //
    // A shipment that starts with the same row as the one before it is no
    // progress either. The peer kept none of it, or holds newer versions by
    // another author, or cannot read what it holds, and the next round would
    // send the same rows again.
    let shippedNew = false;
    let startsWait = false;
    for (const nodeId of Object.keys(shippedHighWater)) {
      const span = owed[nodeId]!;
      const last = insideSync ? shippedInVain.get(nodeId) : undefined;
      const again = last && compareHLC(last.first, span.first) === 0;
      const times = again ? last.times + 1 : 1;
      if (insideSync) {
        const unchanged = again && compareHLC(last.newest, span.newest) === 0;
        shippedInVain.set(nodeId, {
          ...span,
          answered: !haltedByPeer.has(nodeId) && response.coverageComplete !== false,
          at: performance.now(),
          times,
          syncsInVain: unchanged ? last.syncsInVain : 0,
        });
      }
      if (times <= SHIPMENTS_OF_ONE_ROW) startsWait = true;
      if (times >= SHIPMENTS_OF_ONE_ROW) suppressedThisRound.add(nodeId);
      else if (!haltedByPeer.has(nodeId)) shippedNew = true;
    }
    // An author without a place in this shipment gets one once the rows that
    // took it wait, so the sync goes on until then. Rows that already waited
    // once do not count, or a slow sync would send them again without end.
    const roomForOthers =
      startsWait &&
      Object.keys(owed).some(
        (nodeId) => shippedHighWater[nodeId] === undefined && !suppressedThisRound.has(nodeId),
      );
    // File work counts when bytes moved or a bytes watermark did. A file
    // offered again and found already there moves nothing, and counting it
    // would keep a round loop running over files nobody can advance.
    const peerBytesMoved =
      response.responderByteWatermarks !== undefined &&
      (priorPeerByteWatermarks === null ||
        !sameWatermarks(priorPeerByteWatermarks, response.responderByteWatermarks));
    let progressed =
      appliedIds.length > 0 ||
      shippedNew ||
      roomForOthers ||
      elidedCount > 0 ||
      download.transferred > 0 ||
      download.moved ||
      peerBytesMoved;

    if (syncState) {
      const nextOwnWatermarks: Watermarks = { ...ownWatermarks };
      for (const hlc of ownSafeAdvance.values()) {
        advanceWatermark(nextOwnWatermarks, hlc);
      }
      if (!sameWatermarks(ownWatermarks, nextOwnWatermarks)) downMoved = true;
      await syncState.setWatermarks(nextOwnWatermarks);

      // Authoritative replace when the report is whole; merge upward when it
      // is not.
      //
      // Replacing is what lets the map move *down* after peer-side loss, and
      // that is the behaviour a re-ship depends on. It holds for
      // `coverageComplete: true`, which is every ordinary round.
      //
      // `coverageComplete: false` says the responder could not read some scope
      // of its own coverage, so the map is a lower bound rather than the
      // truth. Replacing with a lower bound would re-ship the requester's
      // whole library every tick: an omitted author becomes a floor of
      // `undefined` and the next scan starts from the beginning of that
      // author's history. Taking `max(prior, reported)` instead can only fail
      // in the harmless direction — an omitted table understates the union, it
      // cannot invent coverage the peer does not have, and if the peer really
      // has lost rows the *next* complete report lowers the map properly.
      const nextPeerWatermarks =
        response.coverageComplete === false
          ? mergeWatermarksUpward(priorPeerWatermarks, response.responderWatermarks)
          : response.responderWatermarks;
      const peerMoved = !sameWatermarks(priorPeerWatermarks, nextPeerWatermarks);
      await syncState.setPeerWatermarks(nextPeerWatermarks);

      // Retire repair floors, per author, once a **pushing** round has
      // drained the outbound side *and the peer kept that author's rows*.
      //
      // Not on the peer's coverage watermark: the floor sits *below* that
      // watermark by construction — that is the whole point, since the hole
      // is under it — so a watermark comparison reads as "already covered"
      // from the very first round and retires the floor before it has
      // re-shipped anything. Nor on a pull-only round, which ships nothing
      // and so proves nothing.
      //
      // Nor on an author the *peer* dropped. A repair round whose rows shipped
      // fine and were then discarded on arrival is the same event as a failed
      // upload — the hole is still a hole — and only `haltedAuthors` says so,
      // because every local signal reports a clean round.
      //
      // The floor waits for no file. A file above the peer's bytes watermark
      // stays owed without it. For a file below that watermark, the round has
      // the uploader read again from the floor before it starts, and the
      // uploader keeps its own durable mark of what to offer again
      // (`readAgain` and rule 1 in `uploader.ts`).
      // A wait would never end for an author whose rows carry no files: the
      // peer reports no bytes watermark for one, so the same rows would ship
      // again in every sync.
      //
      // A floor also retires once the shipment passed its `end`, where the last
      // damaged span stops. An author ships as one unbroken run from the floor,
      // so a run that reached the end left no row of the span behind.
      //
      // A floor that survives the round **advances to what this round
      // actually shipped**, because a fixed mark cannot repair a hole bigger
      // than one round.
      //
      // The floor is the bound the scan takes (`min(peerWatermarks, floor)`),
      // so leaving it where it is makes every round select the same rows from
      // the same starting point, cut them at the same budget, and ship the
      // same prefix forever. `outboundHasMore` never goes false, the retirement
      // below never fires, and the repair never gets past its first roundful.
      // The inbound floor below is a cursor for the same reason.
      //
      // `shippedHighWater` is the right mark rather than what the scan
      // selected: it is computed from what left the building, so a shipment
      // cut short is never credited with the part that never shipped. An
      // author with nothing in it shipped nothing this round and its floor
      // must not move.
      if (push) {
        const floors = await loadRepairFloors();
        const next: RepairFloors = {};
        for (const [nodeId, floor] of Object.entries(floors)) {
          // Halted: the hole may still be below what shipped. Neither
          // advance nor retire. Nor for a repair that this round left out.
          if (haltedByPeer.has(nodeId) || !repairs[nodeId]) {
            next[nodeId] = floor;
            continue;
          }
          // Drained: the peer kept every row of the range.
          if (!outboundHasMore) continue;
          const shipped = shippedHighWater[nodeId];
          if (passedEnd(floor, shipped)) continue;
          next[nodeId] = climbTo(floor, shipped);
        }
        if (!sameWatermarks(floors, next)) {
          upMoved = true;
          await syncState.setRepairFloors(next);
        }
        // The peer stopped at a row of the repair itself, and not behind it.
        for (const author of haltedByPeer) {
          const shipped = shippedHighWater[author];
          if (!repairs[author] || !shipped || isAbove(shipped, lastTaken[author])) continue;
          const err = new SyncRefusedError("the peer stopped at a row of the repair");
          setAside.set(author, err.message);
          // The next round goes without the repair and offers what this one left out.
          progressed = true;
          if (isSeparateStop(repairStops.up, author)) await countRefusal(author, err);
        }
      }

      // The inbound mirror, and it has to be a **cursor**, not a fixed mark.
      //
      // The floor is what we advertise, and what we advertise is what the
      // responder scans above. Our own watermark cannot move it along: it is
      // already above the hole (that is what made the hole invisible), so
      // re-receiving rows underneath it advances nothing. Leave the floor
      // where it is and every round asks for the same range, gets the same
      // answer, and the repair never gets past its first roundful.
      //
      // So the floor climbs to wherever this round's contiguous run reached.
      // `ownSafeAdvance` already stops at the first row that did not apply,
      // which is exactly where the next request should resume.
      const inbound = await loadInboundFloors();
      if (Object.keys(inbound).length > 0) {
        const next: RepairFloors = {};
        for (const [nodeId, floor] of Object.entries(inbound)) {
          const landed = ownSafeAdvance.get(nodeId);
          const brokenIndex = brokenAt.get(nodeId);
          const broken =
            brokenIndex === undefined
              ? undefined
              : inboundItemHlc(inboundByNode.get(nodeId)![brokenIndex]!);
          // Retire once the run passed the end of the damaged spans, or the peer
          // has nothing further. A run that broke above this node's own position
          // holds every row of the repair as well.
          if (
            passedEnd(floor, landed) ||
            (broken ? isAbove(broken, ownWatermarks[nodeId]) : !response.hasMore)
          ) {
            continue;
          }
          const climbed = climbTo(floor, landed);
          // The run stopped at a row of the repair itself.
          const stops = broken && isSeparateStop(repairStops.down, nodeId) ? 1 : 0;
          const refusals = (climbed.refusals ?? 0) + stops;
          if (refusals >= MAX_REPAIR_REFUSALS) continue;
          next[nodeId] = stops ? { ...climbed, refusals } : climbed;
        }
        if (!sameWatermarks(inbound, next)) downMoved = true;
        await syncState.setInboundFloors(next);
      }

      if (peerMoved || upMoved || downMoved) progressed = true;
      const { up, down } = await positions();
      if (offersRows) {
        noteTry(rejectedRows.up, {
          moved: upMoved,
          position: up,
          newest: bound,
          leftOut,
          // A repair that was set aside and rows that a sync repeats in vain had
          // their try, and wait in no queue.
          offered: new Set([...outboundByNode.keys(), ...setAside.keys(), ...suppressedThisRound]),
        });
      }
      noteTry(rejectedRows.down, {
        moved: downMoved,
        position: down,
        newest: nextPeerWatermarks,
        offered: new Set(inboundByNode.keys()),
      });
    }

    // Every watermark this round moves is saved. The uploader reconciles
    // against them in the background and never holds the round up.
    uploads.afterExchange(exchangeStartedAt);

    return {
      applied: appliedIds.length,
      landed: download.transferred,
      landedBytes: download.transferredBytes,
      bytesHasMore: download.hasMore,
      // All three streams, including labels. Counting two of the three makes
      // `shipped` unusable as a progress signal on a label-heavy round — the
      // caller sees a frozen counter while the round is doing real work — and
      // unusable as a stall detector, which is what `sync()` needs it for.
      shipped: outboundRecords.length + outboundLabels.length + outboundAppRows.length,
      hasMore: response.hasMore,
      // A repair that this round left out goes with a later one.
      outboundHasMore:
        outboundHasMore || leftOut.size > 0 || (push && armed.length > Object.keys(repairs).length),
      elided: elidedCount,
      progressed,
      // Something this round *selected* could not be moved — a row that
      // would not apply, a file that would not download although the peer
      // held it — so work is stuck in one direction or the other. A file
      // still on its way up from another node is not a failure and does not
      // count. Uploads do not count either: they run in the uploader, beside
      // the round.
      //
      // Kept separate from the `hasMore` fields, which describe only the scans
      // and are therefore false in exactly this case: the scans fit the
      // budget, and what they selected did not all move. Without this the
      // loop below reads a permanently failing download as "both directions
      // drained" and reports the sync complete with the file still missing
      // here.
      //
      // The third term is the peer's half of the same observation. A round
      // whose rows the responder threw away drains both scans and fails no
      // local transfer, so on the first two terms alone it would report a
      // finished sync while nothing has ever landed: a silent success,
      // reached from the other end of the wire.
      //
      // A suppressed author counts too. Nothing failed and nothing was
      // selected-then-dropped, but rows this node holds are not reaching the
      // peer and will not without intervention — reporting `complete: true`
      // over that is the same silent success the other three terms exist to
      // prevent.
      blocked:
        pushWithheld ||
        download.failed ||
        inboundBrokeFor.size > 0 ||
        haltedByPeer.size > 0 ||
        suppressedThisRound.size > 0,
      ...(suppressedThisRound.size > 0 ? { refusedAuthors: [...suppressedThisRound] } : {}),
      ...(response.coverageComplete === false
        ? {
            peerCoverageDegraded:
              response.coverageDetail ??
              "the peer could not report its own coverage for one or more scopes",
          }
        : {}),
    };
  }

  const exchange = (options?: RoundOptions): Promise<ExchangeResult> =>
    exchangeRound(options, true);

  /**
   * A check is the deliberate "try again": it is what a person runs when they
   * think sync is wrong, and it is about to compare row counts and arm repairs
   * off the answer. Holding a refusal across it would mean the repair it arms
   * cannot ship. Clearing here rather than on a timer keeps the re-arm attached
   * to an intent rather than to a schedule.
   */
  function retryRefusedAuthors(): void {
    shippedInVain.clear();
  }

  /**
   * One try of the check. See {@link SyncEngine.verify}.
   *
   * The two sides count at two moments, so a row that changes in between looks
   * lost on one of them. Both sides therefore say after the counts whether they
   * owe the other a row. A change gets a time above every earlier one of its
   * author, so a change that one count holds and the other lacks is a row that
   * one side still owes: no sync runs during the check that could take it across.
   *
   * Rows that stand still are not on their way, and the check judges beside them.
   *
   * `choose` names the spans that this check repairs. `onJudged` gets what
   * the check found, once the repairs are stored and never without a judgment. A
   * `signal` that aborted ends the check before its second request.
   */
  async function judge(
    onJudged: (found: Judged) => void = () => {},
    choose: ChooseRepairs = everyRepair,
    signal?: SyncOptions["signal"],
  ): Promise<VerifyResult> {
    const { up, down } = await positions();
    const from = {
      up: mergeWatermarks(up, stillUpTo(rejectedRows.up)),
      down: mergeWatermarks(down, stillUpTo(rejectedRows.down)),
    };
    // Ask the peer for its counts while sending nothing. This is an integrity
    // check, not a sync round: mixing it into a pushing round would make the
    // comparison a moving target, since the peer's counts would include rows
    // this very request had just delivered.
    //
    // The prefix length goes on the wire rather than being assumed. Both
    // sides bucketing by a different width would make every bucket disagree —
    // a full-library "repair" reported as catastrophic divergence — and there
    // would be nothing in the response to notice it by.
    //
    // `limit: 0` is what makes "sending nothing" also mean "receiving
    // nothing", and the mechanism is worth naming because it is not
    // `cutRound`: that always takes a first item regardless of budget, so an
    // empty round cannot come from the budget alone. It comes from
    // `collectSince`'s `limit <= 0` branch, which pins every author's ceiling
    // to `null` — nothing safe to ship for anyone — and `cutRound` then has
    // no item to take. Removing that branch would silently turn this into a
    // one-item sync round.
    const request = {
      // The **floored** map, not the raw one. An outstanding inbound repair
      // *is* an inbound backlog. Advertising as if it were not makes
      // `hasMore` describe a node with no repair running: the check would
      // settle and report the rest of the repair as a loss, and every check
      // during a long repair would arm the floor again.
      watermarks: from.down,
      limit: 0,
    };
    const response = await transport.exchange({
      ...request,
      requestDigest: true,
      digestPrefixLength: DEFAULT_BUCKET_PREFIX_LENGTH,
    });

    const peerDigest = response.digest;
    if (!peerDigest) {
      // A peer that cannot answer is not a peer that agrees. Reporting
      // `missingAtPeer: 0` here would read as "verified clean".
      return NOT_VERIFIED;
    }
    if (
      response.digestPrefixLength !== undefined &&
      response.digestPrefixLength !== DEFAULT_BUCKET_PREFIX_LENGTH
    ) {
      // Buckets that mean different things cannot be compared. Better to
      // report "not verified" than to compare them and act on the result.
      console.warn(
        `[sync] digest prefix mismatch (asked ${DEFAULT_BUCKET_PREFIX_LENGTH}, peer used ${response.digestPrefixLength}); skipping verification`,
      );
      return NOT_VERIFIED;
    }

    // The width we asked for, passed rather than defaulted: the two values
    // are the same constant, and passing it is what keeps them from drifting
    // apart if either side ever stops using the default.
    const local = await localBucketDigest(DEFAULT_BUCKET_PREFIX_LENGTH);
    if (!local.complete) {
      // A table we could not count locally would read as rows the peer has
      // and we do not — the loudest possible false alarm, and one that would
      // arm an inbound repair over the whole library. "Not checked" is the
      // honest answer.
      console.warn("[sync] local digest incomplete; skipping verification");
      return NOT_VERIFIED;
    }
    // Tables that only the peer has. When the installed app is too old for a
    // change, their rows are missing here, and no fault of the comparison. A
    // table without such a change can be one that a newer version dropped.
    const onlyAtPeer = new Set(
      digestIsScoped(peerDigest) && unstoredNow().some(({ cause }) => cause === "app-too-old")
        ? response.digestScopes?.filter((scope) => !local.scopes.includes(scope))
        : [],
    );
    if (
      response.digestScopes !== undefined &&
      !sameScopes([...local.scopes, ...onlyAtPeer], response.digestScopes)
    ) {
      // Same reasoning as the prefix-length check above, one level up: both
      // sides sum their *own* tables into shared buckets, so a table set that
      // differs — an app upgraded on one end, a table added — makes every
      // bucket disagree in both directions over a schema difference. Refusing
      // is the only answer that does not manufacture a whole-library repair.
      console.warn(
        `[sync] digest scope mismatch (ours ${local.scopes.join(",")}, peer ${response.digestScopes.join(",")}); skipping verification`,
      );
      return NOT_VERIFIED;
    }
    // Compare at the finest granularity **both** sides can express.
    //
    // A scoped digest keys counts by `(author, bucket, scope)`, which is what
    // stops one table's loss being masked by another table's write inside the
    // same 3.1-day bucket. A peer running an older build sends unscoped
    // buckets; comparing those against scoped ones would make every bucket
    // disagree over a missing *field* and manufacture the whole-library repair
    // the prefix-length and scope-set guards exist to prevent. So when the
    // peer cannot name its scopes, both fold — the compensating swap stays
    // undetectable against such a peer, which is a limit of talking to it.
    const scoped = digestIsScoped(peerDigest);
    const localDigest = scoped ? local.buckets : foldDigestScopes(local.buckets);
    const comparablePeerDigest = scoped ? peerDigest : foldDigestScopes(peerDigest);

    // Two comparisons, because they are two different questions and only one
    // of them is a repair trigger.
    //
    // `missing` — buckets where the peer holds fewer rows than we do — is what
    // arms an outbound repair. It is deliberately one-directional: a bucket
    // where the *peer* has more is ordinary data we have not pulled yet, and
    // treating that as corruption would make every mid-sync check look like a
    // disaster.
    //
    // `missingLocally` is the mirror, and it is the one a person means by "is
    // my library backed up?" — it says whether *we* are whole. Reusing the
    // repair trigger for that reads "clean" to a node that is itself missing
    // rows, which is precisely the case worth knowing about.
    const missing = bucketsPeerIsMissing(localDigest, comparablePeerDigest);
    const missingHere = bucketsPeerIsMissing(comparablePeerDigest, localDigest);

    // Neither comparison can tell a hole from a queue or from a change on its
    // way. Mid-first-sync every bucket of the backlog disagrees, and one edit
    // moves a row out of one bucket and into another. So a difference is a loss
    // only if no side owes the other a row once both have counted.
    const outbound = await hasOutboundBacklog(from.up);
    if (!outbound.readable) {
      // A table we could not read is not a table with nothing owed in it, and
      // "drained" is what the comparison would take from it. Same family as the
      // digest guard above.
      console.warn("[sync] outbound backlog unreadable; skipping verification");
      return NOT_VERIFIED;
    }
    if (signal?.aborted) return NOT_VERIFIED;
    // The peer's `hasMore` in the zero-limit exchange means "the peer has rows
    // for us" and nothing else: `collectSince`'s `limit <= 0` branch pins every
    // author's ceiling to `null`, and a ceiling exists per author
    // `planNodeScans` found something owed for. The peer reads it before its
    // counts, so the answer that brought the counts cannot stand for this look.
    const inboundOwed = (await transport.exchange(request)).hasMore;
    const settled = !outbound.owed && !inboundOwed;

    if (syncState && settled) {
      // No repair can bring rows into a table that the app does not have.
      const fetchable = missingHere.filter(({ scope }) => !scope || !onlyAtPeer.has(scope));
      // A change that the check does not miss, and that no sync asks for again,
      // has been replaced. Missing rows of a table that the app lacks say nothing
      // about a change of another table.
      for (const [key, { at, change }] of unstored) {
        const missed = (lacksTable(change) ? missingHere : fetchable).some(
          ({ nodeId, bucket }) => nodeId === at.nodeId && key.startsWith(bucket),
        );
        if (!missed && !isAbove(at, down[at.nodeId])) unstored.delete(key);
      }
      const repairable = missing.filter(
        ({ nodeId }) => options.repairAuthor === undefined || nodeId === options.repairAuthor,
      );
      const { repaired, spent } = choose(
        { up: repairable, down: fetchable },
        { up: localDigest, down: comparablePeerDigest },
      );
      // The syncs between two tries of the check can have stopped an author again.
      // A stopped author ships nothing: neither its repair, nor its new rows after
      // a repair here brought the edit that this node had missed.
      if (repaired.up.length > 0 || repaired.down.length > 0) retryRefusedAuthors();
      if (repaired.up.length > 0) {
        // Arm the repair rather than performing it. The floors lower the bound
        // the ordinary outbound scan already takes, so the next `sync()` does
        // the re-shipping through the path that is already tested — LWW makes
        // everything the peer still holds a no-op.
        const fresh = repairFloorsFor(repaired.up);
        if (choose !== everyRepair) {
          for (const [author, floor] of Object.entries(fresh)) {
            fresh[author] = { ...floor, ownFiles: true };
          }
        }
        await syncState.setRepairFloors(armRepairFloors(await loadRepairFloors(), fresh));
      }
      if (repaired.down.length > 0) {
        // The symmetric repair, and it works the same way from the other end:
        // what we *advertise* as our own coverage is what the responder scans
        // above, so lowering it makes the peer re-ship into the hole. Nothing
        // else can — our watermark is unchanged by a loss underneath it, so
        // the peer believes we have the row.
        await syncState.setInboundFloors(
          armRepairFloors(await loadInboundFloors(), repairFloorsFor(repaired.down)),
        );
      }
      onJudged({
        localRows: totalRows(localDigest),
        peerRows: totalRows(comparablePeerDigest),
        missing: { up: missing, down: missingHere },
        repaired,
        spent,
      });
    }

    // Rows do not wait for their files, so matching rows say nothing
    // about bytes. The peer's bytes watermark from this same exchange says
    // which of our files it holds; a peer that has never reported one holds
    // none we know of.
    let filesOwed: { readonly count: number; readonly capped: boolean } | null;
    try {
      filesOwed = await countOwedFiles(
        response.responderByteWatermarks ?? (await loadPeerByteWatermarks()) ?? {},
      );
    } catch (err) {
      console.warn(`[sync] could not count owed files: ${(err as Error).message}`);
      filesOwed = null;
    }
    if (filesOwed === null) {
      // Same family as the digest guards above: an uncounted backlog is not
      // an empty one, and "backed up" is what zero would read as.
      console.warn("[sync] owed files uncountable; skipping verification");
      return NOT_VERIFIED;
    }

    return {
      supported: true,
      settled,
      localRows: totalRows(localDigest),
      peerRows: totalRows(comparablePeerDigest),
      missingAtPeer: settled ? totalRows(missing) : 0,
      missingLocally: settled ? totalRows(missingHere) : 0,
      pendingUpload: outbound.owed ? totalRows(missing) : 0,
      pendingDownload: inboundOwed ? totalRows(missingHere) : 0,
      filesOwed: filesOwed.count,
      filesOwedCapped: filesOwed.capped,
    };
  }

  const wallNow = options.selfCheck?.now ?? (() => Date.now());
  const random = options.selfCheck?.random ?? Math.random;
  const checkStore =
    options.selfCheck && syncState?.getCheckRecord && syncState.replaceCheckRecord
      ? {
          read: () => syncState.getCheckRecord!(),
          replace: (before: string | null, after: CheckRecord) =>
            syncState.replaceCheckRecord!(before, JSON.stringify(after)),
        }
      : null;

  /** `rejectedRows` for the record. A stop that `stored` holds already keeps its times. */
  function stopsFor(stored: CheckRecord["stops"], now: number): CheckRecord["stops"] {
    const inDirection = (
      stops: ReadonlyMap<string, RejectedRows>,
      before: Readonly<Record<string, StoredStop>>,
    ) =>
      Object.fromEntries(
        [...stops].map(([author, { position, tries, newest }]): [string, StoredStop] => {
          const known = before[author];
          const stop = {
            tries: tries.map((at) => Math.round(now - (monotonicNow() - at))),
            newest: serializeHLC(newest),
            ...(position ? { position: serializeHLC(position) } : {}),
          };
          const same =
            known?.tries.length === stop.tries.length &&
            known.newest === stop.newest &&
            known.position === stop.position;
          return [author, same ? known : stop];
        }),
      );
    return {
      up: inDirection(rejectedRows.up, stored.up),
      down: inDirection(rejectedRows.down, stored.down),
    };
  }

  /** Whether `rejectedRows` holds what an earlier process stored. */
  let stopsRestored = false;

  function restoreStops(stored: CheckRecord["stops"], now: number): void {
    for (const direction of ["up", "down"] as const) {
      for (const [author, stop] of Object.entries(stored[direction])) {
        if (rejectedRows[direction].has(author)) continue;
        rejectedRows[direction].set(author, {
          position: stop.position === undefined ? undefined : deserializeHLC(stop.position),
          tries: stop.tries.map((at) => monotonicNow() - (now - at)),
          newest: deserializeHLC(stop.newest),
          check: null,
        });
      }
    }
  }

  /** Applies `change` to the record that the store holds now. */
  async function updateRecord(
    change: (record: CheckRecord, now: number) => CheckRecord,
  ): Promise<void> {
    if (!checkStore) return;
    for (let tries = 0; tries < GUARDED_WRITE_ATTEMPTS; tries += 1) {
      const before = await checkStore.read();
      const now = wallNow();
      const after = change(currentRecord(before, now, random), now);
      if (await checkStore.replace(before, { ...after, savedAt: now })) return;
    }
  }

  /** The record of a check that judged. Its failure loses the note, and never the answer. */
  async function noteJudged(judged: Judged): Promise<void> {
    try {
      await updateRecord((record, now) => afterJudged(record, now, judged, random));
    } catch (err) {
      console.warn(`[sync] could not store the result of a check: ${(err as Error).message}`);
    }
  }

  /**
   * Runs the check after a sync, when it is due and the sync `ended` by itself.
   *
   * The record that {@link startCheck} returns is stored before the first request.
   * Of two processes that share the database, only one stores it, and only that
   * one checks. A database that takes no write starts no check, so no repair can
   * start again and again without a trace.
   *
   * The repairs are stored before the note of them. A stop in between costs one
   * more repair. The other order would leave the loss alone for 30 days.
   */
  async function runDueCheck(ended: boolean, signal: SyncOptions["signal"]): Promise<void> {
    if (!checkStore) return;
    const stored = await checkStore.read();
    const now = wallNow();
    const current = currentRecord(stored, now, random);
    const record = { ...current, stops: stopsFor(current.stops, now) };
    const due = ended && !signal?.aborted && isDue(record, now);
    const next = due ? startCheck(record, now) : record;
    if (JSON.stringify(next) !== stored) {
      if (!(await checkStore.replace(stored, { ...next, savedAt: now }))) return;
    }
    if (!due) return;
    let judged: Judged | undefined;
    const result = await judge(
      (found) => {
        judged = found;
      },
      repairsInBudget(record, now, maxItems),
      signal,
    );
    if (judged) await noteJudged(judged);
    else if (result.supported) await updateRecord(afterMoving);
  }

  /**
   * A sync, and the check that is due after it. The check counts the tries of the
   * sync as its own, so it can judge beside rows that stand still.
   *
   * A check never changes what the sync returns or throws.
   */
  async function syncAndCheck(options?: SyncOptions): Promise<SyncResult> {
    const quietly = async (step: () => Promise<void>): Promise<void> => {
      try {
        await step();
      } catch (err) {
        console.warn(`[sync] a check that nobody asked for failed: ${(err as Error).message}`);
      }
    };
    if (!stopsRestored) {
      await quietly(async () => {
        const now = wallNow();
        const { stops } = currentRecord(await checkStore!.read(), now, random);
        restoreStops(stops, now);
        stopsRestored = true;
      });
    }
    check = Symbol("due check");
    try {
      let refusal: SyncRefusedError | undefined;
      let result: SyncResult | undefined;
      try {
        result = await engine.sync(options);
      } catch (err) {
        if (!(err instanceof SyncRefusedError)) throw err;
        refusal = err;
      }
      const ended = refusal !== undefined || syncEnded;
      await quietly(() => runDueCheck(ended, options?.signal));
      if (refusal) throw refusal;
      return result!;
    } finally {
      check = null;
    }
  }

  const engine: SyncEngine = {
    exchange(options) {
      setAside.clear();
      return exchange(options);
    },

    /**
     * See {@link SyncEngine.fetchBlob}. Thin on purpose: the whole value is in
     * naming the two storages correctly and sharing `fileSyncEngine`, so a
     * fetch for a key a round is currently moving joins that transfer rather
     * than being told it failed.
     *
     * The arrival is recorded exactly as a round's pull records one.
     */
    async fetchBlob(manifest: FileSyncManifest, candidate?: BlobCandidate): Promise<boolean> {
      // Never `decide`: this path answers a direct request and is not subject
      // to the policy.
      const forAccounting = candidate ?? candidateForManifest(manifest);

      const ok = await transferBlobSafe(
        manifest,
        remoteObjectStorage,
        localObjectStorage,
        fileSyncEngine,
        "download",
        manifest.objectStorageKey,
      );
      if (!ok) return false;

      if (residency?.onLanded) {
        // The bytes are on disk and the caller's question — "can I show this
        // photo?" — is answered yes. A record write that failed leaves the
        // index behind the disk until the next catalogue scan adopts the
        // bytes, which is a smaller cost than telling someone their photo did
        // not arrive.
        try {
          await residency.onLanded(forAccounting, {
            decision: "fetch",
            reason: "explicit-request",
          });
        } catch (err) {
          console.warn(
            `[sync] residency accounting failed for on-demand fetch of ${manifest.objectStorageKey}: ${(err as Error).message}`,
          );
        }
      }
      return true;
    },

    /**
     * See {@link SyncEngine.pushBlob}. The mirror of `fetchBlob`, with the two
     * storages named the other way round and no arrival to record.
     */
    async pushBlob(manifest: FileSyncManifest): Promise<boolean> {
      return transferBlobSafe(
        manifest,
        localObjectStorage,
        remoteObjectStorage,
        fileSyncEngine,
        "upload",
        manifest.objectStorageKey,
      );
    },

    /**
     * See {@link SyncEngine.acquireBlob}.
     *
     * The same sequence `pullBlob` runs — decide, transfer, record — reached
     * from a background pass rather than from a round, so nothing here touches
     * a watermark: a failure is the caller's to retry from its queue. This
     * path is subject to the policy in a way `fetchBlob` deliberately is not,
     * so a stale queue row above the ceiling is declined rather than fetched.
     */
    async acquireBlob(
      manifest: FileSyncManifest,
      candidate: BlobCandidate,
    ): Promise<AcquireResult> {
      let verdict: ResidencyVerdict | null = null;
      if (residency) {
        try {
          verdict = await residency.decide(candidate);
        } catch (err) {
          console.warn(
            `[sync] residency decide failed while acquiring ${manifest.objectStorageKey}: ${(err as Error).message}`,
          );
          return { outcome: "failed", reason: null };
        }
        if (verdict.decision === "elide") {
          // Not an error and not a retry: the pass asked whether this node
          // still wants these bytes and was told no.
          return { outcome: "declined", reason: verdict.reason };
        }
      }

      const ok = await transferBlobSafe(
        manifest,
        remoteObjectStorage,
        localObjectStorage,
        fileSyncEngine,
        "download",
        candidate.recordId,
      );
      if (!ok) return { outcome: "failed", reason: null };

      if (residency?.onLanded && verdict) {
        try {
          await residency.onLanded(candidate, verdict);
        } catch (err) {
          console.warn(
            `[sync] residency accounting failed while acquiring ${manifest.objectStorageKey}: ${(err as Error).message}`,
          );
          // Same reasoning as the round's pull: bytes on disk the index does
          // not know about are worse than a retry.
          return { outcome: "failed", reason: null };
        }
      }
      return { outcome: "landed", reason: null };
    },

    async sync(options?: SyncOptions): Promise<SyncResult> {
      syncEnded = false;
      const maxRounds = options?.maxRounds ?? DEFAULT_MAX_ROUNDS;
      const downloadFiles = options?.downloadFiles ?? true;
      const totals: SyncResult = {
        rounds: 0,
        applied: 0,
        shipped: 0,
        elided: 0,
        complete: false,
        stalled: false,
      };

      // Checked here as well as at the top of the loop, because the loop is not
      // the first thing that runs: the pull-only round below would otherwise run
      // for an already-aborted signal. On a handset that is a real request over a
      // real radio, issued for a caller that has already gone away.
      if (options?.signal?.aborted) return totals;

      // Each sync asks the peer afresh which files it lacks. The memory only
      // stops one sync from asking for the same missing file every round.
      peerLacks.clear();
      for (const last of shippedInVain.values()) last.times = 0;
      setAside.clear();
      repairOneByOne = false;

      const exchangeInSync = async (round: RoundOptions): Promise<ExchangeResult> => {
        insideSync = true;
        try {
          const result = await exchange(round);
          if (result.peerCoverageDegraded) {
            totals.peerCoverageDegraded = result.peerCoverageDegraded;
          }
          return result;
        } finally {
          insideSync = false;
        }
      };

      // Refresh before pushing, but only when there is something to push.
      //
      // `peerWatermarks` is a cache of what the peer last said about itself,
      // and a round whose response was lost leaves it stale-low — so pushing
      // against it re-ships items the peer already took. A pull-only round
      // fixes that for the cost of one small request, and it is not wasted
      // work: it still carries our watermarks and takes delivery of everything
      // the peer holds for us.
      //
      // Gated on there being a backlog because in steady state a pull-only
      // round followed by a pushing round are *byte-identical requests* — the
      // second would be pure doubling of the quietest, most frequent case. The
      // check is local and cheap (a grouped index read, and one seek only if
      // that read shows something owed), so it costs nothing when it says no.
      let pullFirst = false;
      if ((await hasOutboundBacklog()).owed) {
        const result = await exchangeInSync({ push: false, downloadFiles });
        totals.rounds += 1;
        totals.applied += result.applied;
        totals.elided += result.elided;
        options?.onRound?.(result, totals.rounds);
        pullFirst = true;
      }

      for (let round = pullFirst ? 1 : 0; round < maxRounds; round += 1) {
        if (options?.signal?.aborted) return totals;
        const result = await exchangeInSync({ downloadFiles, signal: options?.signal });
        totals.rounds += 1;
        totals.applied += result.applied;
        totals.shipped += result.shipped;
        totals.elided += result.elided;
        options?.onRound?.(result, totals.rounds);

        // Drained means drained in every sense: nothing left to scan on either
        // side, no file work another round could do, *and* nothing this round
        // selected was left behind.
        //
        // `blocked` is the last term and it is not redundant. `hasMore` and
        // `outboundHasMore` describe scans; a round whose scans fit the budget
        // and whose download then failed reports both false, and without the
        // last term takes this exit — returning `complete: true, stalled:
        // false` for a file this node does not hold. The same goes for a
        // shipment the peer discarded part-way. That is the value `/sync/now`
        // hands back and the one the phone's "Sync now" button reads, so it is
        // the difference between a silent success and "something could not
        // transfer".
        if (!result.hasMore && !result.outboundHasMore && !result.bytesHasMore && !result.blocked) {
          totals.complete = true;
          break;
        }

        // Stop when a round achieves nothing.
        //
        // The scan signals are *predictions* — "there is more owed" — and none
        // is monotone under failure. A file that will never download is
        // swallowed into a `false` return (deliberately: it must hold only the
        // bytes watermark while its row applies, so it is not an error at this
        // layer and "break on error" never fires), leaving a round that retries
        // it, lands nothing, and reports it still owed — identically, forever.
        //
        // So terminate on an *observation* instead: a round that applied
        // nothing, shipped nothing and declined nothing has left the world
        // exactly as it found it, and the next round is a byte-identical
        // request. Stopping is safe and free — the watermarks make the next
        // call resume in place — and `stalled` says why, so a caller can
        // surface "sync is not making progress" rather than a silent no-op.
        if (!result.progressed) {
          totals.stalled = true;
          break;
        }
      }

      // Named also beside rows that wait or a file that does not move. Without
      // it, a host would schedule no next try of the repair.
      const [repairError] = setAside.values();
      if (repairError !== undefined && (totals.complete || totals.stalled)) {
        totals.repairError = repairError;
      }

      // Judged once for each sync, see {@link SYNCS_UNTIL_STUCK}. A sync that its
      // caller or the round cap stopped has an honest reason for rows that did
      // not get across.
      syncEnded = totals.complete || totals.stalled;
      if (syncEnded) judgeAttempts(await loadPeerWatermarks());
      const stuck = Object.keys(stuckRows());
      if (stuck.length > 0) {
        totals.refusedAuthors = stuck;
        // No further try changes this, so the sync must not read as finished.
        totals.complete = false;
      }
      if (totals.repairError !== undefined) totals.complete = false;

      return totals;
    },

    unstoredChanges: unstoredNow,

    async verify(): Promise<VerifyResult> {
      retryRefusedAuthors();
      return judge();
    },

    async checkNow(options?: SyncOptions): Promise<CheckNowResult> {
      // Not again at each try: the tries sync in between, and the count of
      // repeated shipments has to see those syncs as a row of syncs. A repair
      // that a try starts clears it once more, in `judge`.
      retryRefusedAuthors();
      check = Symbol("check");
      let result: VerifyResult;
      let lastSync: SyncResult | undefined;
      let judged: Judged | undefined;
      const note = (found: Judged) => {
        judged = found;
      };
      try {
        result = await judge(note);
        for (let tries = 1; tries < CHECK_TRIES; tries += 1) {
          if (!result.supported || result.settled) break;
          // Whether the sync ran to its own end, also with rows left behind.
          let ended: boolean;
          try {
            lastSync = await engine.sync(options);
            ended = lastSync.complete || lastSync.stalled;
          } catch (err) {
            // The rows stay owed, and the next look says so. An outage fails
            // that look as well, which tells the caller.
            console.warn(`[sync] a sync of the check failed: ${(err as Error).message}`);
            lastSync = undefined;
            ended = err instanceof SyncRefusedError;
          }
          result = await judge(note);
          // A sync that was cut short leaves a queue, and another one at once would
          // not finish it. Rows that stand still end no sync as complete.
          const onlyStillRowsLeft =
            ended && (standing(rejectedRows.up) || standing(rejectedRows.down));
          // Each sync beside a refused repair would count one more refusal of it.
          if (setAside.size > 0 || !(lastSync?.complete || onlyStillRowsLeft)) break;
        }
      } finally {
        check = null;
      }
      if (judged) await noteJudged(judged);
      if (!result.settled && lastSync?.complete) {
        // The two sides exchanged everything and wrote again meanwhile. The
        // numbers belong to rows that moved during the counts, not to a queue.
        result = { ...result, pendingUpload: 0, pendingDownload: 0 };
      }
      return { ...result, ...(lastSync ? { lastSync } : {}) };
    },

    changeNotifier,

    uploader: uploads.uploader,
  };
  return checkStore ? { ...engine, sync: syncAndCheck } : engine;
}

/**
 * The higher of two positions per author, keeping authors present in either.
 *
 * Used only for a peer coverage report that admits it is incomplete. The
 * ordinary path replaces the map outright, deliberately — see the call site.
 */
function mergeWatermarksUpward(prior: Watermarks, reported: Watermarks): Watermarks {
  const out: Watermarks = { ...prior };
  for (const [nodeId, hlc] of Object.entries(reported)) {
    const current = out[nodeId];
    if (current === undefined || compareHLC(hlc, current) > 0) out[nodeId] = hlc;
  }
  return out;
}

interface Span {
  readonly first: HLCTimestamp;
  readonly newest: HLCTimestamp;
}

/** What one round could not store of a writer: the first change, why, and the last one. */
interface FailedChanges {
  readonly item: InboundItem;
  readonly error: Error;
  last: InboundItem;
}

/** A shipment that started at the peer's position for its author. */
interface Attempt extends Span {
  /** The peer took in the rows and could say what it holds. */
  readonly answered: boolean;
  /** When it ended, on a clock that no change of the computer's time moves. */
  readonly at: number;
  /** Shipments in a row of this sync that started with the same row. */
  times: number;
  /** Syncs in a row that sent the first row in vain, since the author's newest row landed. */
  syncsInVain: number;
}

/**
 * The rows that each author owes. The newest one comes from the author's mark,
 * because a scan stops after a page.
 */
function spanOfEach(positions: readonly HLCTimestamp[], marks: Watermarks): Record<string, Span> {
  const spans: Record<string, Span> = {};
  for (const hlc of positions) {
    const { first = hlc } = spans[hlc.nodeId] ?? {};
    spans[hlc.nodeId] = {
      first: compareHLC(hlc, first) < 0 ? hlc : first,
      newest: marks[hlc.nodeId] ?? hlc,
    };
  }
  return spans;
}

/** Two watermark maps holding the same positions for the same authors. */
function sameWatermarks(a: Watermarks, b: Watermarks): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const left = a[key];
    const right = b[key];
    if (!left || !right) return false;
    if (compareHLC(left, right) !== 0) return false;
  }
  return true;
}

/** Whether a repair's unbroken run of rows up to `reached` covers all of it. */
function passedEnd(floor: RepairFloor, reached: HLCTimestamp | undefined): boolean {
  return floor.end !== undefined && reached !== undefined && compareHLC(reached, floor.end) >= 0;
}

/**
 * The repair, continued from `reached` where that is further than it was. The
 * peer took rows of it, so its refusals count anew.
 */
function climbTo(floor: RepairFloor, reached: HLCTimestamp | undefined): RepairFloor {
  if (reached === undefined || compareHLC(reached, floor) <= 0) return floor;
  const { refusals: _taken, ...rest } = floor;
  return { ...rest, ...reached };
}

/** Two digests built over the same set of data planes, in any order. */
function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const right = [...b].sort();
  return [...a].sort().every((scope, i) => scope === right[i]);
}

type OutboundItem =
  | { kind: "record"; record: AnyRecord }
  | { kind: "label"; label: RecordLabel }
  | { kind: "appRow"; entry: AppSyncableRowEntry };

/**
 * The shortest gap between two "these blobs landed" events in one round.
 *
 * A second, because the reader on the other end re-fetches its listing on each
 * event: often enough that a tile fills in about when its bytes arrive, rarely
 * enough that a round of stand-ins does not turn into a re-fetch per file.
 */
const LANDED_EVENT_INTERVAL_MS = 1_000;

/**
 * What a person needs to recognise a change. `keyColumns` are the primary key
 * of an app's table, where this node knows the table.
 */
function describeChange(
  item: InboundItem,
  keyColumns: readonly string[] | undefined,
): UnstoredChange["change"] {
  if (item.kind === "record") {
    const { id, originalFilename, type } = item.record;
    return { kind: "record", recordId: id, fileName: originalFilename ?? null, type };
  }
  if (item.kind === "label") {
    return { kind: "label", recordId: item.label.recordId, key: item.label.key };
  }
  const { appId, table, row, where } = item.entry;
  const fileName = table === FILE_RECORDS_TABLE ? row?.["original_filename"] : null;
  return {
    kind: "appRow",
    appId,
    table,
    rowId: (keyColumns ?? ["id"]).map((c) => (row ?? where)?.[c] ?? "?").join("/"),
    fileName: typeof fileName === "string" ? fileName : null,
  };
}

const isAbove = (hlc: HLCTimestamp, position: HLCTimestamp | undefined): boolean =>
  !position || compareHLC(hlc, position) > 0;

function outboundItemHlc(item: OutboundItem): HLCTimestamp {
  if (item.kind === "record") return item.record.updatedAt;
  if (item.kind === "label") return item.label.updatedAt;
  return item.entry.timestamp;
}

/**
 * Merge SR records and AR/AW rows into per-nodeId buckets sorted in HLC order.
 * The contiguous-prefix watermark rule walks these buckets and stops on the
 * first failure, regardless of which stream that failure came from.
 */
function groupOutboundByNodeId(
  records: AnyRecord[],
  labels: RecordLabel[],
  appRows: AppSyncableRowEntry[],
): Map<string, OutboundItem[]> {
  const out = new Map<string, OutboundItem[]>();
  for (const r of records) {
    pushToBucket(out, r.updatedAt.nodeId, { kind: "record", record: r });
  }
  for (const l of labels) {
    pushToBucket(out, l.updatedAt.nodeId, { kind: "label", label: l });
  }
  for (const e of appRows) {
    pushToBucket(out, e.timestamp.nodeId, { kind: "appRow", entry: e });
  }
  for (const arr of out.values()) {
    arr.sort((a, b) => compareHLC(outboundItemHlc(a), outboundItemHlc(b)));
  }
  return out;
}

function pushToBucket<T>(map: Map<string, T[]>, key: string, value: T): void {
  const arr = map.get(key) ?? [];
  arr.push(value);
  map.set(key, arr);
}

/**
 * Run `worker` over `items` with at most `limit` in flight.
 *
 * Order of completion is deliberately not preserved — the caller re-derives
 * ordering from the items themselves, because for the contiguous-prefix rule
 * what matters is HLC order, not the order transfers happened to finish in.
 */
async function forEachConcurrent<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index]!);
    }
  });
  await Promise.all(runners);
}

/**
 * The least a manifest can say about itself as a residency candidate.
 *
 * Used only when {@link SyncEngine.fetchBlob} is called without one. Every field
 * a manifest cannot supply is null, which reads as "unknown" throughout the
 * policy — and unknown makes the decider fetch rather than decline, the correct
 * direction for a path whose whole purpose is to fetch.
 *
 * ## Two known weaknesses, so nobody has to rediscover them
 *
 * `recordId` is the object storage key, because a manifest has no record id.
 *
 * `type` is derived from a MIME type, which is a *different vocabulary* from a
 * Starkeep type id even though the two coincide for the common cases —
 * `image/jpeg` reads identically as both. {@link starkeepTypeForMimeType}
 * converts explicitly rather than relying on that coincidence, because the
 * coincidence is one respec away from ending and the failure would be silent:
 * an original decided under the wrong type.
 *
 * **A caller holding the record row should pass the real candidate**, which
 * fixes both. `MobileNode.fetchBlob` does.
 */
function candidateForManifest(manifest: FileSyncManifest): BlobCandidate {
  return {
    recordId: manifest.objectStorageKey,
    objectStorageKey: manifest.objectStorageKey,
    sizeBytes: manifest.sizeBytes,
    type: starkeepTypeForMimeType(manifest.mimeType),
    parentId: null,
    appId: null,
  };
}

/**
 * A Starkeep type id for a MIME type, or null when there is no honest answer.
 *
 * The two vocabularies overlap and are not the same. A Starkeep type is
 * `<category>/<format>` where the category comes from a fixed list; a MIME type
 * is `<top-level>/<subtype>` from a much larger one. They agree for `image/*`
 * and `video/*`, which is why passing a MIME type straight into a
 * Starkeep-type field worked — `typeCategory` splits on the slash and gets the
 * right answer for the wrong reason.
 *
 * Where the top level is not a Starkeep category (`application/pdf`,
 * `text/csv`), this returns null rather than guessing. Null reads as
 * "unknown", and the node keeps the bytes.
 */
function starkeepTypeForMimeType(mimeType: string | undefined): string | null {
  if (!mimeType) return null;
  const [top] = mimeType.split("/");
  return top !== undefined && isCategoryId(top) ? mimeType : null;
}

/**
 * Run a blob transfer through the file-sync engine, swallowing exceptions as a
 * false return so the caller can apply the contiguous-prefix rule uniformly.
 * Returns true when there is no blob to transfer.
 *
 * `transferFile` short-circuits to true if the destination already has the
 * key, so repeated invocations across ticks cost at most one HEAD per item.
 */
async function transferBlobSafe(
  manifest: FileSyncManifest | null,
  source: ObjectStorageAdapter,
  destination: ObjectStorageAdapter,
  fileSyncEngine: FileSyncEngine,
  direction: "upload" | "download",
  itemId: string,
): Promise<boolean> {
  if (!manifest) return true;
  try {
    return await fileSyncEngine.transferFile(manifest, source, destination);
  } catch (err) {
    console.warn(
      `[sync] blob ${direction} failed for ${itemId} (${manifest.objectStorageKey}): ${(err as Error).message}`,
    );
    return false;
  }
}

/** What one download pass did. */
interface FilePassResult {
  /** Files whose bytes actually moved, and their size. */
  readonly transferred: number;
  readonly transferredBytes: number;
  /** Declined files the bytes watermark passed this round. */
  readonly elided: number;
  /** A file that should have moved did not, or a step would not run. */
  readonly failed: boolean;
  /** This node's bytes watermark advanced. */
  readonly moved: boolean;
  /** Work remains that another round can do. */
  readonly hasMore: boolean;
}

const EMPTY_FILE_PASS: FilePassResult = {
  transferred: 0,
  transferredBytes: 0,
  elided: 0,
  failed: false,
  moved: false,
  hasMore: false,
};

/**
 * Most files the opportunistic allotment takes per round.
 *
 * Bounds the round's requests rather than its bytes: the allotment exists for
 * thumbnails, which are small enough that a byte budget alone would let one
 * round issue hundreds of transfers.
 */
const OPPORTUNISTIC_MAX_FILES = 64;

/** How long a file found missing at the peer waits before it is tried again. */
const PEER_LACKS_RETRY_MS = 30_000;

/** Cap on the transfer memory, which is cleared outright when reached. */
const TRANSFER_MEMORY_LIMIT = 10_000;

function groupByKey<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) pushToBucket(out, keyOf(item), item);
  return out;
}

/**
 * {@link transferBlobSafe}, keeping the difference between bytes that moved and
 * bytes already there. `quiet` drops the warning for a failure the caller
 * expects, such as a download of a file the peer has not reported holding.
 */
async function transferOutcomeSafe(
  manifest: FileSyncManifest,
  source: ObjectStorageAdapter,
  destination: ObjectStorageAdapter,
  fileSyncEngine: FileSyncEngine,
  direction: "upload" | "download",
  itemId: string,
  quiet: boolean,
): Promise<TransferOutcome> {
  try {
    return await fileSyncEngine.transferFileOutcome(manifest, source, destination);
  } catch (err) {
    if (!quiet) {
      console.warn(
        `[sync] blob ${direction} failed for ${itemId} (${manifest.objectStorageKey}): ${(err as Error).message}`,
      );
    }
    return "failed";
  }
}

/**
 * The positions of either side, for rows or for files, lowered to each author's
 * repair floor, where they are higher.
 *
 * Unlike `applyRepairFloors`, an author with no entry stays without one: no
 * entry already means "from the beginning", and taking the floor outright
 * would claim what lies below it. The author's first row can stand still there.
 */
function lowerToFloors(positions: Watermarks, floors: RepairFloors): Watermarks {
  const out: Watermarks = { ...positions };
  for (const [author, floor] of Object.entries(applyRepairFloors({}, floors))) {
    const current = out[author];
    if (current !== undefined && compareHLC(floor, current) < 0) out[author] = floor;
  }
  return out;
}
