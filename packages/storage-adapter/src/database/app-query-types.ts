/**
 * The typed query value both data servers compile, and the only thing either
 * of them accepts from an app.
 *
 * ## Why a grammar rather than SQL
 *
 * The platform runs SQLite locally and Aurora DSQL in the cloud, and the two
 * disagree by default about where nulls sort, about what `avg` over an integer
 * column returns, about whether `LIKE 'x%'` is case-sensitive, and about
 * whether a bare column may appear beside an aggregate. Handing an app SQL is
 * not an authorization problem on the app-syncable plane — the app owns its
 * whole namespace and there is nothing to confine — but SQL does not *mean the
 * same thing* on the two backends and carries no cost bound.
 *
 * This union is the portable, boundable subset: the questions the platform can
 * promise identical answers to on both engines, verified once by the
 * conformance suite rather than discovered per app, in production, on one
 * backend.
 *
 * ## Why one union for both planes
 *
 * Records, labels and per-category metadata all carry the caller's grant
 * discriminant as a column — `type` on `common_data.records`, `record_type` on
 * `common_data.record_labels` and (after this work) on the metadata tables — so the
 * server's grant predicate can be ANDed into the same parsed value rather than
 * applied to whatever a scan returned. That makes one parser, one operator set,
 * one cursor convention and one conformance suite serve every surface. Two
 * parsers would mean the common plane drifting from the app plane again, which
 * is the failure this design exists to prevent.
 */

import type { LogicalColumnType } from "@starkeep/protocol-primitives";

/**
 * One column, as whoever describes the table describes it.
 *
 * Lives here rather than in `sync-engine` — which is where the app-syncable
 * namespace registry's `AppSyncableColumnInfo` is named — because the parser in
 * `common-data-api` and the compilers in the two storage packages all need it,
 * and `sync-engine` sits above `storage-adapter` rather than below it.
 * `AppSyncableColumnInfo` is an alias of this.
 */
export interface AppColumnInfo {
  readonly name: string;
  readonly type: LogicalColumnType;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
}

/** A scalar an app can express in JSON and a column can hold. */
export type QueryValue = string | number | boolean | null;

/**
 * One predicate on one column. Every form carries its values already checked
 * against the column's declared type, so a compiler binds them without looking
 * at the schema again.
 */
export type Predicate =
  | { readonly op: "eq"; readonly value: QueryValue }
  | { readonly op: "ne"; readonly value: QueryValue }
  | { readonly op: "lt" | "lte" | "gt" | "gte"; readonly value: string | number }
  | { readonly op: "in"; readonly values: readonly QueryValue[] }
  /**
   * The complement of `in`: a null column value matches, as with `ne`.
   *
   * SQL's own `x NOT IN (…)` drops the row where `x` is null, so `not_in [v]`
   * and `ne v` would disagree on the null bucket. The compiler adds the bucket
   * back. The parser refuses `null` inside the list, because one null makes
   * SQL's `NOT IN` unknown for every row.
   */
  | { readonly op: "not_in"; readonly values: readonly QueryValue[] }
  /** `is` covers null, true and false — the whole value-less-operator case. */
  | { readonly op: "is"; readonly value: null | boolean }
  /**
   * A half-open range, not a pattern match.
   *
   * `prefix` compiles to `col >= lower AND col < upper`, which is an index seek
   * on both engines *unconditionally*: DSQL uses the `C` collation only and
   * SQLite defaults to `BINARY`, so byte order agrees. It takes a literal, so
   * `%` and `_` in app data carry no meaning and nothing needs escaping.
   *
   * `like` answers the anchored case too and reaches an index there, but only
   * because both engines' preconditions happen to hold. Prefer `prefix` when
   * the question really is "starts with".
   *
   * `upper` is null when the prefix has no successor (every trailing code unit
   * is at the top of its range), which compiles to the lower bound alone.
   */
  | { readonly op: "prefix"; readonly lower: string; readonly upper: string | null }
  /**
   * SQL `LIKE`, with `%` and `_` as the wildcards and a backslash escape.
   *
   * Pushed into the engine, unlike the `regex` operator this replaces. `LIKE`
   * is linear in the pattern and the subject on both engines, so there is no
   * pathological pattern to cap and no reason to evaluate it in the server:
   * the database filters, and only matching rows cross the wire.
   *
   * The pattern's escape sequences are validated by the parser, and the local
   * connection sets `PRAGMA case_sensitive_like = ON` so SQLite's ASCII
   * case-folding does not make the same pattern mean two things. See
   * `like.ts`.
   */
  | { readonly op: "like"; readonly pattern: string };

