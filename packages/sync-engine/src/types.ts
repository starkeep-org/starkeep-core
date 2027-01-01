import type { Uploader } from "./uploader.js";
import type { UploadQueueStore } from "./upload-queue-store.js";
import type {
  StarkeepId,
  HLCClock,
  HLCTimestamp,
  AnyRecord,
  MetadataRow,
  RecordLabel,
} from "@starkeep/protocol-primitives";
import type {
  AppColumnInfo,
  DatabaseAdapter,
  DigestBucket,
  MeasuredPage,
  ObjectStorageAdapter,
  RepairFloors,
  StoredAppRows,
} from "@starkeep/storage-adapter";
import type { BlobCandidate, ResidencyVerdict } from "./residency-policy.js";
import type { StreamTruncation } from "./round-cut.js";

/**
 * The fetch-time residency decision for background work: a sync round, or the
 * acquisition pass. Async because a real implementation reads, on the cloud
 * node, the record's labels. A direct request skips it —
 * see {@link SyncEngine.fetchBlob}.
 */
export type ResidencyDecider = (
  candidate: BlobCandidate,
) => Promise<ResidencyVerdict> | ResidencyVerdict;

/** The decision, and the record of what landed. */
export interface ResidencyHooks {
  decide: ResidencyDecider;
  /**
   * Called after a blob has actually landed locally, not when it was decided
   * on, so the node's record of what it holds describes the disk.
   */
  onLanded?(candidate: BlobCandidate, verdict: ResidencyVerdict): void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Per-table schema info stored in the namespace registry so appliers can UPSERT
// by PK without re-consulting the manifest at apply time.
// ---------------------------------------------------------------------------

/**
 * One declared column of an app-syncable table, as the registry carries it.
 *
 * An alias of `storage-adapter`'s `AppColumnInfo` rather than a second
 * declaration of the same four fields: the query parser and both SQL compilers
 * need this shape and all of them sit at or below `storage-adapter`, so naming
 * it twice would be naming it twice.
 */
export type AppSyncableColumnInfo = AppColumnInfo;

export interface AppSyncableTableInfo {
  readonly name: string;
  readonly pkColumns: string[];
  /**
   * The table's declared columns, protocol-owned ones included.
   *
   * Required. The parser has to check a value against its column before either
   * engine sees it — SQLite's dynamic typing accepts a numeric bound against a
   * text column and Postgres refuses it — so a grammar that cannot type-check
   * its own input is a grammar whose queries mean different things on the two
   * backends. Aggregation makes it unavoidable rather than merely desirable:
   * `sum` and `avg` have to refuse a text column, and there is nothing else to
   * ask.
   *
   * A registry row written before this field existed carries none, and the
   * namespace stores refuse to load one rather than degrading to a second,
   * weaker grammar for it. Reinstalling the app rewrites the row.
   */
  readonly columns: readonly AppSyncableColumnInfo[];
  /**
   * True once this store's table has the column `FIELD_HLCS_COLUMN`. Without
   * the mark, the store records no HLC per field for the table.
   */
  readonly fieldHlcs?: true;
  /**
   * The fields that this store's table gained after it was made, by an update
   * of the app. See `AppRowTable.added` in `storage-adapter`.
   */
  readonly added?: readonly string[];
  /**
   * Who may change an entry of a table that all users of the app keep together,
   * as the manifest's `changeBy` says. A person's own table has none. A string,
   * because a later installer may have stored a rule that this code does not know.
   */
  readonly changeBy?: string;
  /** Set for a shared table of which the browsers of the app's users keep a copy. */
  readonly offline?: true;
  /** Set for a shared table whose entries belong to groups, and missing when they belong to all users. */
  readonly in?: "groups";
  /**
   * Which stored data the cloud's table holds: a random ID, which only the
   * deletion of the app's cloud data changes. A browser ends its copy of other
   * data. Without the field, the ID is `FIRST_DATA_ID`.
   */
  readonly data?: string;
  /**
   * The entries of other shared tables to which an entry belongs: `field` holds
   * the key of an entry in `table`. The cloud deletes this entry with that one.
   */
  readonly belongsTo?: readonly EntryLink[];
  /** The field in which the cloud numbers the entries of each group, or of all users. */
  readonly numberedBy?: string;
  /**
   * The key of each entry is the ID of a file of the group. The cloud removes the
   * file with the entry.
   */
  readonly holdsFiles?: true;
}

/** See `AppSyncableTableInfo.belongsTo`. */
export interface EntryLink {
  readonly table: string;
  readonly field: string;
}

/**
 * Parse a namespace registry row's `tables_json`, refusing an unusable one.
 *
 * A row whose tables carry no `columns` was written by an installer build that
 * predates the field. Loading it anyway would mean a second, weaker grammar:
 * the parser could not check a value against its column, could not tell a real
 * column from a typo, and the write path's type enforcement would silently do
 * nothing. Every one of those is a wrong answer rather than a missing feature,
 * so the row is refused where an operator sees it — at startup, naming the app.
 *
 * Reinstalling the app rewrites the row from the manifest, which is the whole
 * migration.
 */
export function parseAppSyncableTables(appId: string, tablesJson: string): AppSyncableTableInfo[] {
  const tables = JSON.parse(tablesJson) as AppSyncableTableInfo[];
  const untyped = tables.filter((t) => !t.columns || t.columns.length === 0);
  if (untyped.length > 0) {
    throw new Error(
      `App "${appId}" has a namespace registry row with no column types for ` +
        `${untyped.map((t) => `"${t.name}"`).join(", ")}. The row predates typed ` +
        `columns and the query grammar cannot run against it. Reinstall the app to ` +
        `rewrite the registry from its manifest.`,
    );
  }
  return tables;
}

export interface AppSyncableNamespace {
  readonly appId: string;
  readonly tables: AppSyncableTableInfo[];
  readonly filesEnabled: boolean;
  /** Derived from tables — convenience accessor. */
  readonly tableNames: string[];
}

export interface AppSyncableNamespaceStore {
  get(appId: string): AppSyncableNamespace | null;
  list(): AppSyncableNamespace[];
  /**
   * Read the registry again. A store whose entries can grow old while a request
   * runs implements it, because an update of an app can come in between.
   */
  load?(): Promise<void>;
}

// ---------------------------------------------------------------------------
// App-syncable row wire type — the exchange protocol synthesizes these inline
// by scanning updated_at per table and filtering against the caller's
// watermarks.
// ---------------------------------------------------------------------------

export interface AppSyncableRowEntry {
  readonly timestamp: HLCTimestamp;
  readonly appId: string;
  /** Bare table name (no engine prefix on the wire). */
  readonly table: string;
  readonly op: "insert" | "update" | "delete";
  readonly row?: Record<string, unknown>;
  readonly where?: Record<string, unknown>;
  /**
   * The row's value of `FIELD_HLCS_COLUMN`, beside `row` because a peer
   * without the column would refuse a row that names it. Absent when every
   * field changed at the row's `updated_at`.
   */
  readonly fieldHlcs?: string;
}

/**
 * Conditions an app's own write may carry. They never travel on the sync wire:
 * a peer's entry already won LWW where it was written, so the receiving applier
 * has nothing to check it against.
 */
export interface AppSyncableWriteConditions {
  /**
   * Insert only when no row holds the key, counting a deleted row as holding
   * it. Without this, an insert revives a deleted row.
   */
  readonly ifAbsent?: boolean;
  /**
   * Update or delete only when the live row's `updated_at` still equals this
   * serialized HLC. Guards one surface only: a row arriving over sync changes
   * `updated_at` too, and two surfaces never compare against each other.
   */
  readonly ifUpdatedAt?: string;
}

/**
 * Why a write changed nothing.
 *
 * - `live`: a live row holds the key (an `ifAbsent` insert).
 * - `deleted`: only a deleted row holds the key, and the write does not revive
 *   deleted rows: an `ifAbsent` insert, an update or a delete.
 * - `missing`: no row, live or deleted, holds the key.
 * - `stale`: the live row's `updated_at` differs from `ifUpdatedAt`.
 * - `superseded`: the row, live or deleted, carries a stamp at or above the
 *   write's own, so last-writer-wins refused the write.
 */
export type AppSyncableSkipReason = "live" | "deleted" | "missing" | "stale" | "superseded";

/**
 * What one write did. `skipped` is set when a write that carried conditions
 * changed nothing. A sync write that changes nothing reports `changes: 0` alone.
 */
export interface AppSyncableApplyOutcome {
  readonly changes: number;
  readonly skipped?: AppSyncableSkipReason;
  /** The HLC of the row that landed, when a merge gave it another one than the entry's. */
  readonly timestamp?: HLCTimestamp;
}

/** Asks an applier to merge a peer's row with the stored one, field by field. */
export interface AppSyncableMerge {
  /** This node's clock. A merged row is a new change of this node. */
  readonly clock: HLCClock;
  /** What {@link AppSyncableApplier.readStored} answered for the exchange's rows. */
  readonly stored?: StoredAppRows;
}

export interface AppSyncableApplier {
  /**
   * Apply one row write with LWW on `updated_at`.
   *
   * `conditions` marks the write as an app's own write. Only then does the
   * applier classify a write that changed nothing, which costs one extra read.
   * The sync path passes none, because replays that change nothing are normal
   * there and nobody reads the reason.
   *
   * An update or a key-only delete matches live rows only. A delete that
   * arrives over sync carries the whole row and lands either way.
   *
   * With `merge`, a peer's row meets the stored one by `mergeAppRows` instead,
   * where the table has the mark `fieldHlcs`. Every other table keeps LWW.
   */
  apply(
    entry: AppSyncableRowEntry,
    conditions?: AppSyncableWriteConditions,
    merge?: AppSyncableMerge,
  ): Promise<AppSyncableApplyOutcome | void> | AppSyncableApplyOutcome | void;

