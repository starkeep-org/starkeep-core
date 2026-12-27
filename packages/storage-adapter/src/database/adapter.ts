import type {
  DataRecord,
  HLCTimestamp,
  MetadataRow,
  RecordLabel,
  StarkeepId,
} from "@starkeep/protocol-primitives";
import type {
  Query,
  QueryResult,
  BatchOperation,
  BatchOptions,
  BatchResult,
  Transaction,
  LabelUpsert,
  LabelRetraction,
  LabelValueReplacement,
  FindByLabelQuery,
  FindByLabelResult,
  StoredAvailability,
  RecordTypeCount,
} from "./types.js";
import type { DigestBucket } from "./digest-queries.js";
import type { ChangeMarks, ChangeScope, ChangesPage } from "./change-queries.js";
import type { LabelKey } from "./label-queries.js";
import type { SincePage } from "./since-queries.js";
import type {
  ParsedQuery,
  ParsedQueryResult,
  SoftDeletedScope,
  WhereClause,
} from "./app-query-types.js";
import type { CommonDataQueryTarget } from "./common-data-query-schemas.js";

export interface DatabaseAdapter {
  init(): Promise<void>;
  close(): Promise<void>;
  healthCheck(): Promise<boolean>;

  put(record: DataRecord): Promise<void>;
  /**
   * `put` for a caller that decided from a row it read: an existing row is
   * replaced only while it still carries the `updatedAt` in `replaces`, decided
   * in the statement itself. A caller that found no row passes null, and any
   * row that landed since then stays. An absent row is written either way.
   * Resolves `true` when the record was written and `false` when another row
   * was kept.
   *
   * The read and the write are separate transactions. A concurrent round
   * (another device's exchange on the cloud, a local edit on a device) can land
   * a row in between, such as a deletion, after that row has already raised its
   * author's coverage. An unconditional upsert would write over it, the lost
   * row would never be re-shipped, and the replicas would disagree from then
   * on. See `specs/exchange-round` (finding 3).
   */
  putSnapshot(
    record: DataRecord,
    options: { readonly replaces: HLCTimestamp | null },
  ): Promise<boolean>;
  get(id: StarkeepId): Promise<DataRecord | null>;
  /**
   * Soft-delete: stamps `deleted_at` and bumps `updated_at` to `hlc`.
   * The row remains so sync deltas can see the tombstone.
   * No-op if the row does not exist.
   */
  delete(id: StarkeepId, hlc: HLCTimestamp): Promise<void>;
  query(query: Query): Promise<QueryResult>;
  /**
   * How many records match, without paging through them to find out.
   *
   * `sort`, `limit` and `cursor` are ignored: none of them changes how many
   * rows match, and a count of "the rest of the page" is not a thing anybody
   * wants.
   *
   * Exists because the alternative is what the phone was doing — paging the
   * whole library five hundred rows at a time to put one number on screen,
   * through the very cursor whose correctness the count is supposed to be
   * independent of.
   */
  countRecords(query: Query): Promise<number>;

  /**
   * The matching rows tallied by `type`, as one `GROUP BY` rather than a page
   * of records counted in JavaScript.
   *
   * Exists because `/data/types` was doing the latter: it materialized up to
   * 10,000 records to build a histogram and then answered `total:
   * result.records.length`, so a library of 12,000 reported 10,000 — a wrong
   * number rather than a slow one. `sort`, `limit` and `cursor` are ignored for
   * the same reason {@link countRecords} ignores them.
   *
   * The caller's grant rides in as an ordinary `type IN (…)` filter, so the
   * count is taken over exactly the rows the caller may read.
   */
  countRecordsByType(query: Query): Promise<RecordTypeCount[]>;

  /**
   * Run a parsed query against one of the common plane's three queryable
   * tables — `common_data.records`, `common_data.record_labels`, or a per-category
   * metadata table.
   *
   * The same {@link ParsedQuery} the app-syncable plane runs, compiled by the
   * same builder. One grammar, one operator set, one cursor convention and one
   * conformance suite across both planes: two parsers would mean the common
   * plane drifting from the app plane again, which is the failure the design
   * exists to prevent.
   *
   * `serverWhere` carries the caller's grant as an ordinary predicate over the
   * table's discriminant column — `type` on records, `record_type` on the other
   * two. It is ANDed in beside the caller's own predicates, so the grant rides
   * *inside* the access path rather than filtering what the access path
   * returned. The route owns it; nothing a caller can write reaches it.
   *
   * Authorization is the caller's to compute and this method's to apply. An
   * omitted `serverWhere` means unrestricted access, which is what the
   * User-Data-Owner has and what every other caller must not be given by
   * accident.
   *
   * `softDeleted` is the server's too, and defaults to `exclude`. A Trash view
   * passes `only` and a caller telling "absent" from "deleted" passes `include`;
   * no caller can name the column, so neither reading can be contradicted.
   */
  queryCommonData(
    target: CommonDataQueryTarget,
    query: ParsedQuery,
    options?: {
      readonly serverWhere?: readonly WhereClause[];
      readonly softDeleted?: SoftDeletedScope;
    },
  ): Promise<ParsedQueryResult>;

