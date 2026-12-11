/**
 * The common plane's tables, described for the one query parser.
 *
 * The app-syncable plane learns a table's shape from the namespace registry an
 * installer wrote from the app's manifest. The common plane has no registry and
 * no manifest: its three queryable tables are declared in this codebase, so
 * they describe themselves here, in the vocabulary
 * {@link QueryTableSchema} already speaks.
 *
 * ## Why the declared column list is the whole contract
 *
 * A column absent from `columns` cannot be filtered, ordered, aggregated or
 * projected — the parser refuses a name it does not find, and
 * {@link withDeclaredProjection} narrows a bare `SELECT *` to exactly the
 * declared list. That is what lets `record_type` be present on every metadata
 * row, carry the grant predicate, and still not be part of the surface an app
 * can address.
 *
 * ## Why `deleted_at` never appears
 *
 * The server owns the soft-delete predicate on every table that has the column,
 * and the parser refuses the name outright. The metadata tables do not have the
 * column at all, which is what {@link commonDataQueryExcludesSoftDeleted} reports to
 * the SQL compiler.
 */

import {
  getCategory,
  METADATA_DISCRIMINANT_COLUMN,
  pgMetadataTableName,
  sqliteMetadataTableName,
  type Category,
  type CategoryDef,
  CLOUD_TABLES,
  LOCAL_TABLES,
} from "@starkeep/protocol-primitives";
import type { AppColumnInfo, ParsedQuery, QueryTableSchema, RowQuery } from "./app-query-types.js";

/**
 * Which common-data table a parsed query runs against.
 *
 * A tagged value rather than a table name, because the physical name differs
 * per engine (`common_data.records` against `common_data_records`) and the per-category
 * metadata tables are ten tables behind one schema shape. Naming the target
 * rather than the table keeps every caller — route handler, adapter, test —
 * from having to know which engine it is talking to.
 */
export type CommonDataQueryTarget =
  | { readonly kind: "records" }
  | { readonly kind: "labels" }
  | { readonly kind: "metadata"; readonly category: Category };

/** The two spellings of one physical table. */
export type CommonDataQueryDialect = "pg" | "sqlite";

const text = (name: string, notNull: boolean, primaryKey = false): AppColumnInfo => ({
  name,
  type: "text",
  notNull,
  primaryKey,
});

/**
 * `common_data.records`, minus the columns no caller may address.
 *
 * `deleted_at` is the server's. `created_at` and `updated_at` are serialized
 * HLCs rather than wall-clock times, so they are declared `text` and listed in
 * {@link COMMON_RECORD_PROJECTION_ONLY}: a page ordered by sync time is a real
 * question a UI asks, and a predicate over a sync-internal clock is not a
 * promise the platform makes.
 */
const COMMON_RECORD_COLUMNS: readonly AppColumnInfo[] = [
  text("id", true, true),
  text("type", true),
  text("created_at", true),
  text("updated_at", true),
  text("node_id", true),
  { name: "version", type: "integer", notNull: true, primaryKey: false },
  text("content_hash", true),
  text("object_storage_key", true),
  text("mime_type", false),
  // `bigint` on Postgres and INTEGER on SQLite, which is already 64-bit. The
  // logical type is what makes the Postgres side hand back a number rather than
  // the string node-postgres returns for int8.
  { name: "size_bytes", type: "bigint", notNull: true, primaryKey: false },
  text("original_filename", false),
  // The source file's own dates, in ISO 8601, so a predicate and an ordering
  // over them work alike on both engines.
  text("original_created_at", false),
  text("original_updated_at", false),
  text("origin_app_id", true),
  text("parent_id", false),
  // A stand-in's role, and the reported fidelity — the stand-in's own on a
  // stand-in, the original's on an original. See `stand-ins/rules.ts` in
  // protocol-primitives. `stand_in_slot` is deliberately absent: it is an
  // index key the stores derive, not a fact a caller asks about.
  text("stand_in_role", false),
  { name: "fidelity", type: "integer", notNull: false, primaryKey: false },
];

/**
 * `common_data.record_labels`.
 *
 * `record_type` is declared and filterable here, unlike on the metadata tables:
 * "labels on images" is a question worth asking, and the server's own
 * `record_type IN (…)` predicate is ANDed in beside the caller's, so a caller
 * can only ever narrow what it may already read.
 */
const RECORD_LABEL_COLUMNS: readonly AppColumnInfo[] = [
  text("record_id", true, true),
  text("app_id", true, true),
  text("key", true, true),
  text("value", true, true),
  text("record_type", true),
  text("created_at", true),
  text("updated_at", true),
  text("node_id", true),
];

/**
 * Columns a caller may project and order but never filter, beyond the two the
 * parser refuses on every table.
 *
 * `created_at` is a serialized HLC on both common-data tables — the same
 * sync-internal clock `updated_at` is, and the same reason applies.
 */
const COMMON_RECORD_PROJECTION_ONLY: readonly string[] = ["created_at"];

/**
 * Ordering keys `common_data.records` answers with a join rather than a column.
 *
 * `captured_at` lives in `record_image_metadata` and `record_video_metadata`,
 * one row per record in exactly one of them, and the records compiler orders by
 * a `coalesce()` across both. A photo library sorted by when the shutter fired
 * is the question the grid asks, and it is the only ordering key that is not a
 * column of the table — see `record-queries.ts` for why the general "order by
 * any metadata column" is not offered.
 *
 * Declared `timestamp` because that is what both metadata tables declare, and
 * the parser refuses an ordering key whose type has no ordering.
 */
const COMMON_RECORD_ORDER_ONLY: readonly AppColumnInfo[] = [
  { name: "captured_at", type: "timestamp", notNull: false, primaryKey: false },
];

