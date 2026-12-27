/**
 * Label SQL, built once for both backends.
 *
 * SQLite and DSQL store labels in the same nine columns and answer the same
 * questions about them; before this module each adapter built those queries
 * itself, and the copies drifted only in the ways that are genuinely
 * dialect-specific:
 *
 *   1. **Table name** — `common_data_record_labels` vs `common_data.record_labels`.
 *   2. **Transaction wrapping** — DSQL wraps everything in `withOccRetry`,
 *      which is the adapter's business, not the query's.
 *
 * Everything left here — the column list, the `ON CONFLICT` update set, the
 * scan cursor, the page-plus-one paging — is one behaviour that must not
 * differ, so it is written once. Each adapter passes in its own compile-only
 * Kysely instance, which is what keeps the dialect's compiler in charge of
 * quoting and parameter binding.
 *
 * ## What is no longer here
 *
 * The **reverse query** — "which records did app A label with key K" — used to
 * be `buildFindByLabel` beside these, with its own cursor and its own null
 * ordering note. It is a parsed query now: see `label-find.ts`, which builds it
 * against the labels schema and runs it through the same compiler every other
 * common-data query uses. What survives here is the write path, the forward lookup
 * and the sync-side scan, none of which the grammar expresses.
 */

import { sql, type CompiledQuery, type Kysely, type SqlBool } from "kysely";
import type { HLCTimestamp, RecordLabel, StarkeepId } from "@starkeep/protocol-primitives";
import { compareHLC, serializeHLC } from "@starkeep/protocol-primitives";
import type { LabelRetraction, LabelUpsert, LabelValueReplacement } from "./types.js";
import { decodeLabelScanCursor, encodeLabelScanCursor } from "./label-cursor.js";
import { labelToRow, rowToLabel, type LabelRow } from "./label-row.js";

/** The dynamic (schema-less) row type both adapters' compilers are built on. */
export type LabelDb = Record<string, Record<string, unknown>>;

/** The primary key of a label. */
export type LabelKey = Pick<RecordLabel, "recordId" | "appId" | "key" | "value">;

/** What actually differs between the two backends. */
export interface LabelDialect {
  /** `"common_data_record_labels"` (SQLite) or `"common_data.record_labels"` (DSQL). */
  table: string;
}

export const DEFAULT_SCAN_LIMIT = 500;

/**
 * The most label rows one statement carries. SQLite binds at most 32,766
 * values in a statement, and a label has nine columns.
 */
const ROWS_PER_STATEMENT = 3_000;

const PK_COLUMNS = ["record_id", "app_id", "key", "value"] as const;

/** Last write wins for a repeated primary key — see {@link buildLabelUpsert}. */
function dedupeUpserts(labels: readonly LabelUpsert[]): readonly LabelUpsert[] {
  if (labels.length < 2) return labels;
  const byPk = new Map<string, LabelUpsert>();
  // Keyed on the full four-column PK, `value` included: two values of one key
  // are two rows, and collapsing them here would turn a set-valued write into a
  // single-valued one. JSON rather than a joined string because a value is
  // arbitrary caller text, so any separator character can collide.
  for (const l of labels) byPk.set(JSON.stringify([l.recordId, l.appId, l.key, l.value]), l);
  return byPk.size === labels.length ? labels : [...byPk.values()];
}

/**
 * Insert-or-update rows from a **local write**: a fresh HLC on every row, and
 * `deleted_at` cleared so re-setting a retracted label revives it. Without
 * that clear, a set → retract → set cycle writes a row that stays invisible
 * forever.
 *
 * One multi-row statement, never a loop: DSQL caps a transaction at 3,000
 * modified rows and each round trip is billed, so the caller's chunking is
 * what respects the cap.
 *
 * **De-dupes by primary key, last wins**, and does it here rather than trusting
 * callers to. Postgres/DSQL rejects a multi-row `ON CONFLICT DO UPDATE` that
 * touches one row twice (`21000: cannot affect row a second time`) where SQLite
 * quietly applies the last of them — so a repeat that reaches the statement is
 * a batch that passes every offline test and fails only against the cloud.
 * Callers dedupe too ({@link dedupeLabelWrites} in protocol-primitives), because
 * they report a row count; this is the guarantee that no caller can get wrong.
 */