  /**
   * Read the stored rows that `entries` will meet, for {@link AppSyncableMerge}.
   * A store implements it when one read per row would cost more than one read
   * for all of them. The rows may change before they are used: the applier's
   * write checks that.
   */
  readStored?(entries: readonly AppSyncableRowEntry[]): Promise<StoredAppRows>;
}

/** Page returned by `ScanCapableApplier.scanSince`. */
export interface ScanSincePage {
  readonly rows: AppSyncableRowEntry[];
  /**
   * Whether rows were left behind by the `limit`. Not a pagination token —
   * there is nothing to resume from, because the peer's watermark has not
   * advanced past the leftovers and the next round selects them again from
   * the top. It exists to answer "should we sync again immediately?".
   */
  readonly hasMore: boolean;
  /**
   * How far this table's scan got, per author — the input `round-cut.ts` needs
   * to keep a shipment a contiguous prefix across every table the coverage
   * watermark spans.
   *
   * Absent entry → enumerated completely. `HLCTimestamp` → complete only up to
   * that row. `null` → not read at all, so nothing may ship for that author.
   */
  readonly truncated: StreamTruncation;
}

/**
 * Optional capability that appliers can implement to support exchange
 * synthesis. Returns rows the peer hasn't seen —
 * `updated_at > peerWatermarks[node_id]` per author, oldest first within each
 * author, capped at `limit`.
 *
 * The bound is **per author**, not one global floor. A global floor could only
 * safely be the minimum across authors, which on a node holding writes from
 * several peers at different positions degrades to "scan everything" — the cost
 * this method exists to avoid. Backed by the `(node_id, updated_at)` index that
 * every app-syncable table already carries
 * (`admin-installer/src/local/registry.ts`, `src/dsql-ddl.ts`).
 *
 * No cursor: every row returned is genuinely owed, so a caller wanting more
 * asks again once the peer's watermark advances. See `DatabaseAdapter.querySince`
 * for the same contract on common records.
 */
export interface ScanCapableApplier extends AppSyncableApplier {
  scanSince(
    appId: string,
    table: string,
    peerWatermarks: Watermarks,
    limit: number,
  ): Promise<ScanSincePage>;

  /**
   * The times and sizes of the rows that {@link scanSince} would bring, in the
   * same order and with the same ceilings, without the rows. Stops for an
   * author once its sizes reach `room` bytes. A caller with little memory
   * decides from the sizes what it loads, with {@link readThrough}.
   *
   * A store has both methods or neither. Its sizes are close to what a row
   * takes in an answer, and never exact, so the caller counts the loaded rows.
   */
  measureSince?(
    appId: string,
    table: string,
    peerWatermarks: Watermarks,
    limit: number,
    room: number,
  ): Promise<MeasuredPage>;

  /**
   * The rows above `peerWatermarks` and up to the times of `through`, as
   * {@link scanSince} would ship them. Reads only the authors in `through`, and
   * every row of an author's last time. Throws when a read fails.
   */
  readThrough?(
    appId: string,
    table: string,
    peerWatermarks: Watermarks,
    through: Watermarks,
  ): Promise<AppSyncableRowEntry[]>;

  /**
   * The stored rows with the keys of `entries`, as {@link scanSince} would ship
   * them, where `wanted` takes the pushed row and the time of the stored one. Each
   * table's rows come in the order of `entries`, so that the row that a device
   * offers first gets a place first. A caller that has enough stops reading,
   * because stored rows can be large. `wanted` judges the rows of every table
   * before the first one comes, so such a caller knows which ones are missing.
   * `room` answers how many bytes the caller still takes. A store reads no more
   * rows at once than fit there, and at least one.
   *
   * Every row comes through the same scope as a scan. A key that finds no row
   * there reads as a row that does not exist.
   */
  readRows?(
    entries: readonly AppSyncableRowEntry[],
    wanted: (pushed: AppSyncableRowEntry, stored: HLCTimestamp) => boolean,
    room: () => number,
  ): AsyncIterable<{ readonly pushed: AppSyncableRowEntry; readonly stored: AppSyncableRowEntry }>;

  /**
   * Per-nodeId coverage of one table (tombstones included) — the
   * responder-side summary that feeds `responderWatermarks`. SQLite answers
   * with MAX(updated_at) off the `(node_id, updated_at)` index. DSQL answers
   * from its node watermark table, which holds the highest stamp it ever
   * incorporated and may sit above every row it still holds.
   *
   * A **missing** table returns `{}` — the app is not installed here, it
   * genuinely holds nothing, and an omitted node only causes a re-ship. A table
   * that exists and will not read **throws**, and the two must not be
   * conflated: `scanSince` plans its authors from this map, so a `{}` for an
   * unreadable table becomes a scan that reports "nothing owed, every author
   * complete" — silent loss, one frame above the catch written to prevent it.
   */
  getNodeWatermarks(appId: string, table: string): Promise<Watermarks>;

