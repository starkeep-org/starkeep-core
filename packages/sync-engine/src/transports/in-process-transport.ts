import {
  compareHLC,
  type DataRecord,
  type HLCClock,
  type HLCTimestamp,
  type MetadataRow,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { mergeRecord } from "../merge-record.js";
import { admitIncomingStandIn, slotOccupants } from "../stand-in-slots.js";
import {
  GUARDED_WRITE_ATTEMPTS,
  applyRecordMetadata,
  deleteRecordMetadata,
  restoreRecordMetadata,
  loadMetadataForRecords,
  mergeDigestBuckets,
  scopeDigestBuckets,
  DEFAULT_BUCKET_PREFIX_LENGTH,
  type BatchOperation,
  type DatabaseAdapter,
  type DigestBucket,
  type ObjectStorageAdapter,
} from "@starkeep/storage-adapter";
import type {
  ByteCoverageStore,
  SyncTransport,
  SyncExchangeRequest,
  SyncExchangeResponse,
  AppSyncableRowEntry,
  AppSyncableNamespaceStore,
  AppSyncableApplier,
  ScanCapableApplier,
  SyncRecordItem,
  Watermarks,
} from "../types.js";
import { COMMON_DATA_DIGEST_SCOPE, appTableScope } from "../types.js";
import { advanceWatermark, justBelow } from "../watermarks.js";
import {
  advanceBytesWatermark,
  carriesFiles,
  clampToRows,
  FILE_RECORDS_TABLE,
  scanFileRows,
  type FileRow,
  type FileRowScan,
  type FileRowSources,
} from "../file-rows.js";
import {
  computeCeilings,
  cutRound,
  scanBound,
  type RoundItem,
  type StreamTruncation,
} from "../round-cut.js";
import { groupInboundByNodeId, inboundItemHlc, type InboundItem } from "../inbound-order.js";
import {
  fitsWhenSmaller,
  losesUniquePlace,
  refusesRow,
  MAX_CHANGE_ROWS,
  storeChange,
} from "../store-change.js";
import { addWinningVersions, claimedBy, labelsNotStored } from "./winning-versions.js";
import { MAX_ANSWER_BYTES, bytesInReply } from "../answer-size.js";
import { DEFAULT_RESPONDER_MAX_ITEMS } from "../exchange-request.js";

/** One row eligible to ship back, tagged with which stream it came from. */
type OutboundRow =
  | { kind: "record"; record: SyncRecordItem }
  | { kind: "label"; label: RecordLabel }
  | { kind: "appRow"; entry: AppSyncableRowEntry };

/** A table whose waiting rows are measured, and the last time per author to load. */
interface MeasuredTable {
  readonly appId: string;
  readonly table: string;
  readonly through: Watermarks;
}

export interface InProcessTransportOptions {
  readonly databaseAdapter: DatabaseAdapter;
  readonly clock: HLCClock;
  /**
   * When provided, the transport synthesizes app-syncable row entries on
   * exchange (by scanning updated_at per table) and applies incoming rows. A
   * row of a table with the mark `fieldHlcs` merges with the stored one field by
   * field, and the later row wins in every other table.
   */
  readonly appSyncableSource?: {
    readonly namespaces: AppSyncableNamespaceStore;
    readonly applier: AppSyncableApplier;
  };
  /**
   * Object storage backing the records this transport serves. Used only as a
   * reference for the file-transfer pass elsewhere; the exchange protocol
   * itself does no blob inspection.
   */
  /** Answers the one question of an exchange about a file: whether this side holds it. */
  readonly objectStorage: Pick<ObjectStorageAdapter, "has">;
  /**
   * Channel split (responder side). When true (default), this transport
   * applies and scans common records (the `common_data.records` table). The
   * cloud-side Drive channel sets this true with no `appSyncableSource`; per-app
   * channels set it false and serve only that app's app-specific rows. Mirrors
   * `SyncEngineOptions.syncCommonRecords` on the requester side.
   */
  readonly syncCommonRecords?: boolean;
  /**
   * Asked before a synced tombstone replaces a live row this side holds. True
   * refuses the tombstone: the live row is stored as restored now, under this
   * side's clock, so the same response carries it back and the restore wins
   * over the sender's deletion.
   *
   * The cloud uses it for the one row it must never lose: the canonical
   * stand-in of an archived original, which is all the person can see until a
   * restore. A sync apply cannot answer "no" any other way — a thrown apply
   * stops the channel.
   */
  readonly keepLiveOnTombstone?: (
    current: DataRecord,
    incoming: DataRecord,
    request: SyncExchangeRequest,
  ) => Promise<boolean>;
  /**
   * Called once per exchange, after every incoming row has been applied and
   * before the reply is scanned, with the records and labels this side
   * actually stored. The cloud decides archiving from it.
   *
   * A failure here is logged and never fails the exchange: the rows are
   * already stored, and the work it drives is re-derivable.
   */
  readonly onApplied?: (applied: {
    readonly records: readonly DataRecord[];
    readonly labels: readonly RecordLabel[];
  }) => Promise<void>;
  /**
   * Where this side keeps its own bytes watermark between exchanges. See
   * `SyncExchangeResponse.responderByteWatermarks`.
   *
   * Defaults to memory held by this transport instance, which suits tests and
   * any responder that lives as long as its transport. A responder that builds
   * a transport per request — the cloud — must pass a durable store, or every
   * exchange walks each author's files from the beginning.
   */
  readonly byteCoverage?: ByteCoverageStore;
  /**
   * The common records the bytes watermark walks, when they differ from
   * `databaseAdapter`'s. A mobile app's exchange runs on an adapter narrowed to
   * the app's types, but the bytes watermark is stored per channel and every
   * caller of the Drive channel shares it: a walk over the narrowed rows would
   * step past files of other types it never checked, and save that for
   * everyone. With this set, the walk reads the whole library and the reply's
   * bytes watermark is cut back to the narrowed rows watermark.
   */
  readonly fileRecords?: DatabaseAdapter;
  /**
   * The object keys among `objectStorageKeys` whose files this side declines,
   * so the walk counts them as held. The cloud declines `starkeep/no-cloud`
   * files, which it also refuses to accept.
   *
   * Called once per batch of the walk, with the keys object storage lacks, and
   * never concurrently: an implementation may query the exchange's database
   * connection.
   */
  readonly declinesBlobs?: (objectStorageKeys: readonly string[]) => Promise<ReadonlySet<string>>;
  /**
   * Called with the common records whose files this side's bytes watermark has
   * just moved past, after the walk saves the new value. A declined file
   * counts, as it does for the watermark.
   *
   * The walk is where a responder first learns that a file has arrived. A
   * requester uploads through presigned URLs the responder never sees, and
   * rows now land ahead of their files, so a decision taken when the row
   * applied may have found no bytes. The cloud re-decides archiving here.
   *
   * A file waiting behind an earlier missing file is reported only once the
   * watermark reaches it. A throw is logged and never fails the exchange.
   */
  readonly onFilesHeld?: (recordIds: readonly StarkeepId[]) => Promise<void>;
  /**
   * Called once per exchange with what the walk did: the stored bytes
   * watermark it started from, where it ended, and per author the first file
   * it found missing. The cloud logs this, because the pin is where a
   * requester's uploads are waited on. Called before the reply is built; a
   * throw is ignored.
   */
  readonly onWalk?: (walk: ByteWalkReport) => void;
}

/** What one exchange's walk over the bytes watermark found. */
export interface ByteWalkReport {
  readonly from: Watermarks;
  readonly to: Watermarks;
  /** Per author, the first file the walk found missing, where it stopped. */
  readonly pins: Readonly<Record<string, { readonly key: string; readonly hlc: HLCTimestamp }>>;
}

/** The records and labels that one writer changed at one time. */
interface Change {
  readonly at: HLCTimestamp;
  readonly records: readonly SyncRecordItem[];
  readonly labels: readonly RecordLabel[];
}

/**
 * The most rows of several changes that share a transaction, a mix by its shares
 * of the two. Half of a change's rows for the labels, because each can raise the
 * mark of a record type of its own.
 *
 * 250 records keep well below the 10 MB of a transaction. A record of 900
 * characters counts about 13 KB by an estimate, because its indexes count as
 * well, so 1,000 of them would not fit.
 */
const MAX_RUN = { records: 250, labels: MAX_CHANGE_ROWS / 2 };

/** The changes that share a transaction after a larger one failed. */
const SMALL_RUN = 32;

/** The records and labels from `start` on that share its time, and where they end. */
function changeAt(items: readonly InboundItem[], start: number): { change: Change; end: number } {
  const at = inboundItemHlc(items[start]!);
  const records: SyncRecordItem[] = [];
  const labels: RecordLabel[] = [];
  let end = start;
  for (; end < items.length; end += 1) {
    const item = items[end]!;
    if (item.kind === "appRow" || compareHLC(inboundItemHlc(item), at) !== 0) break;
    if (item.kind === "record") records.push(item.record);
    else labels.push(item.label);
  }
  return { change: { at, records, labels }, end };
}

/**
 * The changes from `start` on that can share a transaction, at least one, and
 * where they end. An app's row ends them.
 *
 * All records of a transaction are read ahead of its writes, so no change in it
 * may alter what this side decides about a later one. A second version of a
 * record would, and so would a deletion, which can free a stand-in's slot.
 */
function runAt(items: readonly InboundItem[], start: number): { run: Change[]; end: number } {
  const run: Change[] = [];
  const ids = new Set<StarkeepId>();
  const rows = { records: 0, labels: 0 };
  let end = start;
  while (end < items.length && items[end]!.kind !== "appRow") {
    const next = changeAt(items, end);
    const { records, labels } = next.change;
    rows.records += records.length;
    rows.labels += labels.length;
    const full = rows.records / MAX_RUN.records + rows.labels / MAX_RUN.labels > 1;
    const alone = records.some((r) => r.deletedAt);
    if (run.length > 0 && (alone || full || records.some((r) => ids.has(r.id)))) break;
    run.push(next.change);
    end = next.end;
    if (alone) break;
    for (const { id } of records) ids.add(id);
  }
  return { run, end };
}

/** The metadata writes of `metadata-sync.ts`, added to `operations` instead of run. */
function metadataWrites(operations: BatchOperation[]) {
  return {
    async putMetadata(recordType: string, row: MetadataRow) {
      operations.push({ type: "putMetadata", recordType, row });
    },
    async tombstoneMetadata(typeId: string, recordId: StarkeepId, hlc: HLCTimestamp) {
      operations.push({ type: "tombstoneMetadata", typeId, recordId, hlc });
    },
    async restoreMetadata(typeId: string, recordId: StarkeepId) {
      operations.push({ type: "restoreMetadata", typeId, recordId });
    },
    // Read only to detect columns owed back, which a responder never does.
    getMetadata: async () => null,
  };
}

/**
 * `SyncTransport` that talks directly to an in-process database adapter.
 * Used for tests and for running a "cloud" side in the same Node process.
 *
 * Exchange semantics:
 *   - Settle each incoming record against this side's copy with `mergeRecord`.
 *   - Scan local records the caller hasn't seen (per-nodeId watermark filter).
 *   - Add the versions that won over a pushed row (`winning-versions.ts`), when
 *     the caller takes them.
 *   - Return `responderWatermarks`: this side's coverage per nodeId.
 *
 * Labels resolve by plain HLC last-writer-wins, and app rows as
 * `appSyncableSource` says. The response names no rejected rows.
 */
export function createInProcessSyncTransport(options: InProcessTransportOptions): SyncTransport {
  const {
    databaseAdapter,
    clock,
    appSyncableSource,
    syncCommonRecords = true,
    keepLiveOnTombstone,
    onApplied,
    declinesBlobs,
    onFilesHeld,
    onWalk,
  } = options;
  const byteCoverage = options.byteCoverage ?? createMemoryByteCoverageStore();

  // This channel's file-bearing rows on this side: common records on the Drive
  // channel, each app's reserved file table on a per-app channel.
  const scanCapableApplier = appSyncableSource?.applier as ScanCapableApplier | undefined;
  const fileRowSources: FileRowSources = {
    records: syncCommonRecords ? (options.fileRecords ?? databaseAdapter) : null,
    fileTables:
      appSyncableSource && typeof scanCapableApplier?.scanSince === "function"
        ? appSyncableSource.namespaces
            .list()
            .filter((ns) => ns.tables.some((t) => t.name === FILE_RECORDS_TABLE))
            .map((ns) => ({
              appId: ns.appId,
              scanSince: (watermarks: Watermarks, limit: number) =>
                scanCapableApplier.scanSince(ns.appId, FILE_RECORDS_TABLE, watermarks, limit),
            }))
        : [],
  };

  /**
   * Advance this side's bytes watermark over the files now in its storage.
   *
   * Starts from the stored value, lowered to the rows watermark wherever rows
   * were lost, and checks files above it in timestamp order per author,
   * stopping at each author's first missing file. The checks are spread
   * across authors and capped per exchange, so a first walk over an existing
   * library takes several exchanges rather than one long one.
   *
   * Undefined when the stored value will not load. The response then carries
   * no bytes watermark, and a requester stops pushing rather than ship rows
   * whose uploads nothing would remember.
   */
  async function walkByteCoverage(rowsWatermarks: Watermarks): Promise<Watermarks | undefined> {
    // A channel with no file-bearing table owes no file for any row.
    if (!carriesFiles(fileRowSources)) return { ...rowsWatermarks };
    if (!options.fileRecords) return walkFrom(rowsWatermarks);
    // The walk runs over the whole library, clamped by the whole library's
    // rows; the reply never claims more than the narrowed rows hold.
    let wholeRows: Watermarks;
    try {
      wholeRows = {};
      for (const hlc of Object.values(await options.fileRecords.getNodeWatermarks())) {
        advanceWatermark(wholeRows, hlc);
      }
      for (const hlc of Object.values(await options.fileRecords.getLabelNodeWatermarks())) {
        advanceWatermark(wholeRows, hlc);
      }
    } catch (err) {
      console.warn(
        `[sync] could not read the library's rows watermark for the bytes walk: ${(err as Error).message}`,
      );
      return undefined;
    }
    const walked = await walkFrom(wholeRows);
    return walked === undefined ? undefined : clampToRows(walked, rowsWatermarks);
  }

  /**
   * Checks the files of one author's rows, oldest first, and marks each one that
   * this side holds or declines. Stops at the first missing file and returns its
   * row.
   */
  async function findMissingFile(entries: readonly WalkedRow[]): Promise<FileRow | undefined> {
    for (let start = 0; start < entries.length; start += BYTE_WALK_CONCURRENCY) {
      const batch = entries.slice(start, start + BYTE_WALK_CONCURRENCY);
      const held = await Promise.all(
        batch.map(async (entry) => {
          const key = entry.row.manifest!.objectStorageKey;
          try {
            return await options.objectStorage.has(key);
          } catch (err) {
            console.warn(
              `[sync] could not check ${key} for the bytes watermark: ${(err as Error).message}`,
            );
            return false;
          }
        }),
      );
      // One call for the batch's missing keys, after the storage checks
      // settle, so it never overlaps another query on the connection.
      const missing = batch
        .filter((_, i) => !held[i])
        .map((entry) => entry.row.manifest!.objectStorageKey);
      if (declinesBlobs && missing.length > 0) {
        let declined: ReadonlySet<string> = new Set();
        try {
          declined = await declinesBlobs(missing);
        } catch (err) {
          console.warn(
            `[sync] could not check ${missing.length} key(s) for a declined file: ${(err as Error).message}`,
          );
        }
        for (const [i, entry] of batch.entries()) {
          if (declined.has(entry.row.manifest!.objectStorageKey)) held[i] = true;
        }
      }
      for (const [i, entry] of batch.entries()) {
        if (!held[i]) return entry.row;
        entry.satisfied = true;
      }
    }
    return undefined;
  }

  /** The walk itself, clamped by `rowsWatermarks`. See {@link walkByteCoverage}. */
  async function walkFrom(rowsWatermarks: Watermarks): Promise<Watermarks | undefined> {
    let stored: Watermarks;
    try {
      stored = await byteCoverage.load();
    } catch (err) {
      console.warn(`[sync] could not load this side's bytes watermark: ${(err as Error).message}`);
      return undefined;
    }
    const from = clampToRows(stored, rowsWatermarks);
    // Each author's first timestamp alone, before a page of its rows. The value
    // rests below a missing file, so every exchange until the file arrives would
    // read the rows behind it and ask about their files again.
    const first = await scanFileRows(fileRowSources, from, 1);
    if (!first.readable) return from;
    const ceilings = new Map(first.ceilings);
    const pins: Record<string, { key: string; hlc: HLCTimestamp }> = {};

    // The author whose first row is the oldest goes first. In a fixed order, busy
    // authors could take every page of each walk and hold up the others for good.
    const oldestFirst = [...first.rows].sort((a, b) => compareHLC(a.hlc, b.hlc));
    const byAuthor = new Map<string, WalkedRow[]>();
    for (const author of new Set(oldestFirst.map((row) => row.hlc.nodeId))) {
      byAuthor.set(author, rowsToWalk(first, author));
    }
    const authors = Math.max(1, byAuthor.size);
    const rowShare = Math.ceil(BYTE_WALK_MAX_ROWS / authors);
    const checkShare = Math.max(BYTE_WALK_CONCURRENCY, Math.floor(BYTE_WALK_MAX_CHECKS / authors));
    let pagesLeft = BYTE_WALK_MAX_PAGES;
    for (const [author, run] of byAuthor) {
      let checksLeft = checkShare;
      for (let page = run; ; ) {
        const files = page.filter((entry) => entry.row.manifest !== null);
        const missing = await findMissingFile(files.slice(0, checksLeft));
        if (missing) {
          pins[author] = { key: missing.manifest!.objectStorageKey, hlc: missing.hlc };
          break;
        }
        const reached = ceilings.get(author);
        const rowsLeft = rowShare - run.length;
        if (!reached || files.length > checksLeft || rowsLeft <= 0 || pagesLeft <= 0) break;
        pagesLeft -= 1;
        checksLeft -= files.length;
        // One row more than the checks left, so that the page reaches a file it
        // may not check, and the value covers every row below that one. The
        // other authors have nothing above their rows watermark, so the scan
        // reads this author alone.
        const scan = await scanFileRows(
          fileRowSources,
          { ...rowsWatermarks, [author]: reached },
          Math.min(rowsLeft, Math.max(checksLeft + 1, BYTE_WALK_CONCURRENCY)),
        );
        if (!scan.readable) return from;
        page = rowsToWalk(scan, author);
        // A timestamp with more rows than the share waits for the next exchange,
        // which reads it first and whole.
        if (page.length > rowsLeft) break;
        run.push(...page);
        if (scan.ceilings.has(author)) ceilings.set(author, scan.ceilings.get(author)!);
        else ceilings.delete(author);
      }
    }

    const walked = [...byAuthor.values()].flat();
    const next = advanceBytesWatermark(
      from,
      walked.map((entry) => ({ hlc: entry.row.hlc, satisfied: entry.satisfied })),
      ceilings,
    );
    try {
      onWalk?.({ from: stored, to: next, pins });
    } catch {
      // A report is diagnostics; the walk's answer stands.
    }
    if (!sameWatermarkMaps(next, stored)) {
      try {
        await byteCoverage.save(next);
      } catch (err) {
        // The report below is still true; only the next exchange's starting
        // point is lost, and that exchange walks again from the stored value.
        console.warn(
          `[sync] could not save this side's bytes watermark: ${(err as Error).message}`,
        );
      }
    }
    if (onFilesHeld) {
      const passed = walked.filter(({ row }) => {
        if (row.manifest === null || row.recordId === null) return false;
        const after = next[row.hlc.nodeId];
        const before = from[row.hlc.nodeId];
        return (
          after !== undefined &&
          compareHLC(row.hlc, after) <= 0 &&
          (before === undefined || compareHLC(row.hlc, before) > 0)
        );
      });
      if (passed.length > 0) {
        try {
          await onFilesHeld([...new Set(passed.map(({ row }) => row.recordId!))]);
        } catch (err) {
          console.warn(
            `[sync] the files-held hook failed for ${passed.length} record(s): ${(err as Error).message}`,
          );
        }
      }
    }
    return next;
  }

  return {
    async exchange(request: SyncExchangeRequest): Promise<SyncExchangeResponse> {
      // 1. Apply what the requester shipped: per author, in HLC order, across
      //    app-syncable rows, records and labels together (`inbound-order.ts`),
      //    as the requester's inbound loop does. Every write raises its author's
      //    coverage, so applying all of an author's records before its labels
      //    would report coverage over a label not yet written whenever the
      //    label's HLC sits below a record, and a crash or a concurrent reader
      //    in that window would lose the label for good
      //    (`specs/exchange-round`, finding 1).
      //
      //    An app row that fails, or names an app this side does not know,
      //    halts its author for the rest of this round. What was applied before
      //    it is a contiguous prefix of the author's run, so the coverage it
      //    raised is honest, and the rest re-ships next round. A change of
      //    records and labels that throws fails the whole exchange instead, so
      //    no response reports coverage over a partial author.
      //
      //    The records and labels of one author and one time are one change,
      //    and land whole or not at all (`store-change.ts`). Neighbouring
      //    changes share a transaction (`runAt`).
      //
      //    Only the Drive channel (syncCommonRecords=true) applies records and
      //    labels; a per-app channel drops them, which is the channel-split
      //    guard.
      const haltedNodes = new Set<string>();
      const appliedRecords: DataRecord[] = [];
      const appRows = request.appSyncableRows ?? [];
      const mergedTables = (appSyncableSource?.namespaces.list() ?? []).flatMap((ns) =>
        ns.tables.filter((t) => t.fieldHlcs).map((t) => appTableScope(ns.appId, t.name)),
      );
      const stored = await appSyncableSource?.applier.readStored?.(appRows);
      const appliedLabels: RecordLabel[] = [];
      // What the push did not change here, for `addWinningVersions`.
      const lostRecords: { won: DataRecord; pushed: HLCTimestamp }[] = [];
      const lostAppRows: AppSyncableRowEntry[] = [];
      let refusal: unknown;

      // Whether the row applied; false halts its author.
      const applyAppRow = async (entry: AppSyncableRowEntry): Promise<boolean> => {
        if (!appSyncableSource || !appSyncableSource.namespaces.get(entry.appId)) {
          console.warn(
            `[sync] exchange skipped appSyncableRow for unknown app "${entry.appId}"; halting node ${entry.timestamp.nodeId} this round`,
          );
          return false;
        }
        clock.receive(entry.timestamp);
        try {
          const outcome = await appSyncableSource.applier.apply(entry, undefined, {
            clock,
            ...(stored ? { stored } : {}),
          });
          if (outcome?.changes === 0) lostAppRows.push(entry);
        } catch (err) {
          console.warn(
            `[sync] exchange apply appSyncableRow failed (app=${entry.appId} table=${entry.table}): ${(err as Error).message}; halting node ${entry.timestamp.nodeId} this round`,
          );
          return false;
        }
        return true;
      };

      // The writes that settle one incoming record, and the row this side holds
      // afterwards. The requester's rows are changes this side may not have
      // heard of, so every one goes through `mergeRecord`. `current` is this
      // side's copy, and `occupantOf` names the stand-in in a record's slot.
      const settleRecord = async (
        item: SyncRecordItem,
        current: DataRecord | null,
        occupantOf: (record: DataRecord) => Promise<DataRecord | null>,
      ): Promise<{ held: DataRecord; wrote: boolean; operations: BatchOperation[] }> => {
        const operations: BatchOperation[] = [];
        // The metadata passenger comes off before the row is written; see
        // `SyncRecordItem`.
        const { metadata: incomingMetadata, ...snapshot } = item;
        const merged = current
          ? mergeRecord(current, snapshot, clock)
          : { row: snapshot, write: true };
        // The metadata cascade reads the held row rather than the incoming
        // snapshot, because the two can disagree: a refused tombstone leaves
        // the record live, and cascading on the snapshot would take its
        // metadata anyway.
        let held: DataRecord = merged.row;
        if (merged.write) {
          clock.receive(snapshot.updatedAt);
          if (
            held.deletedAt &&
            current !== null &&
            !current.deletedAt &&
            keepLiveOnTombstone &&
            (await keepLiveOnTombstone(current, snapshot, request))
          ) {
            // Refused: the live row goes back out as restored now, so that it
            // wins on every device.
            const at = clock.now();
            held = { ...current, liveSince: at, updatedAt: at, version: current.version + 1 };
          } else if (!held.deletedAt) {
            // Two stand-ins for one slot: the one this side already holds
            // won, and the incoming one is stored as this side's tombstone so
            // the reply carries the verdict back. See `stand-in-slots.ts`.
            const occupant = await occupantOf(held);
            const admitted = await admitIncomingStandIn(databaseAdapter, held, clock, occupant);
            if (admitted.lostTo) {
              console.warn(
                `[sync] stand-in ${snapshot.id} lost its slot to ${admitted.lostTo}; storing it as a tombstone`,
              );
            }
            held = admitted.row;
          }
          operations.push({
            type: "putSnapshot",
            record: held,
            replaces: current?.updatedAt ?? null,
          });
        }
        // **Outside** the LWW guard: an equal or older record row can still
        // carry columns this side lacks, and the record's clock does not move
        // when metadata is written, so a stale-looking row says nothing about
        // its metadata. A tombstone cascades instead, matching what a local
        // delete already does — tombstoning the row rather than dropping it,
        // which is what lets a restore bring it back.
        const metadata = metadataWrites(operations);
        if (held.deletedAt) {
          await deleteRecordMetadata(metadata, held, held.deletedAt);
        } else if (current?.deletedAt) {
          // A restore arriving: the mirror cascade, run whether or not a
          // metadata passenger came with the row. See the requester's copy.
          await restoreRecordMetadata(metadata, held);
        }
        if (!held.deletedAt && incomingMetadata) {
          // `detectOwedBack: false` — a responder never answers "I hold
          // columns you did not name" by moving the record's clock. Doing so
          // would re-author the row, and this side's coverage report is
          // computed from row authorship: re-authoring the last row it held
          // from some author erases that author from the report, and the
          // requester then re-ships that author's whole history every round.
          //
          // Nothing is lost by declining. The scan below runs after this
          // apply, so a row this side holds above the requester's watermark
          // ships back merged in this very response — and a row that is not
          // above it is one the requester has already received.
          await applyRecordMetadata(metadata, snapshot, incomingMetadata, {
            detectOwedBack: false,
          });
        }
        return { held, wrote: merged.write, operations };
      };

      // The changes of `run`, stored together: one change, or several neighbours
      // of one author (`runAt`).
      // Labels resolve by last-writer-wins on their own timestamp, in the
      // write itself. A snapshot write, so an inbound retraction stays
      // retracted.
      //
      // Returns false when another device was faster and nothing of several
      // changes is stored. A single change tries again here.
      const storeRun = async (run: readonly Change[]): Promise<boolean> => {
        const { at } = run.at(-1)!;
        const records = run.flatMap((change) => change.records);
        const labels = run.flatMap((change) => change.labels);
        if (labels.length > 0) clock.receive(labels.at(-1)!.updatedAt);
        // The rows of every try. One of an earlier try may be stored although a
        // later part of the change was not.
        const written = new Map<StarkeepId, DataRecord>();
        for (let attempt = 1; ; attempt += 1) {
          const copies = await readRecords(records.map((r) => r.id));
          let occupants: ReturnType<typeof slotOccupants> | undefined;
          // A tombstone can settle as a live row, so its slot counts too.
          const slotted = records.map((r) => ({ ...r, deletedAt: null }));
          const occupantOf = async (record: DataRecord) =>
            (await (occupants ??= slotOccupants(databaseAdapter, slotted)))(record);
          const settled: Awaited<ReturnType<typeof settleRecord>>[] = [];
          for (const record of records) {
            settled.push(await settleRecord(record, copies.get(record.id) ?? null, occupantOf));
          }
          for (const s of settled) if (s.wrote) written.set(s.held.id, s.held);
          const writes = settled.flatMap((s) => s.operations);
          // The store writes neighbouring new photos together, and neighbouring
          // metadata.
          const place = ({ type }: BatchOperation) =>
            type === "putSnapshot" ? 0 : type === "putMetadata" ? 2 : 1;
          let overtaken: unknown;
          try {
            const result = await storeChange(databaseAdapter, {
              operations: writes.sort((a, b) => place(a) - place(b)),
              labels,
              at: {
                records: run.filter((c) => c.records.length > 0).map((c) => c.at),
                labels: labels.slice(-1).map((l) => l.updatedAt),
              },
            });
            appliedLabels.push(...result.labels);
            if (result.stored) {
              for (const [i, { held, wrote }] of settled.entries()) {
                const pushed = records[i]!.updatedAt;
                if (!wrote && compareHLC(held.updatedAt, pushed) > 0) {
                  lostRecords.push({ won: held, pushed });
                }
                const own = written.get(held.id);
                if (own && compareHLC(own.updatedAt, held.updatedAt) === 0) {
                  appliedRecords.push(held);
                }
              }
              if (result.refusal !== undefined) {
                console.warn(
                  `[sync] exchange stored a change of ${at.nodeId} without the values that the database refuses: ${(result.refusal as Error).message}`,
                );
                refusal ??= result.refusal;
              }
              return true;
            }
          } catch (error) {
            if (!losesUniquePlace(error)) throw error;
            overtaken = error;
          }
          // The reads above are transactions of their own, so another device's
          // round can change a record, or take its slot, before the write.
          // Nothing is stored then, and the merge runs again on what landed.
          if (run.length > 1) return false;
          if (attempt === GUARDED_WRITE_ATTEMPTS) {
            if (overtaken !== undefined) throw overtaken;
            throw new Error(
              `record ${records.map((r) => r.id).join(", ")} kept changing during ${attempt} writes`,
            );
          }
        }
      };

      // This side's copies, tombstones included.
      const readRecords = async (ids: StarkeepId[]): Promise<Map<StarkeepId, DataRecord>> => {
        if (ids.length === 0) return new Map();
        const { records } = await databaseAdapter.query({
          filters: [{ field: "id", operator: "in", value: ids }],
        });
        return new Map(records.map((r) => [r.id, r]));
      };

      // Several changes share a transaction, because each transaction costs the
      // cloud about 20 ms. A group that fails is divided here, between two
      // changes, down to the change at fault. Only `storeChange` divides a change,
      // and only when it is too large by itself.
      const applyRun = async (run: readonly Change[]): Promise<void> => {
        try {
          if (await storeRun(run)) return;
        } catch (error) {
          // The photos ahead of one that the database refuses land. The first
          // change that fails alone ends the push.
          const hasRecords = run.some((change) => change.records.length > 0);
          const divides = fitsWhenSmaller(error) || (hasRecords && refusesRow(error));
          if (run.length === 1 || !divides) throw error;
        }
        // Two steps rather than halves: the store repeats a conflict for most of
        // a second before it gives up, and halves would meet one busy row ten
        // times.
        const size = run.length > SMALL_RUN ? SMALL_RUN : 1;
        for (let i = 0; i < run.length; i += size) await applyRun(run.slice(i, i + size));
      };

      if (!syncCommonRecords && (request.records?.length ?? 0) > 0) {
        // A channel-split violation on the requester side. Dropped, with a
        // warning so the misbehaving peer is discoverable.
        console.warn(
          `[sync] in-process transport dropped ${request.records?.length ?? 0} common record(s) on a per-app channel (syncCommonRecords=false)`,
        );
      }
      if (!syncCommonRecords && (request.labels?.length ?? 0) > 0) {
        console.warn(
          `[sync] in-process transport dropped ${request.labels?.length ?? 0} record label(s) on a per-app channel (syncCommonRecords=false)`,
        );
      }
      const inboundByNode = groupInboundByNodeId(
        syncCommonRecords ? (request.records ?? []) : [],
        syncCommonRecords ? (request.labels ?? []) : [],
        appRows,
      );
      for (const [nodeId, items] of inboundByNode) {
        for (let start = 0; start < items.length; ) {
          const first = items[start]!;
          if (first.kind === "appRow") {
            if (!(await applyAppRow(first.entry))) {
              haltedNodes.add(nodeId);
              break;
            }
            start += 1;
            continue;
          }
          const { run, end } = runAt(items, start);
          await applyRun(run);
          start = end;
        }
      }

      if (onApplied && (appliedRecords.length > 0 || appliedLabels.length > 0)) {
        try {
          await onApplied({ records: appliedRecords, labels: appliedLabels });
        } catch (err) {
          console.warn(`[sync] in-process transport onApplied failed: ${(err as Error).message}`);
        }
      }
      // Every change is stored as far as the database takes it, and the requester
      // still hears of the refused value. It sends the change again until this
      // side's coverage passes it, which takes a stored row of the same time or a
      // later one.
      if (refusal !== undefined) throw refusal;

      // 2. Scan what the caller hasn't seen — records, then labels, then
      //    app-syncable rows — as **delta scans**: the caller's per-nodeId
      //    watermarks go into the query, which seeks the
      //    `(node_id, updated_at)` index once per author rather than reading
      //    the table and discarding the rest. Steady state, with nothing owed,
      //    issues no range query at all.
      //
      //    The three streams share one `limit` budget so no stream can starve
      //    another, and `hasMore` reports that something was left behind — the
      //    caller's cue to come back immediately rather than wait for a tick.
      //
      //    The rows also share one limit in bytes, because this side's function
      //    can neither hold nor send a page of large rows. The answer takes
      //    rows in the order of their times until the limit is full. App rows
      //    are measured first, and only what the answer takes is loaded.
      const limit = request.limit ?? DEFAULT_RESPONDER_MAX_ITEMS;
      const budget = { maxBytes: MAX_ANSWER_BYTES, maxItems: limit };

      // Assembled exactly the way the requester assembles its own shipment, via
      // the same module. A sequence of per-stream budgets — records trimmed to
      // bytes, then labels against whatever item budget is left, then app rows —
      // cannot express the invariant. A byte trim leaves the item budget
      // untouched, so the label scan would run on and ship labels whose HLCs sit
      // *above* the records the trim has just withheld. The caller would apply
      // both, advance its watermark to the label, and never see those records
      // again.
      const truncations: StreamTruncation[] = [];
      const candidates: RoundItem<OutboundRow | { kind: "measured"; of: MeasuredTable }>[] = [];
      const measuredTables: MeasuredTable[] = [];
      let unreadableStream = false;

      // The marks of every table, before the first scan: rows that other
      // writers store during the scans wait for the next round. See `scanBound`.
      const marks: Watermarks[] = [];
      if (syncCommonRecords) {
        marks.push(
          await databaseAdapter.getNodeWatermarks(),
          await databaseAdapter.getLabelNodeWatermarks(),
        );
      }
      if (appSyncableSource) {
        const scanCapable = appSyncableSource.applier as ScanCapableApplier;
        if (typeof scanCapable.scanSince === "function") {
          for (const ns of appSyncableSource.namespaces.list()) {
            for (const tableInfo of ns.tables) {
              try {
                marks.push(await scanCapable.getNodeWatermarks(ns.appId, tableInfo.name));
              } catch (err) {
                console.warn(
                  `[sync] in-process transport could not read the marks of ${ns.appId}.${tableInfo.name}: ${(err as Error).message}`,
                );
                unreadableStream = true;
              }
            }
          }
        }
      }

      // Per-app channels (syncCommonRecords=false) never scan or ship common
      // records or labels.
      if (syncCommonRecords) {
        const page = await databaseAdapter.querySince(request.watermarks, limit);
        truncations.push(page.truncated);
        for (const record of page.rows) {
          // A row that is loaded already spends its bytes in the second cut.
          candidates.push({ value: { kind: "record", record }, hlc: record.updatedAt, bytes: 0 });
        }

        const labelPage = await databaseAdapter.queryLabelsSince(request.watermarks, limit);
        truncations.push(labelPage.truncated);
        for (const label of labelPage.rows) {
          candidates.push({ value: { kind: "label", label }, hlc: label.updatedAt, bytes: 0 });
        }
      }

      // 3. App-syncable rows, same delta rule across the registered tables.
      //    Every table is scanned every round: a table skipped for want of
      //    budget is a stream that enumerated nothing, which pins every
      //    author's ceiling to "nothing safe" and empties the round.
      if (appSyncableSource) {
        const scanCapable = appSyncableSource.applier as ScanCapableApplier;
        if (typeof scanCapable.scanSince === "function") {
          for (const ns of appSyncableSource.namespaces.list()) {
            for (const tableInfo of ns.tables) {
              const scan = [ns.appId, tableInfo.name, request.watermarks, limit] as const;
              try {
                if (scanCapable.measureSince && scanCapable.readThrough) {
                  const page = await scanCapable.measureSince(...scan, budget.maxBytes);
                  truncations.push(page.truncated);
                  const of = { appId: ns.appId, table: tableInfo.name, through: {} };
                  measuredTables.push(of);
                  for (const { at, bytes } of page.rows) {
                    candidates.push({ value: { kind: "measured", of }, hlc: at, bytes });
                  }
                  continue;
                }
                const page = await scanCapable.scanSince(...scan);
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
                  `[sync] in-process transport could not scan ${ns.appId}.${tableInfo.name}: ${(err as Error).message}`,
                );
                unreadableStream = true;
              }
            }
          }
        }
      }

      // Each shipping record's metadata row rides with it, read once for the
      // whole page rather than per record. A read failure is not allowed to
      // fail the exchange: the record rows are what must move, and metadata
      // that missed this round rides the next one.
      const withMetadata = async (rows: readonly DataRecord[]): Promise<SyncRecordItem[]> => {
        if (rows.length === 0) return [];
        try {
          const metadataById = await loadMetadataForRecords(databaseAdapter, rows);
          return rows.map((record) => {
            const metadata = metadataById.get(record.id);
            return metadata ? { ...record, metadata } : record;
          });
        } catch (err) {
          console.warn(
            `[sync] in-process transport metadata read failed: ${(err as Error).message}`,
          );
          return [...rows];
        }
      };

      const bound = scanBound(marks);
      const chosen = unreadableStream
        ? { taken: [], hasMore: true }
        : cutRound(candidates, computeCeilings(truncations), bound, budget);

      // Load what the cut chose, and count each row as the reply holds it. The
      // size from the store lacks the escapes of the reply and what travels
      // beside a row, so a second cut keeps the limit.
      const loaded: RoundItem<OutboundRow>[] = [];
      const unread: StreamTruncation[] = [];
      const chosenRecords: DataRecord[] = [];
      for (const { value, hlc } of chosen.taken) {
        if (value.kind === "measured") advanceWatermark(value.of.through, hlc);
        else if (value.kind === "record") chosenRecords.push(value.record);
        else {
          const row = value.kind === "label" ? value.label : value.entry;
          loaded.push({ value, hlc, bytes: bytesInReply(row) });
        }
      }
      for (const record of await withMetadata(chosenRecords)) {
        const value = { kind: "record", record } as const;
        loaded.push({ value, hlc: record.updatedAt, bytes: bytesInReply(record) });
      }
      for (const { appId, table, through } of measuredTables) {
        try {
          const rows = await scanCapableApplier!.readThrough!(
            appId,
            table,
            request.watermarks,
            through,
          );
          for (const entry of rows) {
            const value = { kind: "appRow", entry } as const;
            loaded.push({ value, hlc: entry.timestamp, bytes: bytesInReply(entry) });
          }
        } catch (err) {
          console.warn(
            `[sync] in-process transport could not load ${appId}.${table}: ${(err as Error).message}`,
          );
          unread.push(Object.fromEntries(Object.keys(through).map((nodeId) => [nodeId, null])));
        }
      }
      const cut = cutRound(loaded, computeCeilings(unread), bound, budget);

      const records: SyncRecordItem[] = [];
      const labels: RecordLabel[] = [];
      const appSyncableRows: AppSyncableRowEntry[] = [];
      for (const { value } of cut.taken) {
        if (value.kind === "record") records.push(value.record);
        else if (value.kind === "label") labels.push(value.label);
        else appSyncableRows.push(value.entry);
      }
      const leftOut = !request.takesWinningVersions
        ? {}
        : await addWinningVersions(
            { records, labels, appSyncableRows },
            cut.bytes,
            {
              records: lostRecords,
              labels: labelsNotStored(
                syncCommonRecords ? (request.labels ?? []) : [],
                appliedLabels,
              ),
              appRows: lostAppRows,
            },
            claimedBy(request.watermarks),
            { databaseAdapter, applier: scanCapableApplier, withMetadata },
          );

      // 4. Coverage watermarks over this channel's full post-apply state
      //    (see SyncExchangeResponse.responderWatermarks). Scoped to the
      //    channel's own data plane: common records only on the Drive
      //    channel, only the registered namespaces' tables on per-app
      //    channels.
      //
      //    A failed per-scope query omits its nodes, and **says so** through
      //    `coverageComplete`. The omission on its own would be correct about
      //    correctness and silent about volume: an absent author is a floor of
      //    `undefined` on the requester, whose next outbound scan therefore
      //    starts from the beginning of that author's history — and since the
      //    requester replaces rather than merges the map, nothing anywhere
      //    notices. `progressed` is true (re-shipping the library *is*
      //    progress), `sync()` reports `complete: true`, the supervisor resets
      //    its backoff, and the next tick does it again. The only evidence would
      //    be a console warning on the responder, which in the deployment that
      //    matters is a Lambda.
      //
      //    One absence can stand for two different facts:
      //      - "I hold nothing from node N."  True and important — it is what
      //        makes re-ship after peer-side loss work, and the requester's
      //        authoritative-replace rule exists to serve it.
      //      - "I could not read my own coverage for scope S."  Unknown. It must
      //        not lower anything.
      //    `coverageComplete: false` says the second.
      //
      //    Deliberately **not** failing the exchange instead. The coverage
      //    report being unreadable does not make the round useless: the inbound
      //    direction still works and this side still applied what it was sent.
      //    Refusing would convert a degraded report into a total sync outage for
      //    that app. Report the degradation; do not weaponize it.
      const responderWatermarks: Watermarks = {};
      const unreadableCoverage: string[] = [];
      if (syncCommonRecords) {
        // A union over BOTH tables on this channel. Missing the label half
        // would let the watermark overstate coverage — the requester would
        // stop re-shipping labels the responder never received.
        //
        // Caught, as the read of an app's tables below is: both report through
        // the same field.
        try {
          for (const hlc of Object.values(await databaseAdapter.getNodeWatermarks())) {
            advanceWatermark(responderWatermarks, hlc);
          }
          for (const hlc of Object.values(await databaseAdapter.getLabelNodeWatermarks())) {
            advanceWatermark(responderWatermarks, hlc);
          }
        } catch (err) {
          console.warn(
            `[sync] in-process transport getNodeWatermarks failed for common records: ${(err as Error).message}`,
          );
          unreadableCoverage.push(COMMON_DATA_DIGEST_SCOPE);
        }
      }
      if (appSyncableSource) {
        const scanCapable = appSyncableSource.applier as ScanCapableApplier;
        if (typeof scanCapable.getNodeWatermarks === "function") {
          for (const ns of appSyncableSource.namespaces.list()) {
            for (const tableInfo of ns.tables) {
              try {
                const tableWatermarks = await scanCapable.getNodeWatermarks(
                  ns.appId,
                  tableInfo.name,
                );
                for (const hlc of Object.values(tableWatermarks)) {
                  advanceWatermark(responderWatermarks, hlc);
                }
              } catch (err) {
                console.warn(
                  `[sync] in-process transport getNodeWatermarks failed for ${ns.appId}.${tableInfo.name}: ${(err as Error).message}`,
                );
                unreadableCoverage.push(appTableScope(ns.appId, tableInfo.name));
              }
            }
          }
        }
      }

      // 5b. The bytes watermark, over the same post-apply state. Never above
      //     the rows watermark just computed. Computed even when that map is
      //     incomplete: clamping to a lower bound only understates which files
      //     this side holds, which costs a requester a redundant upload and
      //     never a lost one.
      const responderByteWatermarks = await walkByteCoverage(responderWatermarks);

      // The caller pushes the rows above the reported position again. Without
      // this, a newer row of the same push would hide the ones whose version
      // found no place. After the walk, which stores a position for files.
      for (const [writer, first] of Object.entries(leftOut)) {
        const reported = responderWatermarks[writer];
        if (reported && compareHLC(reported, first) >= 0) {
          responderWatermarks[writer] = justBelow(first);
        }
      }

      // The integrity check, only when asked: a GROUP BY over the whole index
      // is cheap but not per-round cheap, and it answers a question that only
      // changes when something has gone wrong.
      //
      // Scoped to this channel's data plane, exactly like the scans and the
      // coverage watermarks above. A per-app channel digesting common records
      // would hand the caller counts over rows this channel never carries.
      const prefixLength = request.digestPrefixLength ?? DEFAULT_BUCKET_PREFIX_LENGTH;
      let digest: DigestBucket[] | undefined;
      let digestScopes: string[] | undefined;
      if (request.requestDigest) {
        const buckets: DigestBucket[] = [];
        const scopes: string[] = [];
        let complete = true;
        if (syncCommonRecords) {
          scopes.push(COMMON_DATA_DIGEST_SCOPE);
          try {
            buckets.push(
              ...scopeDigestBuckets(
                await databaseAdapter.bucketDigest(prefixLength),
                COMMON_DATA_DIGEST_SCOPE,
              ),
            );
          } catch (err) {
            console.warn(
              `[sync] in-process transport bucketDigest failed for common records: ${(err as Error).message}`,
            );
            complete = false;
          }
        }
        if (appSyncableSource) {
          const scanCapable = appSyncableSource.applier as ScanCapableApplier;
          if (typeof scanCapable.bucketDigest === "function") {
            for (const ns of appSyncableSource.namespaces.list()) {
              for (const tableInfo of ns.tables) {
                const scope = appTableScope(ns.appId, tableInfo.name);
                scopes.push(scope);
                try {
                  buckets.push(
                    ...scopeDigestBuckets(
                      await scanCapable.bucketDigest(ns.appId, tableInfo.name, prefixLength),
                      scope,
                    ),
                  );
                } catch (err) {
                  console.warn(
                    `[sync] in-process transport bucketDigest failed for ${ns.appId}.${tableInfo.name}: ${(err as Error).message}`,
                  );
                  complete = false;
                }
              }
            }
          }
        }
        if (complete) {
          digest = mergeDigestBuckets(buckets);
          digestScopes = scopes.sort();
        }
        // Otherwise send no digest at all. A table we could not count is not a
        // table we hold nothing in, and a short digest is worse than none: the
        // requester would read the uncounted rows as rows the responder lost
        // and arm a repair over all of them. Omitting it takes the branch that
        // already exists for a peer that cannot answer — `supported: false`,
        // which reads as "not checked" rather than "checked and broken".
      }

      return {
        records,
        labels,
        appSyncableRows,
        ...(mergedTables.length > 0 ? { mergedTables } : {}),
        responderWatermarks,
        // Omitted when this side cannot say which files it holds, which tells
        // the requester to stop pushing. See `walkByteCoverage`.
        ...(responderByteWatermarks ? { responderByteWatermarks } : {}),
        hasMore: chosen.hasMore || cut.hasMore || Object.keys(leftOut).length > 0,
        // Omitted when the report is whole, so the common response has no
        // field that an older requester does not know. A single boolean is
        // the honest granularity: the watermarks are a per-node union *across*
        // scopes, so a per-scope gap cannot be attributed to particular nodes —
        // if any scope failed, the whole map is a lower bound rather than the
        // truth. The scope names ride alongside for the requester to log,
        // because "which table" is the first thing anyone will ask.
        ...(unreadableCoverage.length > 0
          ? {
              coverageComplete: false,
              coverageDetail: `could not read coverage for: ${unreadableCoverage.join(", ")}`,
            }
          : {}),
        // Whose items we stopped applying. The watermark already tells the
        // requester to re-ship; this tells it the round did not land, which is
        // the difference between "backup complete" and "nothing got through".
        // Omitted when empty, for an older requester.
        ...(haltedNodes.size > 0 ? { haltedAuthors: [...haltedNodes] } : {}),
        // Echo the width actually used *and* what was counted, so a requester
        // can refuse to compare rather than compare buckets that mean different
        // things — a different width, or a different set of tables summed into
        // them.
        ...(digest ? { digest, digestPrefixLength: prefixLength, digestScopes } : {}),
      };
    },
  };
}