/**
 * The character that makes the next `%` or `_` in a `like` pattern a literal.
 *
 * Declared beside the predicate rather than beside the parser because the SQL
 * compiler binds it and the parser validates against it, and the two must not
 * be able to drift apart.
 */
export const LIKE_ESCAPE_CHAR = "\\";

/**
 * One literal `WHERE` term: a column and a predicate over a value, ANDed with
 * the rest.
 *
 * `column` is a {@link ColumnRef}. The common plane only ever holds bare names.
 */
export interface WhereClause {
  readonly column: ColumnRef;
  readonly predicate: Predicate;
}

/**
 * A column, as the parsed query names it.
 *
 * A bare name is a column of the queried (base) table. A qualified name
 * `<qualifier>.<column>` is a column of a joined table or of a subquery's
 * table, where the qualifier is the table's name or its `as`. The parser
 * normalizes a qualified base-table name to the bare form, so one column has
 * one spelling. Names never hold a dot otherwise (`[a-z_][a-z0-9_]*`), so the
 * two forms cannot be confused.
 */
export type ColumnRef = string;

/** The comparison operators that accept a column operand. */
export type CompareOp = "eq" | "ne" | "lt" | "lte" | "gt" | "gte";

/**
 * A column compared with another column: a join key, or a correlation between
 * a subquery and an enclosing table.
 *
 * `eq` never matches a null on either side, as in SQL. `ne` is compiled as the
 * exact complement of `eq`, nulls included, as the literal forms are.
 */
export interface CompareTerm {
  readonly kind: "compare";
  readonly column: ColumnRef;
  readonly op: CompareOp;
  readonly other: ColumnRef;
}

/** A subquery over one of the calling app's tables. */
export interface Subquery {
  /** The manifest name of the subquery's table. */
  readonly table: string;
  /** The table's name, or its `as`. Every column of the table is `<qualifier>.<column>`. */
  readonly qualifier: string;
  readonly where: readonly WhereTerm[];
}

/** `exists (select 1 from … where …)`, or its negation. */
export interface ExistsTerm {
  readonly kind: "exists";
  readonly negated: boolean;
  readonly sub: Subquery;
}

/**
 * `<column> in (select <select> from … where …)`, or `not_in`.
 *
 * `not_in` is the complement of `in`, as the literal form is: a null `column`
 * matches. The parser requires a `notNull` select column for `not_in`, so the
 * subquery never yields the null that makes SQL's `NOT IN` unknown everywhere.
 */
export interface InSubqueryTerm {
  readonly kind: "in_subquery";
  readonly column: ColumnRef;
  readonly negated: boolean;
  readonly sub: Subquery & { readonly select: ColumnRef };
}

/**
 * One term of a `where`, a join's `on` or a subquery's `where`, ANDed with the
 * rest.
 *
 * A {@link WhereClause} carries no `kind`, so the common plane's literal
 * clauses need no change. Only the app-syncable plane holds the other forms.
 */
export type WhereTerm = WhereClause | CompareTerm | ExistsTerm | InSubqueryTerm;

/** Is this term a literal clause, the one form the common plane holds? */
export function isWhereClause(term: WhereTerm): term is WhereClause {
  return !("kind" in term);
}

/**
 * Narrow a parsed `where` to literal clauses, for the common plane.
 *
 * The parser never hands the common plane another form, because the common
 * plane passes no table resolver. The check makes that promise loud here
 * rather than silent in a consumer that reads `column` and `predicate`.
 */
export function literalWhere(where: readonly WhereTerm[]): WhereClause[] {
  return where.map((term) => {
    if (!isWhereClause(term)) {
      throw new Error(`a ${term.kind} term reached a plane that holds literal clauses only`);
    }
    return term;
  });
}

/**
 * One joined table.
 *
 * `on` holds at least one {@link CompareTerm} between the joined table and an
 * earlier one, so the grammar has no cross join. The compiler ANDs the joined
 * table's soft-delete filter into `on`, so a left join stays a left join.
 */