export function buildLabelUpsert(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  labels: readonly LabelUpsert[],
): CompiledQuery {
  return k
    .insertInto(dialect.table)
    .values(
      dedupeUpserts(labels).map((l) => ({
        record_id: l.recordId,
        app_id: l.appId,
        key: l.key,
        value: l.value,
        record_type: l.recordType,
        created_at: serializeHLC(l.hlc),
        updated_at: serializeHLC(l.hlc),
        node_id: l.hlc.nodeId,
        deleted_at: null,
      })),
    )
    .onConflict((oc) =>
      // `value` is part of the conflict *target*, not something to update: a
      // differing value is a different row.
      oc.columns([...PK_COLUMNS]).doUpdateSet((eb) => ({
        record_type: eb.ref("excluded.record_type"),
        updated_at: eb.ref("excluded.updated_at"),
        node_id: eb.ref("excluded.node_id"),
        deleted_at: null,
      })),
    )
    .compile();
}

/**
 * {@link buildLabelUpsert} for any number of labels: one statement for up to
 * {@link ROWS_PER_STATEMENT} of them, to run in one transaction.
 */
export function buildLabelUpserts(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  labels: readonly LabelUpsert[],
): CompiledQuery[] {
  return statementParts(labels).map((part) => buildLabelUpsert(k, dialect, part));
}

/**
 * The tombstone half of {@link DatabaseAdapter.replaceLabelValues}: retract every
 * value of one `(record, app, key)` **except** the ones being kept.
 *
 * Paired with a {@link buildLabelUpsert} over the kept values, this is how an app
 * that treats a key as single-valued updates it. Without it, re-setting a key
 * leaves the old value beside the new one — the sharpest edge of a set-valued
 * primary key, and one that produces no error.
 *
 * An empty `keep` retracts the key entirely, which is what an app publishing "no
 * names on this photo any more" needs; the `not in ()` that would otherwise
 * compile is avoided by dropping the predicate.
 */
export function buildLabelValueReplacementTombstone(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  r: LabelValueReplacement,
): CompiledQuery {
  let q = k
    .updateTable(dialect.table)
    .set({
      deleted_at: serializeHLC(r.hlc),
      updated_at: serializeHLC(r.hlc),
      node_id: r.hlc.nodeId,
    })
    .where("record_id", "=", r.recordId)
    .where("app_id", "=", r.appId)
    .where("key", "=", r.key)
    // Already-tombstoned rows are skipped so a re-run doesn't restamp them with
    // a later HLC — same reason as the record-delete cascade.
    .where("deleted_at", "is", null);

  if (r.values.length > 0) {
    q = q.where("value", "not in", r.values);
  }
  return q.compile();
}

/**
 * Write a label **snapshot** verbatim — the sync apply path's equivalent of
 * `put(record)`. Every column comes from the incoming row, tombstone included,
 * which is what keeps an inbound retraction retracted;
 * {@link buildLabelUpsert} would clear `deleted_at` and resurrect it.
 *
 * Last-writer-wins is decided **in the statement**: an existing row is
 * replaced only by a strictly later `updated_at`. The apply paths also compare
 * in JavaScript first, but that read and this write are separate transactions,
 * and a concurrent round can write a newer row in between; an unconditional
 * upsert would then put the older row back over it. Serialized HLCs compare
 * as strings in HLC order, which the delta scans rely on too.
 *
 * `RETURNING` yields one row when the snapshot was written and none when the
 * guard kept a newer row, so callers can tell the two apart.
 */
export function buildLabelSnapshotUpsert(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  label: RecordLabel,
): CompiledQuery {
  return buildSnapshotUpsert(k, dialect, [label], ["updated_at"]);
}

/**
 * {@link buildLabelSnapshotUpsert} for many labels: one statement for up to
 * {@link ROWS_PER_STATEMENT} of them, to run in one transaction. `rowToLabel`
 * reads a returned row, and only the written labels return one.
 *
 * Of several versions of one label, the newest goes into the statement,
 * because Postgres rejects a statement that touches one row twice.
 */
export function buildLabelSnapshotUpserts(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  labels: readonly RecordLabel[],
): CompiledQuery[] {
  const newest = new Map<string, RecordLabel>();
  for (const l of labels) {
    const pk = JSON.stringify([l.recordId, l.appId, l.key, l.value]);
    const other = newest.get(pk);
    if (!other || compareHLC(l.updatedAt, other.updatedAt) > 0) newest.set(pk, l);
  }
  return statementParts([...newest.values()]).map((part) =>
    buildSnapshotUpsert(k, dialect, part, Object.keys(labelToRow(part[0]!))),
  );
}

/** `rows` in lists that one statement each can carry. */
function statementParts<T>(rows: readonly T[]): T[][] {
  const parts: T[][] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    parts.push(rows.slice(i, i + ROWS_PER_STATEMENT));
  }
  return parts;
}

