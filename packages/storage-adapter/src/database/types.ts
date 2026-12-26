import type {
  DataRecord,
  HLCTimestamp,
  MetadataRow,
  RecordLabel,
  StarkeepId,
} from "@starkeep/protocol-primitives";
import type { WhereClause } from "./app-query-types.js";

export type SortDirection = "asc" | "desc";

export type FilterOperator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "like"
  | "isNull"
  | "isNotNull";

export interface Filter {
  field: string;
  operator: FilterOperator;
  /** Ignored for `isNull` and `isNotNull`. */
  value?: unknown;
}

export interface SortField {
  field: string;
  direction: SortDirection;
}

export interface Query {
  type?: string;
  filters?: Filter[];
  /**
   * Grammar predicates, compiled by the one predicate compiler.
   *
   * Separate from {@link Filter} rather than replacing it, because the two say
   * different things about null. `filters` is the platform's own internal
   * vocabulary — sync, derivation and the watcher all build one — and its `eq`
   * means literal `= ?`. A {@link WhereClause} comes from the query grammar,
   * where `{"col": null}` means `IS NULL` and `{"ne": "x"}` includes the null
   * bucket, and those rules are compiled by `predicateExpression` so that one
   * parsed query means one thing on either plane.
   *
   * Both lists are ANDed together when both are present, which is what lets a
   * route hand over a caller's parsed `where` beside the server's own
   * soft-delete and grant predicates.
   */
  where?: readonly WhereClause[];
  sort?: SortField[];
  limit?: number;
  cursor?: string;
  /**
   * Exclude records carrying a live label with this `(appId, key)`, at any
   * value. A **negated** filter, which is why it can't be expressed as a
   * {@link Filter}: those constrain columns on the records row, and this is an
   * anti-join against the labels table.
   *
   * It exists so a grid can page originals server-side. With a rendition label
   * on every derived child, "everything except renditions" is one indexed
   * query; without it a 60k-item library is 300k+ rows and paging is
   * meaningless — a page of 100 might contain no originals at all, so the
   * client cannot even tell how far to keep reading.
   *
   * Deliberately no value component. `?label=` distinguishes presence from a
   * specific value because a positive query has a reason to; a negated one
   * asking "not carrying key K with value V" would silently *include* records
   * carrying K with some other value, which reads as the opposite of what it
   * says.
   */
  excludeLabel?: { appId: string; key: string };
}