export interface JoinSpec {
  readonly table: string;
  readonly qualifier: string;
  readonly kind: "inner" | "left";
  readonly on: readonly WhereTerm[];
}

/**
 * One `ORDER BY` key.
 *
 * `nulls` is always explicit, never defaulted, because SQLite sorts nulls first
 * and Postgres sorts them last. A cursor cut under one convention and honoured
 * under the other skips or repeats a page, silently.
 */
export interface OrderTerm {
  readonly column: string;
  readonly direction: "asc" | "desc";
  readonly nulls: "first" | "last";
}

export type AggregateFn = "count" | "sum" | "avg" | "min" | "max";

/**
 * One output column of an aggregate query.
 *
 * `col` is null only for `count(*)`. `distinct` is only ever set with `count`.
 */
export interface AggregateTerm {
  /** The output name, taken from the `aggregate` object's key. */
  readonly name: string;
  readonly fn: AggregateFn;
  readonly col: string | null;
  readonly distinct: boolean;
}

/**
 * A keyset continuation.
 *
 * Opaque to callers by contract: the encoded form is base64url JSON and apps
 * must not parse it, because its shape is the server's to change. `order` is a
 * signature of the ordering the token was cut under, so a token replayed
 * against a different `order` is rejected rather than honoured — a token that
 * silently restarts pagination duplicates rows, and a token honoured under the
 * wrong ordering skips them.
 */
export interface PageToken {
  readonly order: string;
  readonly keys: readonly { readonly isNull: boolean; readonly value: QueryValue }[];
}

/** A query that returns rows. */
export interface RowQuery {
  readonly mode: "rows";
  /** Bare table name. The endpoint path names it; `resolveTable` scopes it. */
  readonly table: string;
  /**
   * Columns to project, or null for every column of the base table.
   *
   * Never null when `joins` is non-empty: the parser requires `select` then.
   * A base-table column comes back under its bare name, and a joined column
   * under its qualified name, such as `"programs.name"`.
   */
  readonly select: readonly ColumnRef[] | null;
  /** Joined tables, in order. Empty on the common plane and when absent. */
  readonly joins: readonly JoinSpec[];
  readonly where: readonly WhereTerm[];
  /**
   * The full ordering, tiebreaker included.
   *
   * The parser appends the table's primary-key columns to whatever the caller
   * asked for, because a keyset cursor has to name exactly one row and a sort
   * key does not. A caller ordering by `due` alone gets `due, id` and can page
   * through ties without losing or repeating them. With joins, each joined
   * table's primary-key columns follow, in join order, because a to-many join
   * returns several rows per base row.
   */
  readonly order: readonly OrderTerm[];
  readonly limit: number;
  readonly pageToken: PageToken | null;
  /**
   * Platform edges to hydrate after the page is cut. Common plane only; app
   * tables carry no platform edges, so this is always empty there.
   */
  readonly include: readonly string[];
}

/** A query that returns aggregate groups. */
export interface AggregateQuery {
  readonly mode: "aggregate";
  readonly table: string;
  /**
   * The `GROUP BY` list, which is exactly the caller's `select`.
   *
   * SQL requires every non-aggregate output column to appear in `GROUP BY`, so
   * the two lists are one list. Empty means a global aggregate over one row.
   * The rule also forbids `SELECT max(x), y` with no `GROUP BY` — the one shape
   * SQLite accepts (picking an arbitrary row's `y`) and Postgres rejects with
   * `42803`, and therefore the one place the two engines would otherwise return
   * different answers to the same query.
   */
  readonly groupBy: readonly ColumnRef[];
  readonly aggregates: readonly AggregateTerm[];
  /** Joined tables, in order. Empty on the common plane and when absent. */
  readonly joins: readonly JoinSpec[];
  readonly where: readonly WhereTerm[];
  /** May name a grouping column or an aggregate output name, and nothing else. */
  readonly order: readonly OrderTerm[];
  readonly limit: number;
}

export type ParsedQuery = RowQuery | AggregateQuery;