/**
 * Most rows one walk passes, across every author. Bounds the scans; the check
 * cap below bounds the requests.
 */
const BYTE_WALK_MAX_ROWS = 1000;

/** Most storage checks one exchange's walk issues, across every author. */
const BYTE_WALK_MAX_CHECKS = 256;

/**
 * Most pages one walk reads behind the authors' first timestamps. Each running
 * copy of the cloud's function that stores a row is an author of its own, so a
 * library can have hundreds, and a page for each could outlast the request. An
 * author without a page still passes its first timestamp, so none waits for
 * another one's missing file.
 */
const BYTE_WALK_MAX_PAGES = 64;

/** Storage checks in flight at once during a walk. */
const BYTE_WALK_CONCURRENCY = 16;

/** A row that the walk read, and whether this side owes no file for it. */
interface WalkedRow {
  readonly row: FileRow;
  satisfied: boolean;
}

/**
 * One author's rows of a scan, oldest first, up to the author's ceiling. The
 * walk's next page starts at the ceiling, so it reads a row above it again.
 */
function rowsToWalk(scan: FileRowScan, author: string): WalkedRow[] {
  const ceiling = scan.ceilings.get(author);
  return scan.rows
    .filter((row) => row.hlc.nodeId === author)
    .filter((row) => !ceiling || compareHLC(row.hlc, ceiling) <= 0)
    .sort((a, b) => compareHLC(a.hlc, b.hlc))
    .map((row) => ({ row, satisfied: row.manifest === null }));
}

/** A bytes-watermark store held in memory. See `byteCoverage`. */
export function createMemoryByteCoverageStore(initial: Watermarks = {}): ByteCoverageStore {
  let current: Watermarks = { ...initial };
  return {
    async load() {
      return { ...current };
    },
    async save(watermarks) {
      current = { ...watermarks };
    },
  };
}

function sameWatermarkMaps(a: Watermarks, b: Watermarks): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const left = a[key];
    const right = b[key];
    if (!left || !right || compareHLC(left, right) !== 0) return false;
  }
  return true;
}