  /**
   * Bucketed row counts for one table — the app-syncable half of
   * `DatabaseAdapter.bucketDigest`, and the reason a per-app channel can be
   * integrity-checked at all.
   *
   * Without it `verify()` on a per-app channel would compare common-record
   * digests over a channel that never carries common records: divergence that
   * means nothing, and repair floors for rows the channel cannot ship.
   *
   * A **missing** table returns `[]`. A table that exists and will not read
   * **throws**. `[]` is the wire value for "this table holds nothing", and
   * using it for "I could not count it" makes every bucket in the table read as
   * a hole — an undercount locally reports the peer's rows as our own loss and
   * arms a full re-download; an undercount on the responder re-ships the
   * library. Neither is fail-safe, which is why this is the one place in the
   * applier contract that is allowed to fail loudly.
   */
  bucketDigest(appId: string, table: string, prefixLength?: number): Promise<DigestBucket[]>;
}

/**
 * A row read from the framework-owned `_starkeep_sync_records` table.
 * Mirrors the column shape declared in `@starkeep/common-data-api`'s
 * `FILE_RECORDS_COLUMNS` plus the always-appended HLC bookkeeping columns.
 * The sync engine's file-transfer pass derives upload/download decisions
 * from blob presence (`localObjectStorage.has(key)`), not from any stored
 * status — there is no `sync_status` column on this row. See
 * `residency.ts` (`RecordResidency`, `residencyOf`) for the named derived
 * state, and `docs/system-design.md` "Per-record residency" for the rationale.
 */
export interface FileRecordRow {
  readonly id: string;
  readonly object_storage_key: string;
  readonly content_hash: string;
  readonly mime_type: string;
  readonly size_bytes: number;
  readonly original_filename: string | null;
  readonly origin_app_id: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

// ---------------------------------------------------------------------------
// Version-vector exchange protocol — each side maintains a per-channel
// { [nodeId]: HLC } map of "what I've seen per replica" and ships records the
// peer hasn't seen. Conflict resolution is pure HLC LWW on common records.
// ---------------------------------------------------------------------------

export type Watermarks = Record<string /* nodeId */, HLCTimestamp>;

/**
 * A common record on the wire: the row, plus the sender's per-category metadata
 * for it.
 *
 * The metadata is a **passenger**, not a second entity. It has no clock of its
 * own and no stream of its own; it ships with the record and is applied with
 * it. See `metadata-sync.ts` in `@starkeep/storage-adapter` for why that is
 * sound — the short version is that the columns are derived from bytes that
 * cannot change, so two nodes can hold different *amounts* of truth about a
 * record but never conflicting truth.
 *
 * Optional in both directions, and the absence means "no information" rather
 * than "no metadata". A peer on an older build sends no field and applies none,
 * which is exactly the behaviour it has today: `sanitizeExchangeRequest` passes
 * record elements through unvalidated so the extra field survives its parsing,
 * and `recordToRow` whitelists columns so its `put` ignores it rather than
 * failing on an unknown one.
 *
 * Null columns are stripped before sending, so a node that knows only a
 * ThumbHash cannot erase a peer's dimensions.
 */
export type SyncRecordItem = AnyRecord & {
  readonly metadata?: Readonly<MetadataRow>;
};

export interface SyncExchangeRequest {
  /** Caller's view of what it has seen per nodeId. */
  readonly watermarks: Watermarks;
  /** Records the caller believes the peer hasn't seen yet. */
  readonly records?: SyncRecordItem[];
  /**
   * Cross-app record labels the caller believes the peer hasn't seen. Common
   * data, so they ride the **Drive channel** with records under
   * `app-starkeep-drive-role` — no new channel, and a per-app channel
   * (`syncCommonRecords=false`) must drop them inbound exactly as it drops
   * common records.
   *
   * Labels are a second stream on the same channel, applied in merged per-node
   * HLC order with records. That merge is what keeps the coverage watermark
   * honest: it is only valid because holdings stay a contiguous per-node
   * prefix, and with two streams that has to hold *across both*.
   */
  readonly labels?: RecordLabel[];
  /** App-syncable row deltas the caller believes the peer hasn't seen. */
  readonly appSyncableRows?: AppSyncableRowEntry[];
  /**
   * Whether the caller handles the newer version of a pushed row in the answer,
   * although the version lies at or below the caller's own position. A caller
   * from before this field syncs up to its round cap when it cannot store such a
   * version, so the responder returns none without the field.
   */
  readonly takesWinningVersions?: boolean;
  /** Max items the responder should ship in this round. */
  readonly limit?: number;
  /**
   * The requester's byte budget for files. Rows travel ahead of their files, so
   * a responder charges no row against it, and rows have a limit of their own
   * (`answer-size.ts`). The requester's download pass budgets the files itself.
   * Kept on the wire so the cloud's per-exchange log line records what the
   * requester asked for.
   */
  readonly maxBytes?: number;
  /**
   * Ask the responder to include its bucketed row counts in the reply.
   *
   * The integrity check the coverage watermark cannot perform: a peer that
   * loses a row from the *middle* of an author's range keeps the same
   * `MAX(updated_at)`, so its watermark is unchanged and the sender never
   * learns. Comparing per-bucket counts finds it. See `digest-queries.ts`.
   *
   * Opt-in and occasional. It is a `GROUP BY` over the whole index — cheap, but
   * far too expensive to run every round, and it answers a question that only
   * changes when something has gone wrong.
   */
  readonly requestDigest?: boolean;
  /**
   * Bucket width, as a count of leading `updated_at` hex digits.
   *
   * On the wire rather than assumed on both sides, because two peers bucketing
   * at different widths would find *every* bucket disagreeing — a whole-library
   * "repair" reported as catastrophic divergence — and nothing in the exchange
   * would reveal why. The responder echoes back what it actually used
   * ({@link SyncExchangeResponse.digestPrefixLength}) so the requester can
   * refuse to compare rather than compare wrongly.
   */
  readonly digestPrefixLength?: number;
}

export interface SyncExchangeResponse {
  /**
   * Records the caller hasn't seen (`updated_at > callerWatermarks[nodeId]`).
   * With {@link SyncExchangeRequest.takesWinningVersions}, the three lists also
   * hold the newer versions of pushed rows, at or below that position.
   */
  readonly records: SyncRecordItem[];
  /** Labels the caller hasn't seen, by the same per-nodeId delta rule. */
  readonly labels: RecordLabel[];
  /** Same delta logic per app table. */
  readonly appSyncableRows: AppSyncableRowEntry[];
  /**
   * The app tables, as `<appId>.<table>`, that the responder merges field by
   * field. The caller merges a row of this response only when its table is
   * named here, and otherwise keeps the later whole row. With a responder that
   * keeps whole rows, a caller that merged would send rows back without an end.
   *
   * Absent from a responder without the merge. The caller stores nothing about
   * it, because a cloud can go back to an older version.
   */
  readonly mergedTables?: readonly string[];
  /**
   * The responder's **coverage watermark** per nodeId, computed over its full
   * channel state *after* applying this request's inbound payload.
   *
   * Coverage semantics, not "live MAX": `responderWatermarks[n] = h` asserts
   * "I have durably incorporated everything from node `n` up to `h`; anything
   * at-or-below `h` that I don't hold, I chose to discard." SQLite reports the
   * per-node MAX(updated_at) over its rows. DSQL reports the highest stamp it
   * ever incorporated, from a watermark table every write raises
   * (`storage-aurora-dsql/src/node-watermarks.ts`), so an author whose rows
   * were all superseded keeps its value. Both are coverage. Callers must treat
   * the value as coverage, so a future GC can fold a persisted compaction
   * floor into it (raising the floor before deleting) without a protocol
   * change.
   *
   * The caller replaces (not merges) its `peerWatermarks` with this map.
   * Replacement is what lets the watermark move *down* when the responder
   * genuinely holds less (wipe, redeploy, failed apply), forcing a re-ship.
   * Valid as a summary only because holdings stay a contiguous per-node
   * prefix — both sides apply per node in HLC order and stop on failure.
   *
   * The value can lie below the coverage: when the newer version of a pushed
   * row found no place in this answer, it stops just below that row, so the
   * caller pushes the row again.
   *
   * On the Drive channel this is a **union over both tables**: records and
   * labels. The contiguous-prefix claim therefore has to hold across two
   * streams, which is why they are merged into one per-node HLC order and a
   * failure halts the whole node rather than just its own stream. Getting
   * that wrong doesn't corrupt data — LWW is idempotent and a re-ship is
   * harmless — but it can make a watermark overstate coverage and silently
   * drop a label.
   *
   * ## Rows, never bytes
   *
   * **This is coverage over *rows*. It says nothing about whether the responder
   * holds a record's blob.** The two came apart when residency landed: a node
   * that declines a blob (`Elided`) applies the row and advances its watermark
   * *precisely because* it decided not to want the bytes, so a node answering an
   * exchange can honestly report coverage over records whose blobs it does not
   * have.
   *
   * That is harmless while only the cloud responds — nothing pulls from a
   * handset — and it is the one place the "every node is just a peer" symmetry
   * is not true today. It must not be allowed to leak: concluding "the photo is
   * safe on that node" from a watermark would be wrong the first time a node
   * with a sync-down ceiling answers a pull.
   *
   * `durability.ts` states the same rule from the consuming side and refuses to
   * accept a watermark as evidence of a blob anywhere in "Free up space" —
   * the path where being wrong destroys data. This is the reporting side of
   * that rule. Blob presence is a **per-object** fact: ask
   * `assessDurability` for proof, or `common_data_object_availability` for what a
   * node can currently serve. Never a timestamp.
   */
  readonly responderWatermarks: Watermarks;
  /**
   * The responder's **bytes watermark** per nodeId, after applying this
   * request: every file the responder wants, from rows by that author up to
   * here, is in the responder's storage. A file the responder declines
   * (`starkeep/no-cloud` on the cloud) counts as held, and so does a row with
   * no file. Never above the responder's coverage of rows, so it is above
   * {@link responderWatermarks} only where that stops below a pushed row.
   *
   * The requester uses it twice. Pushing, it uploads the files of its own rows
   * above this point, because the responder says it lacks them. Pulling, it
   * expects a download at or below this point to succeed, and treats a failure
   * above it as "not uploaded yet" rather than as a fault.
   *
   * Rows travel ahead of their files because of this field. Before it existed
   * the only way a sender could remember an owed upload was to hold the row
   * back until the upload succeeded, since the coverage map above says nothing
   * about files and the sender's scan starts above it.
   *
   * Absent from a responder too old to track files. A requester then refuses to
   * push: see {@link SyncStateStore.getPeerByteWatermarks}.
   */
  readonly responderByteWatermarks?: Watermarks;
  /**
   * Whether {@link responderWatermarks} is the responder's whole coverage, or a
   * lower bound because some scope of it would not read.
   *
   * **Absent means true**, which is what every responder too old to send it
   * means and what the field defaulted to before it existed.
   *
   * ## Why an omission needed a word for itself
   *
   * The map is a union over the responder's own tables, and a per-table query
   * that throws omits that table's authors. Omission is indistinguishable from
   * "I hold nothing from node N" — and those two facts want opposite handling.
   * The first is the case `responderWatermarks`' replace-not-merge rule exists
   * to serve: it is how peer-side loss triggers a re-ship. The second is "I
   * could not look", which under this codebase's own rule must not lower
   * anything.
   *
   * With no way to distinguish them, a single unreadable table on the responder
   * made the requester re-scan that author's history from the floor — every
   * tick, forever, with `progressed` true, `complete: true`, and the supervisor
   * resetting its backoff on the "success". The trigger is durable rather than
   * transient (a per-app grant denying one table, schema drift after an app
   * update), so it does not resolve on its own.
   *
   * A requester seeing `false` merges **upward** — `max(prior, reported)` per
   * node — instead of replacing. Raising on a partial report is safe in a way
   * lowering is not: an omitted table can only understate the union, never
   * invent coverage.
   *
   * A single boolean rather than per-node or per-scope detail is deliberate. The
   * watermarks are already a union across scopes, so a gap in one scope cannot
   * be attributed to particular nodes; if any scope failed, the whole map is a
   * lower bound. {@link coverageDetail} carries the scope names for logging, and
   * nothing branches on it.
   */
  readonly coverageComplete?: boolean;
  /** Human-readable note naming the scopes that would not read. Never parsed. */
  readonly coverageDetail?: string;
  readonly hasMore: boolean;
  /**
   * Authors (nodeIds) whose inbound run the responder **stopped applying**
   * part-way through this round — a row that would not apply, a namespace it
   * does not have. Absent or empty means nothing was dropped.
   *
   * On the wire because the requester cannot infer it. The responder already
   * halts an author on its first failed apply and skips the rest of that
   * author's items, which is correct; the *watermark* half of that reaches the
   * requester (coverage stays behind the row, so it re-ships) but the *report*
   * half did not. Without this field a round the peer discarded entirely is
   * indistinguishable from one that landed perfectly: `blocked` is computed
   * from the requester's own failures, so `sync()` returned
   * `complete: true` — a "backup finished" for a peer whose schema is behind or
   * whose grant was never made — and a repair floor retired against a round
   * that filled nothing.
   *
   * Optional so a responder too old to send it still works; absent reads as
   * "nothing halted", which is the pre-existing behaviour and no worse than it.
   */
  readonly haltedAuthors?: readonly string[];
  /**
   * Per-author, per-time-bucket row counts over the responder's whole channel
   * state. Present only when the request set `requestDigest`, and absent from a
   * responder too old to know the field — which reads as "no check performed",
   * never as "no divergence".
   */
  readonly digest?: DigestBucket[];
  /**
   * The bucket width the responder actually used. Absent from a responder too
   * old to know the field; a value that differs from what was asked for means
   * the two digests are not comparable and must not be compared.
   */
  readonly digestPrefixLength?: number;
  /**
   * What the responder actually counted: one sorted scope name per data plane
   * folded into {@link digest} — `"common-data"` for the Drive channel's records and
   * labels, `"<appId>.<table>"` for each app-syncable table.
   *
   * On the wire for the same reason the prefix length is. Both sides build the
   * digest by walking *their own* namespace store, so an app upgraded on one
   * end and not the other has each side summing a different set of tables into
   * the same buckets. Every bucket then disagrees in both directions and
   * `verify()` reports catastrophic divergence over a schema difference. The
   * requester compares this against its own scope list and refuses to compare
   * on a mismatch. Absent from a responder too old to know the field, which
   * skips the check rather than failing it.
   */
  readonly digestScopes?: readonly string[];
}

/**
 * The scope name for the Drive channel's common records and labels in
 * {@link SyncExchangeResponse.digestScopes}. App-syncable tables name
 * themselves `"<appId>.<table>"`, which cannot collide with this.
 */
export const COMMON_DATA_DIGEST_SCOPE = "common-data";

/**
 * How {@link SyncExchangeResponse.digestScopes} and
 * {@link SyncExchangeResponse.mergedTables} name an app's table.
 */
export function appTableScope(appId: string, table: string): string {
  return `${appId}.${table}`;
}

export interface SyncTransport {
  exchange(request: SyncExchangeRequest): Promise<SyncExchangeResponse>;
}

/**
 * Where a responder keeps its own bytes watermark between exchanges — see
 * {@link SyncExchangeResponse.responderWatermarks}' sibling,
 * {@link SyncExchangeResponse.responderByteWatermarks}.
 *
 * Stored rather than recomputed because recomputing means checking every file
 * an author ever wrote, on every exchange. Stored on the **responder** because
 * whether a file is in a node's storage is that node's fact, not the sender's
 * belief about it. One store per channel.
 *
 * `load` throwing means the responder cannot say which files it holds. The
 * responder then omits its bytes watermark, and requesters stop pushing rather
 * than send rows whose uploads nothing would remember.
 */
export interface ByteCoverageStore {
  load(): Promise<Watermarks>;
  save(watermarks: Watermarks): Promise<void>;
}

export interface FileSyncManifest {
  readonly fileHash: string;
  readonly objectStorageKey: string;
  readonly sizeBytes: number;
  readonly mimeType?: string;
}

/**
 * What one file transfer did: sent the bytes, found them already at the
 * destination, or failed. The source lacking the file is a failure.
 */
export type TransferOutcome = "transferred" | "present" | "failed";

export interface FileSyncEngine {
  /** True if a transferFile for this key is currently running in this process. */
  isTransferInFlight(key: string): boolean;
  /**
   * Resolve true on a successful transfer (or if the source key is now present
   * at the destination). Resolves false if the source file doesn't exist.
   *
   * A call for a key already being transferred **joins** that transfer and
   * resolves with its outcome, rather than answering false. Answering false was
   * indistinguishable from a failure, so a user opening a photo whose bytes a
   * sync round happened to be moving was told the fetch had failed.
   */
  transferFile(
    manifest: FileSyncManifest,
    source: ObjectStorageAdapter,
    destination: ObjectStorageAdapter,
  ): Promise<boolean>;
  /**
   * {@link transferFile}, telling a transfer that sent bytes apart from one
   * that found them already at the destination.
   *
   * A sync round needs the difference to judge progress. Re-offering a file the
   * peer already holds succeeds every round, and counting that as progress
   * would keep a round loop running while nothing moves.
   */
  transferFileOutcome(
    manifest: FileSyncManifest,
    source: ObjectStorageAdapter,
    destination: ObjectStorageAdapter,
  ): Promise<TransferOutcome>;
  /**
   * Fetch a blob this node previously declined.
   *
   * This exists because eliding **advances the watermark**: the peer will not
   * re-ship the record, so nothing in a sync round will ever bring those bytes
   * down again. Without an explicit path, a file above the ceiling could never
   * be opened.
   *
   * Deliberately bypasses `decideResidency` — it is the answer to a direct
   * request ("the user opened this photo"), not a policy question.
   */
  fetchBlobOnDemand(
    manifest: FileSyncManifest,
    source: ObjectStorageAdapter,
    destination: ObjectStorageAdapter,
  ): Promise<boolean>;
}

export type ChangeEventType =
  | "remote-update-available"
  | "local-data-synced"
  | "local-change-recorded";

export interface ChangeEvent {
  readonly eventType: ChangeEventType;
  readonly recordIds: StarkeepId[];
  readonly timestamp: HLCTimestamp;
  /**
   * For `local-change-recorded`: the appId whose sync channel owns this write.
   * Set when an app-specific data write happens (the calling app); left unset
   * for common-record writes (those are owned by the always-on Drive channel
   * by Shape-A convention, which is a deployment fact the SDK doesn't name).
   * The sync supervisor uses this to nudge only the affected engine.
   */
  readonly originAppId?: string;
}

export type ChangeListener = (event: ChangeEvent) => void;

export interface ChangeNotifier {
  subscribe(listener: ChangeListener): () => void;
  emit(event: ChangeEvent): void;
}

export interface SyncStateStore {
  /** Caller's "what I've seen per nodeId" — advanced by records actually applied from peers. */
  getWatermarks(): Promise<Watermarks>;
  setWatermarks(watermarks: Watermarks): Promise<void>;