/** What one row-query page returned. */
export interface RowQueryResult {
  readonly mode: "rows";
  readonly rows: readonly Record<string, unknown>[];
  /**
   * Rows were left behind — by the row limit, by the response budget, or by the
   * regex scan cap. A short page is never a complete one without this being
   * false, which is what makes a small default limit safe rather than
   * surprising.
   */
  readonly truncated: boolean;
  readonly pageToken: string | null;
}

/** What one aggregate query returned. */
export interface AggregateQueryResult {
  readonly mode: "aggregate";
  readonly groups: readonly Record<string, unknown>[];
  readonly truncated: boolean;
}

/**
 * Named `ParsedQueryResult` rather than `QueryResult` because
 * `@starkeep/storage-adapter` already exports a `QueryResult` for the common
 * record path, and a file importing both would have to alias one of them.
 */
export type ParsedQueryResult = RowQueryResult | AggregateQueryResult;

/**
 * What the parser needs to know about the table being queried.
 *
 * Deliberately not the namespace entry itself: the common plane has no
 * namespace registry, and records, labels and metadata each describe
 * themselves. One shape means one parser.
 */
export interface QueryTableSchema {
  readonly name: string;
  /**
   * The table's columns.
   *
   * Always present. An app-syncable table's columns come from its namespace
   * registry row, which both installers write from the manifest through one
   * helper; the common plane's tables describe themselves in code. A registry
   * row carrying no columns is an install that did not finish, and the
   * namespace stores refuse to load one rather than letting a second, weaker
   * grammar exist for it.
   */
  readonly columns: readonly AppColumnInfo[];
  /** Ordered, and the tiebreaker the parser appends to every row query. */
  readonly pkColumns: readonly string[];
  /**
   * Columns a caller must constrain in `where`, if any.
   *
   * `common_data.record_labels` requires `app_id` and `key`: the reverse index is
   * `(app_id, key, deleted_at, value, record_id)`, so a query without them
   * scans every app's assertions about every record rather than seeking. This
   * is a cost ceiling expressed as a query precondition, which is the only
   * place it can be expressed cheaply.
   */
  readonly requiredFilters?: readonly string[];
  /**
   * Columns a caller may project and order but never filter.
   *
   * The parser refuses `updated_at` and `node_id` in `where` on every table,
   * because filtering on a sync-internal clock is not a promise the platform
   * makes. The common-data tables extend that list by one: `created_at` is a
   * serialized HLC there too, while on an app-syncable table it is an ordinary
   * app-owned column with app-chosen meaning. One rule, stated per table rather
   * than hard-coded for both planes.
   */
  readonly projectionOnly?: readonly string[];
  /**
   * Ordering keys that are not columns of the table.
   *
   * `captured_at` on `common_data.records` is the only one: a record's capture time
   * lives in the per-category metadata table, and the records compiler answers
   * an order by it with a `coalesce()` over the image and video joins. It is
   * nameable in `order` and nowhere else — filtering it would compile a
   * predicate against a column the table does not have, projecting it would
   * promise a field the row does not carry, and `include=metadata` is how a
   * caller reads the value itself.
   *
   * Declared as columns rather than as names because the parser checks an
   * ordering key's declared type before accepting it.
   */
  readonly orderOnly?: readonly AppColumnInfo[];
  /** Edge names `include` may carry. Empty on the app-syncable plane. */
  readonly includable?: readonly string[];
}

/** Raw request parameters, before parsing. */
export interface QueryParams {
  readonly where?: string;
  readonly select?: string;
  readonly aggregate?: string;
  readonly order?: string;
  readonly limit?: string;
  readonly page_token?: string;
  readonly include?: string;
  /** A JSON array of joins. App-syncable plane only. */
  readonly join?: string;
}

/** A rejection carrying the message the caller sees. Never a stack trace. */
export class QueryParseError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "QueryParseError";
  }
}

/**
 * Which side of the tombstone a query over a table carrying `deleted_at` reads.
 *
 * `exclude` is the default and the only reading any caller had before a Trash
 * view existed. `only` is what a Trash view and a delete feed ask for; `include`
 * is what a caller needs in order to tell "no such row" from "deliberately
 * deleted". The server owns the choice — no caller can name the column — so a
 * reading cannot be contradicted by a predicate.
 */
export type SoftDeletedScope = "exclude" | "only" | "include";