  /**
   * Per-nodeId MAX(updated_at) over every stored row (tombstones included) —
   * the responder-side summary the sync exchange reports as its coverage
   * watermark. SQL adapters back this with the denormalized `node_id` column
   * + `(node_id, updated_at)` index so it doesn't scan the table.
   */
  getNodeWatermarks(): Promise<Record<string, HLCTimestamp>>;

  /**
   * Records the peer hasn't seen: `updated_at > peerWatermarks[node_id]` per
   * author, oldest first within each author, capped at `limit`.
   *
   * The delta counterpart to {@link query}, and the one the sync outbound scan
   * uses. `query` reads the table in primary-key order and leaves the caller to
   * discard what the peer already has, which costs O(total rows) every round;
   * this seeks the `(node_id, updated_at)` index per author and costs O(rows
   * owed). See `since-queries.ts` for why it is a loop of per-author seeks.
   *
   * No cursor, deliberately: every row returned is genuinely owed, so a caller
   * that wants more simply asks again after the peer's watermark advances. A
   * cursor would be a second, redundant way to express the same position and
   * could disagree with the watermark.
   *
   * `hasMore` reports that rows were left behind — the signal for whether to
   * run another round, not a pagination token. `truncated` reports *where* they
   * were left behind, per author, which is what lets the caller cut a shipment
   * that is still a contiguous prefix across every stream on the channel. See
   * `sync-engine/src/round-cut.ts`.
   */
  querySince(
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
  ): Promise<SincePage<DataRecord>>;

  /**
   * Records in `scope` that changed since `since`, tombstones included, and
   * the marks the next question starts from. `since` null returns the current
   * marks and no records.
   *
   * The reader's counterpart to {@link querySince}, which serves a sync peer
   * and applies no predicate. See `change-queries.ts`.
   */
  queryChanges(since: ChangeMarks | null, limit: number, scope: ChangeScope): Promise<ChangesPage>;

  /**
   * Store every operation in one transaction, in the order of the list. A
   * reader and a stop see all of them or none.
   *
   * A `putSnapshot` whose guard finds another row undoes the whole batch, and
   * the result says `stored: false`. The caller then reads again, merges again
   * and sends a new batch. An error undoes the whole batch too, and rejects.
   * When the connection ends during the commit, the batch rejects and is stored
   * whole or not at all, so the caller reads again before it repeats.
   *
   * A list and not a callback: all writers of a computer share one SQLite
   * connection, so a transaction that waits for its caller would take in the
   * writes of others.
   *
   * Aurora DSQL changes at most 3,000 rows and 10 MB in one transaction. Its
   * adapter rejects a batch whose operations name more rows before it sends
   * anything. The database itself counts the bytes and rejects the commit.
   */
  batch(operations: readonly BatchOperation[], options?: BatchOptions): Promise<BatchResult>;
  transaction<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T>;

  /**
   * Write (insert-or-replace) the per-category metadata row keyed by
   * `row.recordId`. Caller is responsible for ensuring the corresponding
   * records-table row exists; we do not enforce FK at the DB level (Aurora DSQL
   * doesn't support FKs anyway) but a metadata row without its record is
   * meaningless.
   *
   * `recordType` is the record's own `<category>/<format>` id and a bare
   * category is refused. It picks the table, as it always did, and it is also
   * written into the row's `record_type` column — the grant discriminant every
   * read of the table gates on. A row labelled with the wrong one is readable
   * by the wrong app, which is why a caller holding only a category has to go
   * and read the record's type rather than pass what it has.
   *
   * The value is never taken from `row`: metadata rides the wire as a sync
   * passenger, and a peer supplying this column would be asserting who may read
   * the row. See METADATA_DISCRIMINANT_COLUMN.
   */
  putMetadata(recordType: string, row: MetadataRow): Promise<void>;

  /** Read the per-type metadata row for `recordId`, or null if absent. */
  getMetadata(typeId: string, recordId: StarkeepId): Promise<MetadataRow | null>;

  /**
   * Batched read of per-type metadata rows. Returned map is keyed by recordId
   * and contains only ids that have a metadata row.
   */
  getMetadataByIds(typeId: string, recordIds: StarkeepId[]): Promise<Map<StarkeepId, MetadataRow>>;