  /**
   * The peer's coverage watermarks as reported in `responderWatermarks` on
   * the previous exchange — authoritative, replaced wholesale each round
   * (never merged with local optimism). Used by the caller to compute
   * outbound deltas without an extra round-trip. Defaults to {} on first
   * exchange, which ships everything.
   */
  getPeerWatermarks(): Promise<Watermarks>;
  setPeerWatermarks(watermarks: Watermarks): Promise<void>;

  /**
   * Per-author floors a repair has asked the outbound scan to drop to.
   *
   * Separate from `peerWatermarks` because that map is replaced wholesale by
   * the peer's own report every round, so a local correction to it would be
   * overwritten immediately — by design. Keeping repair as its own map lets the
   * scan take `min(peerWatermarks, repairFloors)` and re-ship a range with no
   * second code path and no branch through the scan itself.
   *
   * Cleared per author once a **pushing** round has drained the outbound side,
   * or passed the end that the repair names, and the peer has not halted that
   * author's shipment part-way. Not on the peer's coverage watermark, which
   * sits *above* the floor by construction and so reads "already covered" from
   * the first round. The files of the range are the uploader's work and hold no
   * floor. Also cleared when the peer refuses the repair in three syncs in a
   * row, which the entry counts.
   */
  getRepairFloors(): Promise<RepairFloors>;
  setRepairFloors(floors: RepairFloors): Promise<void>;