export interface QueryResult {
  records: DataRecord[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** One `GROUP BY type` row from {@link DatabaseAdapter.countRecordsByType}. */
export interface RecordTypeCount {
  type: string;
  count: number;
  /**
   * `MAX(updated_at)` within the type, as a serialized HLC.
   *
   * Carried because `/data/types` reports it and used to derive it from the
   * page it materialized. A `MAX` in the same aggregate costs nothing beyond
   * the scan the count already pays for.
   */
  latestUpdatedAt: string | null;
}

/** One row to write via {@link DatabaseAdapter.upsertLabels}. */
export interface LabelUpsert {
  recordId: StarkeepId;
  /** Server-set from the authenticated subject; never client-supplied. */
  appId: string;
  key: string;
  /** In the primary key. `""` is a bare flag; never null. */
  value: string;
  /** Denormalized from `records.type`; the caller reads it as part of the
   *  same batch that checks the record exists. */
  recordType: string;
  hlc: HLCTimestamp;
}

/** One row to tombstone via {@link DatabaseAdapter.retractLabels}. */
export interface LabelRetraction {
  recordId: StarkeepId;
  appId: string;
  key: string;
  /**
   * Which value to tombstone. **Omitted tombstones every value of this key on
   * this record** — the reading that keeps a `{record, key}` retraction meaning
   * "take this assertion back" now that a key is set-valued.
   */
  value?: string;
  hlc: HLCTimestamp;
}

/**
 * Replace the entire value set for one `(record, app, key)` — see
 * {@link DatabaseAdapter.replaceLabelValues}.
 */
export interface LabelValueReplacement {
  recordId: StarkeepId;
  appId: string;
  key: string;
  /** The complete desired set. Empty retracts every value of the key. */
  values: string[];
  /** Denormalized from `records.type`, as for {@link LabelUpsert}. */
  recordType: string;
  hlc: HLCTimestamp;
}

export interface FindByLabelQuery {
  /** The namespace whose label is being searched — *not* the caller's own. */
  appId: string;
  key: string;
  /**
   * Omitted = **presence** filter: any value, bare flags included. Supplied =
   * exact match, and `""` specifically matches bare flags. Deliberately
   * exact-only — no ranges, no prefixes, no IN-list. A value is an enum, an
   * opaque id, a count or a timestamp, and equality is the only operator that
   * fits that contract; anything richer signals an app using values as data.
   *
   * Callers parsing this off a query string must distinguish an **absent**
   * parameter from an **empty** one (`.has()` vs `.get()`): `?labelValue=` is a
   * request for bare flags, and reading it as "no filter" silently returns a
   * superset — which looks like it works.
   */
  value?: string;
  /**
   * The caller's readable types. Applied as an index condition (`record_type`
   * rides in the reverse index), so unreadable rows are never materialized and
   * a page comes back full. `undefined` means all-access (Drive).
   */
  readableTypes?: ReadonlySet<string>;
  limit?: number;
  /**
   * Opaque continuation token — the query grammar's `page_token`, cut over the
   * ordering `(value, record_id)`: the reverse index's own residual order once
   * `app_id`, `key` and `deleted_at` are pinned. **Not** a bare record id. A
   * bare id is only correct when `value` is pinned or uniformly null; on a
   * value-less query against a key with varied values it would silently skip
   * and repeat rows.
   *
   * The same token `/data/labels` issues for a query in that order, because it
   * is the same query — see `label-find.ts`. Callers never inspect it.
   *
   * A token this server did not issue, or one cut under a different ordering,
   * is **rejected** rather than answered with the first page: a caller that
   * asked to continue and got the beginning has no way to notice.
   */
  cursor?: string;
}

export interface FindByLabelResult {
  /** Matching label rows, in `(value, record_id)` order. */
  labels: RecordLabel[];
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * One write of {@link DatabaseAdapter.batch}. Each does what the adapter's
 * method of the same name does. `tombstoneLabels` and `restoreLabels` stand for
 * `tombstoneLabelsForRecord` and `restoreLabelsForRecord`.
 */
export type BatchOperation =
  | { type: "put"; record: DataRecord }
  | { type: "delete"; id: StarkeepId; hlc: HLCTimestamp }
  /** Guarded by `replaces`; a guard that finds another row undoes the batch. */
  | { type: "putSnapshot"; record: DataRecord; replaces: HLCTimestamp | null }
  | { type: "putMetadata"; recordType: string; row: MetadataRow }
  | { type: "tombstoneMetadata"; typeId: string; recordId: StarkeepId; hlc: HLCTimestamp }
  | { type: "restoreMetadata"; typeId: string; recordId: StarkeepId }
  /** Label snapshots, as `putLabel` writes one. A newer stored label stays. */
  | { type: "putLabels"; labels: readonly RecordLabel[] }
  | { type: "upsertLabels"; labels: readonly LabelUpsert[] }
  | { type: "retractLabels"; retractions: readonly LabelRetraction[] }
  | { type: "replaceLabelValues"; replacements: readonly LabelValueReplacement[] }
  | { type: "tombstoneLabels"; recordId: StarkeepId; hlc: HLCTimestamp }
  | {
      type: "restoreLabels";
      recordId: StarkeepId;
      deletedAt: HLCTimestamp;
      hlc: HLCTimestamp;
    };

/**
 * How {@link DatabaseAdapter.batch} raises the writers' marks. Without an
 * option, they rise to the rows that the batch names. A batch either holds a
 * change back or finishes one, so it takes one of the two options.
 *
 * Only Aurora DSQL keeps marks. The other stores read them from the rows and
 * ignore the options, so there each part of a change is visible to peers at once.
 */
export type BatchOptions =
  | {
      /**
       * The batch stores a part of the change of this time, and a later batch the
       * rest. No mark rises to this time, so no peer is sent a part of the change,
       * and a writer that stops in between sends all of it again. The marks still
       * rise to rows of other times.
       */
      readonly holdBack: HLCTimestamp;
      readonly raise?: never;
    }
  | {
      readonly holdBack?: never;
      /**
       * The batch finishes the changes of these times, which have rows in the
       * named tables. Their marks rise to the stored rows of these times,
       * whichever batch stored them.
       */
      readonly raise?: {
        readonly records?: readonly HLCTimestamp[];
        readonly labels?: readonly HLCTimestamp[];
      };
    };

/** What {@link DatabaseAdapter.batch} stored. */
export interface BatchResult {
  /** `false` when a `putSnapshot` found another row, and nothing was stored. */
  readonly stored: boolean;
  /** The labels that the `putLabels` operations wrote. A label that lost to a newer one is absent. */
  readonly labels: readonly RecordLabel[];
}

export interface Transaction {
  put(record: DataRecord): Promise<void>;
  get(id: StarkeepId): Promise<DataRecord | null>;
  delete(id: StarkeepId, hlc: HLCTimestamp): Promise<void>;
  query(query: Query): Promise<QueryResult>;
}

/**
 * One stored availability observation for an object.
 *
 * Flattened rather than shaped like {@link RecordAvailability} because it is a
 * database row: a discriminated union with per-variant fields would need either
 * a JSON blob (unqueryable — the reconcile wants "every archived key") or a
 * table per variant. The mapping back to the union happens at the API edge.
 */
export interface StoredAvailability {
  readonly objectStorageKey: string;
  readonly state: "instant" | "restoring" | "archived" | "absent";
  /** Storage tier, when archived or restoring from one. */
  readonly tier: string | null;
  readonly expectedLatencyHours: number | null;
  /** Epoch ms a restore in flight is expected to complete. */
  readonly readyAtMs: number | null;
  /** Epoch ms a thawed copy lapses back to archived. */
  readonly restoredUntilMs: number | null;
  /**
   * Epoch ms this observation was made.
   *
   * Stored because observations arrive out of order — a transition event and
   * the daily inventory can disagree about a key that moved in between — and
   * without it there is no way to tell which of two disagreeing answers is
   * newer, only which arrived last.
   */
  readonly observedAtMs: number;
}