  /**
   * Delete the per-type metadata row for `recordId` (no-op if absent).
   *
   * The hard delete, which only the reaper performs now: a record's delete
   * cascade tombstones the row instead, so a restore inside the retention window
   * brings the dimensions and the ThumbHash back with it.
   */
  deleteMetadata(typeId: string, recordId: StarkeepId): Promise<void>;

  /**
   * Stamp `deleted_at` on the per-type metadata row for `recordId` (no-op if
   * absent).
   *
   * The soft counterpart of {@link deleteMetadata}, and what every delete path
   * calls. The row keeps its columns, and `GET /data/metadata/:category` — the
   * one read that cannot see whether its record is gone — filters on the stamp.
   *
   * The clock reading is the deletion's own, so a tombstoned metadata row carries
   * the same moment as the record tombstone it belongs to. Nothing syncs the row
   * independently of its record, so the stamp is a local fact rather than a
   * position in any order.
   */
  tombstoneMetadata(typeId: string, recordId: StarkeepId, hlc: HLCTimestamp): Promise<void>;

  /**
   * Clear `deleted_at` on the per-type metadata row for `recordId` (no-op if
   * absent).
   *
   * What restore calls. A row the reaper already removed cannot be brought back
   * here — an app re-reports it — which is the cost the retention window bounds.
   */
  restoreMetadata(typeId: string, recordId: StarkeepId): Promise<void>;

  // ---- Cross-app record labels -------------------------------------------
  //
  // `appId` is never a parameter the *caller* chooses freely: both data servers
  // pass the authenticated subject. See records/labels.ts in
  // protocol-primitives for the model.

  /**
   * Insert-or-update label rows. Idempotent by primary key
   * `(record_id, app_id, key)`, so a replayed batch is harmless — which is what
   * makes it safe under DSQL's OCC retry with no read-modify-write round trip.
   *
   * Implementations must issue this as **one multi-row statement**, not a loop
   * of single writes: DSQL caps a transaction at 3,000 modified rows and at
   * 10 MB, and the chunking that respects those caps is the caller's job.
   *
   * Must not touch the `common_data.records` row. A label write that bumped
   * `records.updated_at` would re-ship the whole record over the Drive channel
   * and disturb every peer's watermark.
   */
  upsertLabels(labels: LabelUpsert[]): Promise<void>;

  /**
   * Retract labels by stamping `deleted_at`. A tombstone, not a hard delete,
   * so the retraction itself syncs. Scoped by primary key — which contains
   * `app_id` — so an app can only ever retract its own rows.
   *
   * A retraction with no `value` tombstones **every** value of that key on that
   * record; one with a `value` tombstones just that row. See
   * {@link LabelRetraction.value}.
   */
  retractLabels(retractions: LabelRetraction[]): Promise<void>;

  /**
   * Replace the whole value set for `(record, app, key)`: upsert `values`, and
   * tombstone every other value of that key on that record, in one round trip.
   *
   * This is how an app that treats a key as **single-valued** updates it. Since
   * `value` joined the primary key, a plain re-`upsertLabels` no longer
   * overwrites — it adds a second row — so "set the count to 4" written as an
   * upsert silently leaves `count=3` beside it. Nothing in the platform can tell
   * a single-valued key from a set-valued one, so the intent has to travel with
   * the write rather than with the key.
   */
  replaceLabelValues(replacements: LabelValueReplacement[]): Promise<void>;

  /**
   * Forward path: every live label on each of `recordIds`, keyed by record id.
   * A primary-key prefix seek with an IN-list — the same shape
   * `?include=metadata` already uses. Ids with no labels are absent from the
   * map rather than mapping to an empty array.
   */
  getLabelsByRecordIds(recordIds: StarkeepId[]): Promise<Map<StarkeepId, RecordLabel[]>>;

  /**
   * Reverse path: which records a given app labelled with a given key. The
   * query labels exist for.
   *
   * Results come back in the reverse index's own order, `(value, record_id)`,
   * and the cursor encodes that composite rather than a bare record id — see
   * {@link FindByLabelQuery.cursor}.
   *
   * Implemented as a parsed query over `common_data.record_labels` and run through
   * {@link queryCommonData}, so it is the same compiler, the same keyset predicate
   * and the same page token the `/data/labels` route uses. See `label-find.ts`
   * for what that bought and what it cost.
   */
  findByLabel(query: FindByLabelQuery): Promise<FindByLabelResult>;

  /**
   * Tombstone every label on a record, whatever app wrote it. The record-delete
   * cascade: DSQL has no FKs, so this is done in application code.
   * A label with a later change than `hlc` stays live.
   *
   * **Platform operation, not an app write.** It crosses app namespaces, so it
   * must not be reachable from `/data/*` — an app deleting a record it owns is
   * allowed to retract other apps' assertions about that record, but only
   * because the record is going away.
   */
  tombstoneLabelsForRecord(recordId: StarkeepId, hlc: HLCTimestamp): Promise<void>;