  /**
   * The inbound mirror of {@link getRepairFloors}: per-author floors applied to
   * what this node **advertises** as its own coverage.
   *
   * A hole on our own side is invisible to everything else in the protocol. Our
   * watermark is `MAX(updated_at)`, so losing a row from the middle of a range
   * does not move it, and the peer goes on believing we hold that row. The only
   * lever is the number we advertise: the responder ships what sits above it, so
   * advertising less makes the peer re-ship into the hole.
   *
   * Separate from `watermarks` for exactly the reason the outbound floors are
   * separate from `peerWatermarks` — that map is recomputed from what lands
   * every round and would swallow the correction immediately.
   */
  getInboundFloors(): Promise<RepairFloors>;
  setInboundFloors(floors: RepairFloors): Promise<void>;

  /**
   * This node's **bytes watermark**: per author, every file this node wants,
   * from rows by that author up to here, is in this node's storage. A file the
   * node declines counts as done, and so does a row with no file.
   *
   * The sibling of {@link getWatermarks}, which now covers rows only. The two
   * used to be one number, advanced past a row only once its file had landed,
   * so a row waited for every earlier file from its author. Split, a row lands
   * and shows at once and the file follows.
   *
   * `null` until the first write. The engine then starts from
   * {@link getWatermarks}, which is a valid bytes watermark: before the split,
   * that map advanced only past files that had landed or been declined.
   */
  getByteWatermarks(): Promise<Watermarks | null>;
  setByteWatermarks(watermarks: Watermarks): Promise<void>;

  /**
   * The peer's bytes watermark, as reported in
   * {@link SyncExchangeResponse.responderByteWatermarks} on the previous
   * exchange. Replaced wholesale each round, like {@link getPeerWatermarks}.
   *
   * `null` until a peer has reported one. A pushing round treats `null` as "the
   * peer may not track files at all" and asks before shipping: rows sent ahead
   * of their files to a peer that cannot say which files it lacks would leave
   * those uploads owed with nothing anywhere remembering them.
   */
  getPeerByteWatermarks(): Promise<Watermarks | null>;
  setPeerByteWatermarks(watermarks: Watermarks): Promise<void>;

  /**
   * What this channel remembers of its own checks, as text, or null. The engine
   * writes and reads the text (`check-schedule.ts`), so a damaged one is the
   * engine's to judge. A store without the two methods gets no check of its own.
   */
  getCheckRecord?(): Promise<string | null>;
  /**
   * Replaces the record `before` by `after` in one step. False, and no change,
   * when the store holds another record than `before` by now. A second process on
   * the same database can have started the same check.
   */
  replaceCheckRecord?(before: string | null, after: string): Promise<boolean>;