function buildSnapshotUpsert(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  labels: readonly RecordLabel[],
  returning: string[],
): CompiledQuery {
  const rows = labels.map((label) => ({ ...labelToRow(label) }));
  const updateColumns = Object.keys(rows[0]!).filter(
    (c) => !(PK_COLUMNS as readonly string[]).includes(c),
  );
  return k
    .insertInto(dialect.table)
    .values(rows)
    .onConflict((oc) =>
      oc
        .columns([...PK_COLUMNS])
        .doUpdateSet((eb) =>
          Object.fromEntries(updateColumns.map((c) => [c, eb.ref(`excluded.${c}`)])),
        )
        .where(sql.ref("excluded.updated_at"), ">", sql.ref(`${dialect.table}.updated_at`)),
    )
    .returning(returning)
    .compile();
}

/**
 * Tombstone a label. Not a DELETE — the retraction itself has to sync.
 *
 * Scoped by the primary key, which contains the server-set `app_id`, so "an app
 * can only retract its own labels" needs no separate check.
 *
 * `value` is optional and its absence is meaningful: **omitted tombstones every
 * value of the key on that record.** A retraction that pinned only the first
 * three PK columns while `value` was in the key would otherwise be the one shape
 * that quietly does nothing when the app has more than one value stored.
 */
export function buildLabelRetraction(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  r: LabelRetraction,
): CompiledQuery {
  let q = k
    .updateTable(dialect.table)
    .set({
      deleted_at: serializeHLC(r.hlc),
      updated_at: serializeHLC(r.hlc),
      node_id: r.hlc.nodeId,
    })
    .where("record_id", "=", r.recordId)
    .where("app_id", "=", r.appId)
    .where("key", "=", r.key);

  if (r.value !== undefined) q = q.where("value", "=", r.value);
  return q.compile();
}

/**
 * Tombstone every label on a record, whatever app wrote it — the record-delete
 * cascade, done in application code because neither backend has a usable FK.
 *
 * Deliberately carries no `app_id` predicate: the record is going away, so
 * every app's assertions about it go with it. Already-tombstoned rows are
 * skipped so a re-run doesn't restamp them with a later HLC.
 *
 * A label with a later change stays live, as one that arrives after the deletion
 * does. A device that holds that change would refuse the older deletion.
 */
export function buildTombstoneLabelsForRecord(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  recordId: StarkeepId,
  hlc: HLCTimestamp,
): CompiledQuery {
  return k
    .updateTable(dialect.table)
    .set({
      deleted_at: serializeHLC(hlc),
      updated_at: serializeHLC(hlc),
      node_id: hlc.nodeId,
    })
    .where("record_id", "=", recordId)
    .where("deleted_at", "is", null)
    .where("updated_at", "<", serializeHLC(hlc))
    .compile();
}

/**
 * Lift the label tombstones one record-delete wrote, and no others.
 *
 * The mirror of {@link buildTombstoneLabelsForRecord}, and the reason restore can
 * be exact rather than approximate: that function stamps every label it takes with
 * the deletion's own clock reading, so the rows it touched are precisely the rows
 * carrying that reading. A restore that cleared every tombstone on the record
 * would also un-retract labels an app had deliberately withdrawn before the
 * delete, which is an app's assertion coming back from the dead.
 *
 * `updated_at` and `node_id` move to the restore's own reading, so the lifting
 * carries over sync by last-writer-wins the way the retraction did.
 */
export function buildRestoreLabelsForRecord(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  recordId: StarkeepId,
  deletedAt: HLCTimestamp,
  hlc: HLCTimestamp,
): CompiledQuery {
  return k
    .updateTable(dialect.table)
    .set({
      deleted_at: null,
      updated_at: serializeHLC(hlc),
      node_id: hlc.nodeId,
    })
    .where("record_id", "=", recordId)
    .where("deleted_at", "=", serializeHLC(deletedAt))
    .compile();
}

/** Forward path: live labels on a page of records, one PK-prefix seek. */
export function buildLabelsByRecordIds(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  recordIds: StarkeepId[],
): CompiledQuery {
  return k
    .selectFrom(dialect.table)
    .selectAll()
    .where("record_id", "in", recordIds)
    .where("deleted_at", "is", null)
    .compile();
}

/** Read one label by primary key, **tombstones included** — the LWW compare. */
export function buildGetLabel(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  recordId: StarkeepId,
  appId: string,
  key: string,
  value: string,
): CompiledQuery {
  return k
    .selectFrom(dialect.table)
    .selectAll()
    .where("record_id", "=", recordId)
    .where("app_id", "=", appId)
    .where("key", "=", key)
    .where("value", "=", value)
    .compile();
}

/**
 * The labels with one of `keys`, **tombstones included**, in one read. Only the
 * cloud uses this, because SQLite has no arrays.
 *
 * The keys come as one array for each column. Aurora DSQL takes 3 to 6 s for a
 * list of 1,000 tuples, and up to 0.2 s for the arrays. The label table stands
 * in the statement as a table and never in raw text, because the owner and type
 * scopes only see tables there.
 */