  /**
   * Lift the label tombstones one record-delete wrote, and no others.
   *
   * The mirror of {@link tombstoneLabelsForRecord}, for restore. `deletedAt` is
   * the record's own deletion reading, which is also the reading that cascade
   * stamped on every label it touched — so the rows restored are exactly the rows
   * the delete took, and a label an app withdrew before the delete stays
   * withdrawn.
   *
   * A platform operation for the same reason, and with the same restriction.
   */
  restoreLabelsForRecord(
    recordId: StarkeepId,
    deletedAt: HLCTimestamp,
    hlc: HLCTimestamp,
  ): Promise<void>;

  // ---- Label sync ---------------------------------------------------------
  //
  // Labels ride the Drive channel alongside records. These four mirror the
  // record-side `put` / `get` / `query` / `getNodeWatermarks` used by the sync
  // engine, and exist for the same reasons.

  /**
   * Write a label **snapshot** verbatim — including `createdAt` and any
   * `deletedAt` tombstone. The sync apply path's equivalent of `put(record)`.
   *
   * Distinct from `upsertLabels`, which mints a fresh HLC and clears
   * `deletedAt`: that is the *local write* path, and using it here would
   * resurrect a retraction that arrived from a peer.
   *
   * Last-writer-wins is decided in the statement: an existing row is replaced
   * only by a strictly later `updatedAt`. Resolves
   * `true` when the snapshot was written and `false` when a newer row was kept.
   */
  putLabel(label: RecordLabel): Promise<boolean>;

  /**
   * Read one label by primary key, tombstones included — the LWW comparison
   * the apply path makes before overwriting. Returns tombstoned rows, unlike
   * `getLabelsByRecordIds`, because a tombstone is exactly what a later
   * arrival must be compared against.
   */
  getLabel(
    recordId: StarkeepId,
    appId: string,
    key: string,
    value: string,
  ): Promise<RecordLabel | null>;

  /** {@link getLabel} for many labels at once, without an entry for a missing one. */
  getLabels(keys: readonly LabelKey[]): Promise<RecordLabel[]>;

  /**
   * Paginated scan over every label row, tombstones included, for the sync
   * outbound scan. Ordered by primary key with an opaque cursor.
   */
  queryLabels(query: { limit?: number; cursor?: string }): Promise<{
    labels: RecordLabel[];
    nextCursor: string | null;
    hasMore: boolean;
  }>;

  /**
   * Per-nodeId MAX(updated_at) over every label row, tombstones included —
   * the label half of the responder's coverage watermark, which is a union
   * over both tables on the Drive channel.
   */
  getLabelNodeWatermarks(): Promise<Record<string, HLCTimestamp>>;

  /**
   * Row counts per author per time bucket, over records and labels together —
   * the comparison that finds a hole a coverage watermark cannot see, and the
   * count that answers "is my library backed up?".
   *
   * Runs as a `GROUP BY` on the `(node_id, updated_at)` index. Cheap, but not
   * free over a whole table: this is an occasional integrity check, not
   * something to run per sync round. See `digest-queries.ts`.
   */
  bucketDigest(prefixLength?: number): Promise<DigestBucket[]>;

  /** The label half of {@link querySince}, with the same contract. */
  queryLabelsSince(
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
  ): Promise<SincePage<RecordLabel>>;

  // ---- Object availability ------------------------------------------------
  //
  // Keyed by **object storage key**, not record id. Keys are content-addressed,
  // so two records legitimately share one object — and its readability is a
  // property of the object, not of either record. Storing it per record would
  // let two rows disagree about one blob.
  //
  // Rows exist only for objects something has told us about. Absence means the
  // default (`instant`), which is what "maintained, not computed" buys: a
  // listing costs one batched read instead of a HeadObject per record.

  /**
   * Availability for a page of object keys. Keys with no stored row are simply
   * missing from the map; callers apply `DEFAULT_AVAILABILITY`.
   */
  getAvailability(objectStorageKeys: string[]): Promise<Map<string, StoredAvailability>>;

  /**
   * Record what a transition, restore, or reconcile observed. Upsert by key —
   * these arrive out of order (an event and the daily inventory can disagree
   * about a key in flight), so `observedAtMs` is stored and a caller comparing
   * two observations can tell which is newer.
   */
  putAvailability(row: StoredAvailability): Promise<void>;

  /**
   * How much is currently mid-restore: object count and total bytes.
   *
   * Backs the restore rate limit. Counted from live `restoring` rows rather
   * than a separate ledger, so a restart cannot forget what is already in
   * flight and the window closes on its own as restores complete.
   */
  countRestoringObjects(): Promise<{ objectCount: number; bytes: number }>;
}