  getHlcClockState(): Promise<{ wallTime: number; counter: number } | null>;
  setHlcClockState(state: { wallTime: number; counter: number }): Promise<void>;
}

export interface ExchangeResult {
  readonly applied: number;
  /**
   * Files this round's download pass fetched, and their bytes. A file found
   * already here does not count, nor does a declined one, which counts under
   * {@link elided}, nor a failed one.
   */
  readonly landed: number;
  readonly landedBytes: number;
  readonly shipped: number;
  /**
   * Download work remains that another round can do: the download pass left
   * files for the byte budget. Uploads never count: they run in
   * {@link SyncEngine.uploader}, beside the round.
   *
   * A file that only another node holds does not count. Nothing this node can
   * do moves it, so counting it would keep `sync()` looping on nothing.
   */
  readonly bytesHasMore: boolean;
  /**
   * The **responder** had more to send us than fit in this round.
   *
   * Strictly an inbound signal — it says nothing about whether *we* still have
   * things to push. A caller looping until sync is complete needs
   * {@link outboundHasMore} too; using this alone leaves a first upload of a
   * large library requiring one round per page forever, because the responder
   * has nothing to send and reports false the whole time.
   */
  readonly hasMore: boolean;
  /**
   * **We** had more to send than fit in this round — a candidate scan hit the
   * round's cap.
   *
   * The push-side counterpart to {@link hasMore}, and the reason `shipped` is
   * not a usable substitute: `shipped` counts records and app rows but not
   * labels, while the cap covers all three, so a round full of labels reports a
   * `shipped` well under the cap with plenty still owed.
   */
  readonly outboundHasMore: boolean;
  /**
   * Something this round selected could not be moved: a row that would not
   * apply, a file that would not download, a shipment the peer discarded
   * part-way (`haltedAuthors`), an author this node has stopped pushing, or a
   * push withheld from a peer that reports no bytes watermark.
   *
   * **A failed download does not hold back rows.** A round applies every row
   * it receives before it downloads any file, and a file that fails holds only
   * the bytes watermark, so its row and every later row still apply. A caller
   * that needs the rows alone reads {@link hasMore}: false means the responder
   * sent every row it had. Only a row that would not apply leaves one out, and
   * this flag cannot tell that case from a failed download.
   *
   * Distinct from both `hasMore` fields, which describe **scans**. A round can
   * scan a backlog that fits the budget, select it, fail to move part of it,
   * and report `hasMore: false, outboundHasMore: false` — the two predictions
   * are about what is owed, and this is an observation about what happened.
   * `sync()` needs all three: a drained scan with a blocked round is not a
   * completed sync.
   */
  readonly blocked: boolean;
  /**
   * This round changed something that outlives it — a row applied or shipped, a
   * blob declined, or any persisted position moved.
   *
   * The loop's termination signal, and it has to be an observation rather than
   * a count. A repair round re-receives rows the peer already holds, applies
   * none of them (they are LWW no-ops) and still makes real progress by
   * advancing its floor; judged on item counts it looks idle and the repair
   * gets abandoned one roundful in. False here means the next request would be
   * byte-identical, so running it again cannot help.
   */
  readonly progressed: boolean;
  /**
   * Inbound items whose metadata landed and whose blob was **deliberately not
   * fetched**. Counted separately from `applied` because a declined blob is a
   * legitimate terminal state, not a partial success and not a failure — and
   * because a node that is quietly declining everything looks identical to a
   * healthy one if this number isn't surfaced.
   */
  readonly elided: number;
  /**
   * The peer could not report its own coverage for some scope this round, so
   * {@link SyncExchangeResponse.responderWatermarks} was a lower bound and was
   * merged upward rather than replacing the map.
   *
   * Surfaced this far up because the alternative was a `console.warn` on the
   * *responder*, which in the deployment that matters is a Lambda writing to
   * CloudWatch — somewhere no user and no local node will ever see it. "The
   * cloud cannot report its own coverage" is a degraded state someone should be
   * able to read off the node's status, not a line in a log nobody reads.
   */
  readonly peerCoverageDegraded?: string;
  /**
   * Authors whose rows stay here after this round, because the peer's position
   * for them did not move: over several syncs, or over two shipments of
   * this sync. The rows are not lost, and the round moved everything else.
   *
   * It says which author, so the condition is diagnosable rather than merely
   * quiet. A host reads it from a sync's last round.
   */
  readonly refusedAuthors?: readonly string[];
}

export interface SyncEngine {
  /**
   * One version-vector exchange round with the peer:
   *   1. Read own + last-reported peer watermarks, rows and bytes. Before the
   *      first push to a peer, ask it (with a row-less exchange) whether it
   *      reports a bytes watermark; push nothing to a peer that does not.
   *   2. Ship every row the peer has not seen, ahead of its file.
   *   3. Apply every inbound row and announce the new ones. The rows watermark
   *      advances past every row that applied.
   *   4. Download pass: fetch the files this node wants and lacks, from its
   *      own rows above its bytes watermark, announcing them as they land.
   *      A failed download holds only the bytes watermark.
   *   5. Persist watermarks: own rows and bytes advance over what landed; the
   *      peer's are **replaced** with its own reports — not local optimism —
   *      so peer-side loss (wipe, redeploy, failed apply) is detected and
   *      re-shipped.
   *   6. Hand the saved watermarks to {@link uploader}, which reconciles its
   *      queue against them in the background. Uploads are not part of a round.
   */
  exchange(options?: ExchangeOptions): Promise<ExchangeResult>;

  /**
   * Run rounds until both directions are drained.
   *
   * **Pulls before it pushes**: round 0 ships nothing, so every later round
   * decides what to send against a `peerWatermarks` map at most one round old.
   * That is what makes a stale cache — the state left behind by a round whose
   * response was lost — cost one small request instead of a whole redundant
   * re-ship. Round 0 is not overhead: it still carries our watermarks and takes
   * delivery of everything the peer holds for us, which is the entire inbound
   * half of the sync.
   *
   * Abandoning mid-loop is free. Each round persists its own watermarks, so a
   * process killed between rounds resumes from where it stopped; there is no
   * partial state to clean up and nothing to resume *from* beyond the
   * watermarks already on disk.
   */
  sync(options?: SyncOptions): Promise<SyncResult>;

  /**
   * Compare row counts with the peer, and arm a repair for anything it is
   * missing.
   *
   * The check the sync protocol cannot make on its own. The contiguous-prefix
   * rule stops a *sender* from ever leaving a gap below its watermark; nothing
   * stops a *receiver* from developing one. A peer that loses a row from the
   * middle of an author's range keeps the same `MAX(updated_at)`, so its
   * coverage report is unchanged and no number of sync rounds will ever offer
   * that row again.
   *
   * Arms rather than repairs: divergence is recorded as per-author floors that
   * lower the bound the ordinary outbound scan already takes, so the next
   * {@link sync} does the re-shipping through the path that is already tested.
   * LWW makes everything the peer still holds a no-op.
   *
   * Occasional, not per-round — a `GROUP BY` over the whole index on both
   * sides. With {@link SyncEngineOptions.selfCheck}, {@link sync} runs the same
   * comparison on a slow schedule.
   */
  verify(): Promise<VerifyResult>;

  /**
   * {@link verify} for a person who waits for the answer.
   *
   * A check judges only when no change is on its way, and a sync clears the way.
   * So this makes up to five tries with a sync between two of them, and stops
   * after a sync that was cut short. When every sync finished and no try
   * settled, somebody keeps writing: {@link VerifyResult.settled} is false and
   * both pending numbers are zero.
   *
   * A row that three separate tries did not bring across stands still. After a
   * sync of its own, this judges beside such rows, and counts them as missing.
   * {@link verify} never does, because it cannot know whether the cause is over.
   *
   * The options go to the syncs. Like {@link sync}, this needs the engine for
   * itself.
   */
  checkNow(options?: SyncOptions): Promise<CheckNowResult>;

  /**
   * The changes of the peer that this node failed to store in three tries at
   * least a minute apart.
   *
   * For each writer, the first change that fails, because the writer's position
   * stays below it, and beside it a lost change that did not come back. A change
   * leaves the list once it is stored or once a newer version replaces it. In
   * memory only, so a restart counts the tries again.
   */
  unstoredChanges(): readonly UnstoredChange[];

  /**
   * Pull a blob this node previously declined, on request.
   *
   * The reversal half of eliding, and the reason eliding is safe at all. An
   * elided record **advances the watermark** — that is what makes it a terminal
   * state rather than a permanent retry — so the peer will never offer those
   * bytes again and no sync round can bring them back. Without this, a file
   * above the ceiling could never be opened.
   *
   * On the engine rather than on `FileSyncEngine` for two reasons. It saves
   * every caller from re-deriving which storage is local and which is remote,
   * which is a thing to get backwards exactly once. And it shares the engine's
   * own in-flight table, so a fetch for a key a round is currently transferring
   * joins that transfer instead of racing it.
   *
   * Deliberately bypasses the residency decision: this is the answer to a direct
   * request ("the user opened this photo"), not a policy question. The node
   * still records the arrival, so it knows what it holds.
   */
  fetchBlob(manifest: FileSyncManifest, candidate?: BlobCandidate): Promise<boolean>;

  /**
   * Push a blob this node holds to the cloud, on request.
   *
   * The repair action for bytes the cloud has lost. Availability already reports
   * `absent` and reads and restores already answer 409, so the loss is *visible* —
   * and nothing re-pushed it, because a round only ships a record whose clock has
   * moved and this record's has not. So a node still holding the file had no way to
   * put it back.
   *
   * Deliberately not subject to any policy, for the same reason as {@link fetchBlob}:
   * the person asked. Idempotent, because `transferFile` short-circuits when the
   * destination already holds the key, so a repair run twice costs one HEAD.
   *
   * Nothing records an arrival here — the bytes did not arrive, they left — so the
   * resident set is untouched. It already knows this node holds them.
   */
  pushBlob(manifest: FileSyncManifest): Promise<boolean>;