/**
 * The label table's tiebreaker, which is not its primary key.
 *
 * The primary key is `(record_id, app_id, key, value)` and the reverse index is
 * `(app_id, key, deleted_at, value, record_id)`. `app_id` and `key` are
 * required filters, so both are pinned to a constant on every query this schema
 * ever answers — which leaves `(value, record_id)` both a total order over the
 * result and the residual order of the index. Completing the ordering with the
 * literal primary key instead would name the same rows in an order no index
 * produces, turning every page into a sort.
 */
const RECORD_LABEL_ORDER_KEY: readonly string[] = ["value", "record_id"];

/**
 * A per-category metadata table, as `CATEGORIES` declares it.
 *
 * `record_type` is deliberately absent. It is on every row and it carries the
 * grant predicate, but it is the server's discriminant rather than part of the
 * app-facing surface: a caller that could filter it could ask about types it
 * was not granted and read the shape of the answer off the row count, and a
 * caller that could project it would be reading an authorization decision back
 * out of a data row.
 *
 * `deleted_at` is absent for the same reason. It is the server's predicate, set
 * by the record's delete cascade and read by the route, and a caller able to
 * contradict it could read rows the library has deleted.
 */
function metadataColumns(def: CategoryDef): readonly AppColumnInfo[] {
  return [
    text("record_id", true, true),
    ...def.metadataColumns.map((column) => ({
      name: column.name,
      type: column.type,
      notNull: column.nullable === false,
      primaryKey: false,
    })),
  ];
}

/** The parser's description of a common-data table. */
export function commonDataQuerySchema(target: CommonDataQueryTarget): QueryTableSchema {
  if (target.kind === "records") {
    return {
      name: "records",
      columns: COMMON_RECORD_COLUMNS,
      pkColumns: ["id"],
      projectionOnly: COMMON_RECORD_PROJECTION_ONLY,
      orderOnly: COMMON_RECORD_ORDER_ONLY,
      // The two platform edges `/data/records` hydrates after the page is cut.
      // Both are joins the caller does not express and could not: metadata is
      // one table per category and labels are a second table entirely.
      includable: ["metadata", "labels"],
      // Deliberately none. The grid's first page is a bare list of the library
      // in capture order, and there is no filter it could be made to pin: the
      // ordering is served by an index and the caller's grant already narrows
      // the scan. `record_labels` requires two because its reverse index is
      // useless unpinned; `records` has no such precondition.
    };
  }
  if (target.kind === "labels") {
    return {
      name: "record_labels",
      columns: RECORD_LABEL_COLUMNS,
      pkColumns: RECORD_LABEL_ORDER_KEY,
      // The cost ceiling, expressed as a query precondition. The reverse index
      // is `(app_id, key, deleted_at, value, record_id)`, so a query that pins
      // neither scans every app's assertions about every record.
      requiredFilters: ["app_id", "key"],
      projectionOnly: COMMON_RECORD_PROJECTION_ONLY,
      includable: [],
    };
  }
  const def = getCategory(target.category);
  if (!def) throw new Error(`Unknown category "${target.category}"`);
  if (def.metadataColumns.length === 0) {
    // `other` is the only one, and it has no metadata table to query.
    throw new Error(`Category "${target.category}" has no metadata table`);
  }
  return {
    name: `record_${target.category}_metadata`,
    columns: metadataColumns(def),
    pkColumns: ["record_id"],
    includable: [],
  };
}

/** The physical table one target names on one engine. */
export function commonDataQueryTableName(
  target: CommonDataQueryTarget,
  dialect: CommonDataQueryDialect,
): string {
  switch (target.kind) {
    case "records":
      return dialect === "pg" ? CLOUD_TABLES.records : LOCAL_TABLES.records;
    case "labels":
      return dialect === "pg" ? CLOUD_TABLES.recordLabels : LOCAL_TABLES.recordLabels;
    case "metadata":
      return dialect === "pg"
        ? pgMetadataTableName(target.category)
        : sqliteMetadataTableName(target.category);
  }
}

/**
 * Whether the target's table carries `deleted_at`.
 *
 * All three now do. The metadata tables were the exception while a metadata row
 * was hard-deleted with its record; they carry the column since the delete
 * cascade became uniformly soft, which is what makes a restore able to bring a
 * photograph's dimensions back.
 *
 * Kept as a function rather than inlined as `true` because it is the one place
 * that answers "does this table have the column", and a table added later may
 * not.
 */
export function commonDataQueryExcludesSoftDeleted(_target: CommonDataQueryTarget): boolean {
  return true;
}

/**
 * The grant discriminant on the target's table.
 *
 * `type` on `common_data.records` and `record_type` on the other two. The server's
 * predicate is built over this column, and it is the reason each of the three
 * tables can carry the caller's grant inside its own access path rather than
 * filtering what a scan returned.
 */
export function commonDataQueryDiscriminant(target: CommonDataQueryTarget): string {
  return target.kind === "records" ? "type" : METADATA_DISCRIMINANT_COLUMN;
}

/**
 * Pin a bare `SELECT *` to the schema's declared columns.
 *
 * `select: null` compiles to `selectAll()`, which returns every *physical*
 * column — including the ones the schema deliberately does not declare, chiefly
 * `record_type` on a metadata table. Narrowing here makes the declared list the
 * whole contract in both directions: what a caller may address is exactly what
 * comes back.
 *
 * Aggregate queries need none of this, because their output columns are their
 * `GROUP BY` list, which the parser already checked against the schema.
 */
export function withDeclaredProjection(query: ParsedQuery, schema: QueryTableSchema): ParsedQuery {
  if (query.mode !== "rows" || query.select !== null) return query;
  const select = schema.columns.map((c) => c.name);
  return { ...query, select } satisfies RowQuery;
}