export function buildLabelsByKeys(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  keys: readonly LabelKey[],
): CompiledQuery {
  // A key that stands twice in the join would bring its label twice.
  const wanted = [
    ...new Map(
      keys.map((l) => [JSON.stringify([l.recordId, l.appId, l.key, l.value]), l]),
    ).values(),
  ];
  const array = (values: string[]) => sql`${values}::text[]`;
  const arrays = sql.join([
    array(wanted.map((l) => l.recordId)),
    array(wanted.map((l) => l.appId)),
    array(wanted.map((l) => l.key)),
    array(wanted.map((l) => l.value)),
  ]);
  const column = (name: string) => sql.ref(`${dialect.table}.${name}`);
  const names = sql.join(PK_COLUMNS.map((name) => sql.ref(name)));
  const matches = PK_COLUMNS.map((name) => sql`${sql.ref(`wanted.${name}`)} = ${column(name)}`);
  const recordIds = array([...new Set(wanted.map((l) => l.recordId))]);
  return (
    k
      .selectFrom(dialect.table)
      .innerJoin(sql`unnest(${arrays})`.as<"wanted">(sql`"wanted"(${names})`), (join) =>
        join.on(sql<SqlBool>`${sql.join(matches, sql` and `)}`),
      )
      .selectAll(dialect.table)
      // The join alone would read every label of the member.
      .where(sql<SqlBool>`${column("record_id")} = any(${recordIds})`)
      .compile()
  );
}

/**
 * Paginated scan over every label row, **tombstones included**, for the sync
 * outbound scan. Ordered by primary key, with its own cursor: the reverse
 * index's `(value, record_id)` order means something else entirely, and one
 * token type for both would decode into the wrong sort order.
 */
export function buildQueryLabels(
  k: Kysely<LabelDb>,
  dialect: LabelDialect,
  query: { limit?: number; cursor?: string },
): CompiledQuery {
  const limit = query.limit ?? DEFAULT_SCAN_LIMIT;
  let q = k.selectFrom(dialect.table).selectAll();

  const cursor = query.cursor ? decodeLabelScanCursor(query.cursor) : null;
  if (cursor) {
    // Row-value comparison over all four primary-key columns. `value` must be
    // here: without it the cursor is not unique, and every sibling value of a
    // key after the first would be skipped — losing label rows from the sync
    // stream with nothing to notice, since a short page is not an error.
    q = q.where((eb) =>
      eb.or([
        eb("record_id", ">", cursor.recordId),
        eb.and([eb("record_id", "=", cursor.recordId), eb("app_id", ">", cursor.appId)]),
        eb.and([
          eb("record_id", "=", cursor.recordId),
          eb("app_id", "=", cursor.appId),
          eb("key", ">", cursor.key),
        ]),
        eb.and([
          eb("record_id", "=", cursor.recordId),
          eb("app_id", "=", cursor.appId),
          eb("key", "=", cursor.key),
          eb("value", ">", cursor.value),
        ]),
      ]),
    );
  }

  return q
    .orderBy("record_id", "asc")
    .orderBy("app_id", "asc")
    .orderBy("key", "asc")
    .orderBy("value", "asc")
    .limit(limit + 1)
    .compile();
}

// ---- Shared result shaping -------------------------------------------------

/**
 * Turn the `limit + 1` rows {@link buildQueryLabels} asked for into a page.
 *
 * The extra row is what distinguishes "there is more" from "this was the last
 * page", and `nextCursor` is null in the second case — the only signal a caller
 * may stop on.
 */
export function paginateLabelScan(
  rows: LabelRow[],
  limit = DEFAULT_SCAN_LIMIT,
): { labels: RecordLabel[]; nextCursor: string | null; hasMore: boolean } {
  const hasMore = rows.length > limit;
  const page = (hasMore ? rows.slice(0, limit) : rows).map(rowToLabel);
  const last = page[page.length - 1];
  return {
    labels: page,
    hasMore,
    nextCursor:
      hasMore && last
        ? encodeLabelScanCursor({
            recordId: last.recordId,
            appId: last.appId,
            key: last.key,
            value: last.value,
          })
        : null,
  };
}

/** Group live labels by record id, the shape `getLabelsByRecordIds` returns. */
export function groupLabelsByRecordId(rows: LabelRow[]): Map<StarkeepId, RecordLabel[]> {
  const result = new Map<StarkeepId, RecordLabel[]>();
  for (const row of rows) {
    const label = rowToLabel(row);
    let list = result.get(label.recordId);
    if (!list) result.set(label.recordId, (list = []));
    list.push(label);
  }
  return result;
}