  /**
   * Pull a blob the acquisition queue says this node wants — speculatively, and
   * **subject to the policy**.
   *
   * The other half of {@link fetchBlob}, and deliberately a separate method
   * rather than a flag on it. `fetchBlob` answers a direct request ("the user
   * opened this photo") and bypasses the residency decision on purpose; this
   * answers a background pass working through a queue, and the decision is
   * exactly what it must respect — a pass that ignored the ceiling would fetch
   * every original back onto the node.
   *
   * Passing the difference as a boolean would put those two authorities on the
   * same call, which is the mistake `file-sync-engine.ts` already names: the
   * right to override a policy is named at the call site, never handed over as
   * an argument.
   *
   * Three outcomes:
   *   - `"landed"`   — the bytes are here.
   *   - `"declined"` — the policy said no, and the verdict's reason rides on
   *     {@link AcquireResult.reason}. The queue drops the row.
   *   - `"failed"`   — wanted, and did not arrive. The queue row stays and the
   *     next tick retries; this is the retry path a watermark that has already
   *     advanced cannot provide.
   */
  acquireBlob(manifest: FileSyncManifest, candidate: BlobCandidate): Promise<AcquireResult>;

  readonly changeNotifier: ChangeNotifier;
  /**
   * Uploads, beside the round: a persistent queue drained continuously, small
   * stand-ins first. The round never waits for it, and it takes no lock. See
   * `uploader.ts`.
   */
  readonly uploader: Uploader;
}

/** What {@link SyncEngine.acquireBlob} did, and why. */
export interface AcquireResult {
  readonly outcome: "landed" | "declined" | "failed";
  /**
   * The verdict's reason when the policy declined.
   *
   * Null on `landed` and on `failed` — a transfer that did not happen has no
   * policy reason attached, and inventing one would let a network fault read as
   * a decision.
   */
  readonly reason: ResidencyVerdict["reason"] | null;
}

/**
 * Why a change did not store. `app-too-old` means that the installed version of
 * the app declares no such table or field. `other` covers every cause that this
 * node cannot tell apart, and only the error message says more.
 */
export type UnstoredCause = "app-too-old" | "disk-full" | "other";

/** A change of the peer that this node could not store. */
export interface UnstoredChange {
  /** When the change was made, and by which node. */
  readonly at: HLCTimestamp;
  readonly change:
    | {
        readonly kind: "record";
        readonly recordId: StarkeepId;
        readonly fileName: string | null;
        readonly type: string;
      }
    | { readonly kind: "label"; readonly recordId: StarkeepId; readonly key: string }
    | {
        readonly kind: "appRow";
        readonly appId: string;
        readonly table: string;
        /** The row's primary key, or its `id` in a table that this node does not know. */
        readonly rowId: string;
        /** Set for a file of the app. */
        readonly fileName: string | null;
      };
  readonly cause: UnstoredCause;
  /** The error message as this node got it. */
  readonly error: string;
  /** Whether this node lacks newer changes of the same writer because of this one. */
  readonly holdsBack: boolean;
}

export interface VerifyResult {
  /**
   * False when the peer does not implement the digest. Distinguished from a
   * clean result on purpose: a peer that cannot answer is not a peer that
   * agrees, and reporting zero divergence for it would read as "verified".
   */
  readonly supported: boolean;
  /**
   * True when no side owed the other a row after both had counted.
   *
   * The counts of the two sides then describe one state, and the check judged
   * them. False means that a change was on its way: the check named no loss and
   * armed no repair, and a later try may say more. Also false when
   * {@link supported} is.
   */
  readonly settled: boolean;
  /**
   * Rows held locally and by the peer, over this channel.
   *
   * The pair that answers "is my library backed up?" — which a coverage
   * watermark cannot, because it is a timestamp per author and not a count.
   * Counts rows, so it includes tombstones and labels; it is an integrity
   * comparison between two nodes, not a user-facing photo count.
   */
  readonly localRows: number;
  readonly peerRows: number;
  /**
   * How many rows **the peer** lacks *although we owe it nothing* — the repair
   * trigger, and the answer to "did the other end lose something?".
   *
   * The sum over the buckets where the peer holds fewer rows than we do. A lost
   * edit that moved its row to another bucket counts here for the bucket that
   * lacks the row, and in {@link missingLocally} for the bucket that the row
   * left.
   *
   * Zero unless the check {@link settled}, because a row that is on its way is
   * indistinguishable from a lost one — see {@link pendingUpload}.
   */
  readonly missingAtPeer: number;
  /**
   * How many rows **we** lack *although the peer owes us nothing* — the answer
   * to "is my library whole?", which is a different question and needs a
   * different comparison.
   *
   * Reusing {@link missingAtPeer} for it reports "clean" to a node that is
   * itself missing rows, which is the case a person most wants to know about.
   * A non-zero value arms the inbound repair; the next sync pulls the gap.
   *
   * Zero unless the check {@link settled} — see {@link pendingDownload}.
   */
  readonly missingLocally: number;
  /**
   * The same two comparisons when the check did **not** settle: rows the peer
   * is behind on ({@link pendingUpload}) or we are behind on
   * ({@link pendingDownload}), each zero unless a row was owed in that
   * direction.
   *
   * Counting these as losses is the mistake this pair exists to prevent. A phone
   * mid-first-sync or a laptop back from a week offline disagrees in every
   * bucket of its backlog, and a check run then would otherwise read as loss
   * across the whole library — and arm a repair that re-requests a backlog the
   * ordinary round was already going to deliver. "Still to download" and
   * "missing" are different sentences and this is where they part.
   *
   * An edit on its way also counts here, and can count in both. So
   * {@link SyncEngine.checkNow} drops the two numbers once its syncs have
   * shown that no queue is left.
   */
  readonly pendingUpload: number;
  readonly pendingDownload: number;
  /**
   * Files this node holds that the peer is still owed: rows above the peer's
   * bytes watermark that name a file here, less those marked
   * `starkeep/no-cloud`.
   *
   * Rows travel ahead of their files, so equal row counts no longer mean the
   * peer holds the library. "Backed up" also needs this at zero. An upper
   * bound while uploads run: a file uploaded past a gap still counts until the
   * peer's walk passes it.
   */
  readonly filesOwed: number;
  /** True when the count stopped at its cap, so {@link filesOwed} is a floor. */
  readonly filesOwedCapped: boolean;
}

export interface CheckNowResult extends VerifyResult {
  /**
   * The last sync that the check ran between two tries. Absent when the first
   * try settled, or when that sync failed. The host treats it like any sync of
   * its own, so that a repair that stayed behind gets another sync.
   */
  readonly lastSync?: SyncResult;
}

export interface ExchangeOptions {
  /**
   * Whether this round may send anything. Default true.
   *
   * `false` makes it a pull: no outbound scan, no blob uploads, an empty
   * payload. Used for the first round of {@link SyncEngine.sync} — see there
   * for why that is an ordering choice rather than an extra request.
   */
  readonly push?: boolean;
  /**
   * Whether this round may download files. Default true.
   *
   * `false` applies every row and label and fetches no file. The files stay
   * owed: this node's bytes watermark does not pass them, and the next round
   * that may download fetches them. The residency policy is not consulted, so
   * no file is declined either.
   *
   * Uploads are not affected. They run in {@link SyncEngine.uploader}, beside
   * the round, and the host decides when the uploader runs.
   */
  readonly downloadFiles?: boolean;
}

export interface SyncOptions {
  /**
   * Backstop on rounds in one call. Default 10,000.
   *
   * Not a tuning knob — the loop terminates on the peer's own "there is more"
   * answer. Hitting it means something is not converging, and stopping is safe
   * because the watermarks make the next call resume in place.
   */
  readonly maxRounds?: number;
  /**
   * Whether the rounds may download files. Default true. See
   * {@link ExchangeOptions.downloadFiles}.
   *
   * With `false`, {@link SyncResult.complete} says the rows are in step and
   * says nothing about files. It suits a device on a metered connection, where
   * rows are cheap and files are not.
   */
  readonly downloadFiles?: boolean;
  /**
   * Checked after each round, and before a round that failed with a repair in it
   * runs again. Set it to stop early — mid-loop abandonment costs nothing, so a
   * caller can cancel on app background or user navigation without leaving
   * anything half-done.
   */
  readonly signal?: { readonly aborted: boolean };
  /** Called after each round, for progress reporting. */
  onRound?(result: ExchangeResult, round: number): void;
}

export interface SyncResult {
  rounds: number;
  applied: number;
  shipped: number;
  elided: number;
  /**
   * True when the loop ended because both directions were drained **and
   * nothing was left behind** — no scan had more to give, no download is still
   * owed, and no download or apply failed. False when it ended on `maxRounds`,
   * an abort, a stall, or a round that could not move what it had selected.
   * False is not an error — it means work remains, and the next call picks it
   * up.
   *
   * Unless the sync ran with `downloadFiles: false`, it covers files as well
   * as rows, so it is the wrong signal for a caller that needs only the rows:
   * those have all arrived once a round reports `hasMore: false`, often long
   * before the files finish. Uploads do not count at all. They run in
   * {@link SyncEngine.uploader}, beside the loop.
   *
   * The "nothing was left behind" half is load-bearing: a round whose download
   * failed, or whose shipment the peer discarded, drains both scans, so on the
   * scan signals alone this reported a finished sync while work was stuck.
   */
  complete: boolean;
  /**
   * The loop stopped because a round achieved nothing while still reporting
   * work outstanding — applied nothing, shipped nothing, declined nothing.
   *
   * Almost always a download that will not succeed. A failed download is not an
   * error at this layer by design: it holds only the bytes watermark and is
   * retried the next round, while its row has already applied. Without this the
   * loop would reissue a byte-identical request until `maxRounds`. Worth surfacing rather than hiding — it is the
   * difference between "sync finished" and "sync is stuck".
   */
  stalled: boolean;
  /**
   * Authors with stuck rows: three syncs in a row sent them, the peer answered
   * without an error, and its position never reached them. Such a peer runs a
   * version that keeps a newer version of a row to itself, or this node cannot
   * store what the peer returned, or the peer lost the rows.
   *
   * The rows go out again only together with a newer row of the author, which
   * goes out at once. Every other signal of this state reads as success, so it
   * is named here. A `verify()` finds the missed edit and clears the state, and
   * so does a restart until the count is reached again.
   */
  refusedAuthors?: readonly string[];
  /**
   * The peer reported that its own coverage map was incomplete during this sync.
   * Carries the scopes it named. See `SyncExchangeResponse.coverageComplete`.
   */
  peerCoverageDegraded?: string;
  /**
   * Why the peer did not take a repair in this sync. The next sync tries the
   * repair again, and a host that waits for changes has to schedule one. When
   * the sync is not {@link stalled} and names no {@link refusedAuthors}, the
   * repair is all that is left, so no host may call a new row unsent.
   */
  repairError?: string;
}

export interface SelfCheckOptions {
  /** The wall clock in milliseconds, injectable so tests can drive time. */
  readonly now?: () => number;
  /** From 0 up to 1, spreads the checks of many devices. */
  readonly random?: () => number;
}

export interface SyncEngineOptions {
  readonly localDatabaseAdapter: DatabaseAdapter;
  readonly localObjectStorage: ObjectStorageAdapter;
  readonly remoteObjectStorage: ObjectStorageAdapter;
  readonly transport: SyncTransport;
  readonly clock: import("@starkeep/protocol-primitives").HLCClock;
  readonly syncState?: SyncStateStore;
  /**
   * Provides the applier (for applying incoming exchange rows) and namespace
   * store (for scanning local rows on the outbound side). Without it,
   * app-syncable rows are silently skipped on both directions.
   */
  readonly appSyncableSource?: {
    readonly namespaces: AppSyncableNamespaceStore;
    readonly applier: AppSyncableApplier & ScanCapableApplier;
  };
  /**
   * Channel split. When true (default), this engine ships and applies
   * common records (SR — the `common_data.records` table). The always-on Starkeep
   * Drive channel sets this true and provides no `appSyncableSource`, so it is
   * the *only* channel that carries common records. Per-app channels set this
   * false and carry only their own app-specific (`appSyncableSource`) rows, so
   * common-record sync is identical regardless of which apps are cloud-installed.
   */
  readonly syncCommonRecords?: boolean;
  /**
   * Consulted before every inbound blob pull. Returning `"elide"` applies the
   * metadata, skips the blob, and **advances the watermark** — the record is
   * not owed and will not be re-shipped.
   *
   * Omitting this preserves the pre-residency behaviour exactly: every blob is
   * wanted, and a missing one is a failure that holds the watermark. That is
   * the right default for the cloud node, which holds everything.
   *
   * Fetch-time only. It cannot stop an *outbound* push, so a constraint that
   * must hold cloud-side (`starkeep/no-cloud`) needs a server-side refusal as
   * well — a decision consulted on one side of a transfer is not an invariant.
   */
  readonly residency?: ResidencyHooks;
  /**
   * Byte budget for one round's blob transfers. Default 25 MB; a handset
   * should set this lower.
   *
   * The primary budget on any channel carrying files, because bytes are what a
   * round actually costs — six photos is ~18 MB, six labels is nothing. Rows
   * spend none of it. {@link maxItems} and the fixed limits in bytes of a request
   * and of an answer (`answer-size.ts`) bound them instead, which is what
   * lets one pair of numbers suit both a photo channel and a channel of captions
   * with no per-app tuning.
   *
   * A single item larger than the whole budget still ships, alone. The
   * alternative is a 400 MB video stalling its channel permanently.
   */
  readonly maxBytes?: number;
  /**
   * Item cap for one round, across records, labels and app rows combined,
   * applied to both the outbound scan and the inbound request limit.
   * Default 1000.
   *
   * Binds on channels whose rows carry no blobs. Kept well above what the byte
   * budget implies for a photo channel: a thousand rows of text is a small
   * request, and splitting it into ten rounds would be pure round-trip
   * overhead. Tests use small values to exercise multi-round behaviour without
   * seeding thousands of records.
   */
  readonly maxItems?: number;
  /**
   * How many owed files {@link SyncEngine.verify} counts before it stops and
   * reports {@link VerifyResult.filesOwedCapped}. Default 10,000. Tests use a
   * small value to reach the cap without seeding ten thousand records.
   */
  readonly filesOwedCap?: number;
  /**
   * How many downloads run at once within a round. Default 4.
   *
   * Exists because a single-stream transfer does not saturate a fast link, so
   * a strictly sequential round leaves the node idle for most of it. Bounded
   * because every in-flight transfer costs memory, and a handset has little.
   * Uploads use the uploader's own lanes and ignore this.
   */
  readonly transferConcurrency?: number;
  /**
   * Where the uploader keeps its queue. Every real node passes the SQLite
   * store from `upload-queue-store.ts`, in the database that holds its
   * records, so the queue survives a restart. Defaults to memory, for tests
   * and one-off engines.
   */
  readonly uploadQueue?: UploadQueueStore;
  /**
   * The one author whose rows a repair may send back to the peer, by node ID.
   * A phone and a browser name themselves: the cloud refuses a push whole when
   * it holds a row that the app may not write, and other devices wrote such
   * rows. The device that wrote a row, or a computer, sends that row. A
   * computer leaves this out and sends every row that the peer lacks.
   */
  readonly repairAuthor?: string;
  /**
   * Milliseconds on a clock that never goes back, injectable so tests can drive
   * time. Default `performance.now()`. The check separates its tries by it.
   */
  readonly monotonicNow?: () => number;
  /**
   * With this set, {@link SyncEngine.sync} compares the rows with the peer at its
   * end when a check is due, about once a week, and the next sync repairs what is
   * missing. `check-schedule.ts` holds the rules. Needs a `syncState` that keeps
   * the check's record.
   *
   * Only a computer sets it. An app in a browser or on a phone that lost the right
   * to read a type would take the rows it may no longer read for a loss.
   */
  readonly selfCheck?: SelfCheckOptions;
  /** The uploader's timers, injectable so tests can drive time. */
  readonly uploaderTimers?: import("./uploader.js").UploaderTimers;
}
