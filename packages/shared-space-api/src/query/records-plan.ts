/**
 * `GET /data/records`, planned once for both servers.
 *
 * The route's parameters fall into three groups, and only the first is grammar:
 *
 *   - **Filter, projection, order and page** — `where`, `order`, `limit`,
 *     `page_token` and `aggregate`, parsed by {@link parseQuery} against the
 *     `shared.records` schema. These replaced a hand-written parameter set —
 *     `type`, `ids`, `parentId`, `cursor` and an unreachable `sort` — which was
 *     the third read grammar on the shared plane and the last one left.
 *   - **Access path** — `label`, `labelValue`, `notLabel`, `updated_after` and
 *     `deleted` — stays explicit. A reverse-index lookup is a join, `notLabel` is
 *     an anti-join no filter grammar expresses, `updated_after` compares against
 *     a serialized HLC, which the parser refuses in `where` on purpose, and
 *     `deleted` chooses which side of the tombstone the query reads at all.
 *     Each one is the server's predicate rather than the caller's.
 *
 * `deleted` is what makes a Trash view and an app's delete feed possible, and
 * both are the same query: `deleted=only&updated_after=<hlc>` returns every
 * record tombstoned since an app last looked, over the path every other read
 * already takes. The answer is complete as long as the app reconciles at least
 * once per the library's configured retention window, because the reaper trims
 * nothing inside it.
 *   - **Post-page hydration** — `include`, `labelApps` and `variant` — runs
 *     over the page after it is cut and filters nothing.
 *
 * ## Why this compiles to `Query` rather than running through `queryShared`
 *
 * The records page is cut by `record-queries.ts`, which is the only compiler
 * that knows the two things this route needs and no app table has: the label
 * anti-join behind `notLabel`, and the `coalesce()` over the image and video
 * metadata joins that answers `order=captured_at.desc`. The predicates
 * themselves are compiled by the same `predicateExpression` the app-syncable
 * plane uses, so one parsed `where` still means one thing on either plane.
 *
 * Aggregates take the other road: `queryShared({kind: "records"})` compiles the
 * full aggregate grammar and needs neither of those two things, so a count over
 * the library is answered there.
 */

import { serializeHLC, type AccessGrants } from "@starkeep/protocol-primitives";
import {
  planFindByLabel,
  sharedQuerySchema,
  type AggregateQuery,
  type Filter,
  type LabelFindPlan,
  type Query,
  type RowQuery,
  type SoftDeletedScope,
  type SortField,
  type WhereClause,
  literalWhere,
} from "@starkeep/storage-adapter";
import { ApiError } from "../errors.js";
import { MAX_LIMIT, parseQuery } from "./parse.js";
import { QueryParseError, type QueryParams } from "./types.js";

/** Where a parameter's value comes from, whatever transport carried it. */
export type ParamSource = (name: string) => string | undefined;

/**
 * `?variant=<appId>/<key>`: every derived child carrying that label, with its
 * dimensions. Choosing a size is not asked here any more — a content read at a
 * size (`GET /data/records/:id/content-url?size=`) answers that from the
 * original's stand-ins.
 */
export interface RecordVariantRequest {
  readonly label: { readonly appId: string; readonly key: string };
}

/** Everything `GET /data/records` needs, decided once. */
export interface RecordQueryPlan {
  readonly mode: "rows" | "aggregate";
  /**
   * The page, for `DatabaseAdapter.query`. Rows mode only.
   *
   * Carries the caller's parsed predicates in `where`, the server's own in
   * `filters`, and the caller's grant as a `type IN (…)` clause.
   */
  readonly query: Query;
  /** The aggregate, for `queryShared({kind: "records"})`. Aggregate mode only. */
  readonly aggregate: AggregateQuery | null;
  /** The grant predicate, which the aggregate path ANDs in itself. */
  readonly serverWhere: readonly WhereClause[];
  /**
   * True when the caller may read nothing at all.
   *
   * Answered as an empty page rather than a 403, which is what this route has
   * always done: an app with no grants asking for "the library" is asking about
   * a library that, for it, is empty. A caller naming an *ungranted type*
   * still gets a 403, because it named a resource.
   */
  readonly empty: boolean;
  /**
   * `?label=` selects through the reverse index instead of the records table.
   *
   * The parameters stay explicit — a reverse-index lookup is a join rather than
   * a predicate on `shared.records` — and what they translate into is the same
   * parsed query `DatabaseAdapter.findByLabel` builds against the labels
   * schema, paged by the grammar's own token. See `label-find.ts`.
   *
   * Null when the caller holds no readable type, which is the one case the
   * reverse query cannot be built for — and the same case `empty` reports, so
   * the route has already answered before reaching this.
   */
  readonly labelPath: LabelFindPlan | null;
  readonly includeMetadata: boolean;
  readonly includeLabels: boolean;
  readonly labelApps: string | undefined;
  readonly variant: RecordVariantRequest | null;
  /**
   * `include=stand-ins`: the uncollapsed view, where each stand-in is its own
   * row. Off by default — a listing shows one item per original, and the
   * original carries a summary of its sizes instead.
   */
  readonly includeStandIns: boolean;
  /** `include=stand-in-urls`: a URL on every size summary entry readable now. */
  readonly includeStandInUrls: boolean;
  /**
   * `include=presence`: check whether each file of the page has reached the
   * node, without signing a URL. A missing original reads `awaiting-upload`
   * and a missing size `awaiting_upload: true`, as on a `stand-in-urls` read.
   * A node whose availability already comes from its own disk ignores it.
   */
  readonly includePresence: boolean;
  /**
   * `?deleted=`: which side of the tombstone to read. `exclude` by default, so
   * no caller that never sent it sees a change.
   *
   * Rows mode carries it as a `filters` entry on the plan's `query`; aggregate
   * mode has no `filters`, so the route passes this to `queryShared` and the
   * compiler applies the predicate. Both readings come from here, which is why
   * the field is on the plan rather than derived twice.
   */
  readonly deleted: SoftDeletedScope;
}

/**
 * The `include` edges this route answers itself rather than handing to the
 * grammar. None is a join the records schema declares: one widens the page,
 * and the others decorate the size summary and the availability.
 */
const ROUTE_INCLUDES = ["stand-ins", "stand-in-urls", "presence"] as const;

/**
 * Every parameter this route accepts.
 *
 * Listed so an unrecognized one is a 400 rather than silence. The grammar this
 * replaces read `type`, `parentId` and the rest as named parameters, so a
 * misspelled `parent_id` used to mean nothing and would now mean nothing again
 * — except that answering the whole library to a caller that asked for one
 * record's children is the kind of wrong answer nobody notices.
 */
const RECORD_PARAMS: readonly string[] = [
  // Grammar.
  "where",
  "order",
  "limit",
  "page_token",
  "include",
  "aggregate",
  "select",
  // Access paths.
  "label",
  "labelValue",
  "notLabel",
  "updated_after",
  "deleted",
  // Hydration.
  "labelApps",
  "variant",
];

/**
 * Column names as `Query.sort` spells them.
 *
 * `record-queries.ts` speaks the `DataRecord` field names and the grammar
 * speaks column names, so the two lists are translated rather than reconciled:
 * a column name is what an app writes and a field name is what the platform's
 * own callers write, and neither should have to learn the other.
 */
const SORT_FIELD_OF: Record<string, string> = {
  id: "id",
  type: "type",
  created_at: "createdAt",
  updated_at: "updatedAt",
  version: "version",
  content_hash: "contentHash",
  object_storage_key: "objectStorageKey",
  mime_type: "mimeType",
  size_bytes: "sizeBytes",
  original_filename: "originalFilename",
  origin_app_id: "originAppId",
  parent_id: "parentId",
  stand_in_role: "standInRole",
  fidelity: "fidelity",
  node_id: "node_id",
  captured_at: "capturedAt",
  original_created_at: "originalCreatedAt",
  original_updated_at: "originalUpdatedAt",
};

/**
 * Read `?deleted=`, naming the three readings rather than accepting anything.
 *
 * A misspelling must be a 400 rather than a silent `exclude`: a Trash view that
 * sent `deleted=onlyy` and got the live library back would look like an empty
 * Trash, which is the one wrong answer nobody checks.
 */
function softDeletedScope(raw: string | undefined): SoftDeletedScope {
  if (raw === undefined) return "exclude";
  if (raw === "exclude" || raw === "only" || raw === "include") return raw;
  throw new ApiError(`deleted must be "exclude", "only" or "include" (got "${raw}")`, 400);
}

/** Read a `<appId>/<key>` label reference, or reject it by name. */
function labelRef(parameter: string, raw: string): { appId: string; key: string } {
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    throw new ApiError(`${parameter} must be of the form "<appId>/<key>" (got "${raw}")`, 400);
  }
  return { appId: raw.slice(0, slash), key: raw.slice(slash + 1) };
}

/**
 * Plan one request.
 *
 * `defaultLimit` is the route's own, not the grammar's: the local server has
 * always answered 100 records and the cloud handler 50, and a caller that has
 * never sent `limit` should not find its page size changed by a refactor. The
 * grammar's own default of 30 applies to the routes that were born with it.
 */
export function planRecordQuery(
  grants: AccessGrants,
  get: ParamSource,
  options: { readonly defaultLimit: number },
): RecordQueryPlan {
  const schema = sharedQuerySchema({ kind: "records" });

  const pageTokenParam = get("page_token");
  const whereParam = get("where");
  const aggregateParam = get("aggregate");

  // `select` is the `GROUP BY` list of an aggregate and a column projection
  // everywhere else, and this route has no projection to narrow: it answers a
  // rendered record — a category, an availability, a set of variants and a
  // hydrated metadata row — rather than the columns of `shared.records`. A
  // caller wanting columns has `/data/metadata/:category`.
  const selectParam = get("select");
  if (selectParam !== undefined && aggregateParam === undefined) {
    throw new QueryParseError(
      `select projects columns, and /data/records answers a rendered record rather ` +
        `than a row; it applies to aggregate as the grouping list only`,
    );
  }

  // Split the route's own `include` edges off before the grammar sees the
  // list, so an aggregate can ask for the uncollapsed view too — the one place
  // a storage-level question ("how many bytes do I store") needs it most.
  const includeParam = get("include");
  const includeEdges =
    includeParam === undefined ? [] : includeParam.split(",").map((e) => e.trim());
  const includeStandIns = includeEdges.includes("stand-ins");
  const includeStandInUrls = includeEdges.includes("stand-in-urls");
  const includePresence = includeEdges.includes("presence");
  const grammarIncludes = includeEdges.filter(
    (e) => e !== "" && !(ROUTE_INCLUDES as readonly string[]).includes(e),
  );

  const params: QueryParams = {
    where: whereParam,
    order: get("order"),
    include: grammarIncludes.length > 0 ? grammarIncludes.join(",") : undefined,
    limit: String(boundedLimit(get("limit"), options.defaultLimit)),
    ...(aggregateParam === undefined ? {} : { aggregate: aggregateParam }),
    ...(selectParam === undefined ? {} : { select: selectParam }),
  };

  // No table resolver, so every multi-table form is refused and the parsed
  // `where` holds literal clauses only.
  const parsed = parseQuery(schema, params);
  const parsedWhere = literalWhere(parsed.where);

  // The grant, as a predicate on the discriminant rather than a filter over
  // what a scan returned. Omitted under `allAccess`, whose authorization is by
  // app id and cannot be written as a finite set of types.
  const readableTypes = [...grants.readableTypes].sort();
  if (!grants.allAccess) assertNamedTypesReadable(parsedWhere, grants);
  const empty = !grants.allAccess && readableTypes.length === 0;
  const serverWhere: WhereClause[] = grants.allAccess
    ? []
    : [{ column: "type", predicate: { op: "in", values: readableTypes } }];

  const include = parsed.mode === "rows" ? parsed.include : [];

  // Collapse: stand-ins are left out unless the caller asks for them, either
  // with `include=stand-ins` or by naming `stand_in_role` in `where` — a
  // caller filtering on the role is plainly asking about stand-ins, and
  // silently ANDing "is not a stand-in" onto that would answer nothing.
  const collapse = !includeStandIns && !parsedWhere.some((c) => c.column === "stand_in_role");
  const collapseClause: WhereClause[] = collapse
    ? [{ column: "stand_in_role", predicate: { op: "is", value: null } }]
    : [];
  const labelParam = get("label");
  const labelValue = get("labelValue");
  if (labelValue !== undefined && labelParam === undefined) {
    throw new ApiError("labelValue requires label", 400);
  }
  const notLabelParam = get("notLabel");
  const deleted = softDeletedScope(get("deleted"));

  if (parsed.mode === "aggregate") {
    // The two access paths the aggregate compiler does not build: a reverse
    // index is a different table and `notLabel` is a `NOT EXISTS`. Rejected
    // rather than ignored, because a count that quietly counted the wrong rows
    // is the one answer a caller cannot check.
    for (const [name, value] of [
      ["label", labelParam],
      ["notLabel", notLabelParam],
      ["variant", get("variant")],
    ] as const) {
      if (value !== undefined) {
        throw new QueryParseError(
          `"${name}" selects or hydrates rows, and an aggregate holds none`,
        );
      }
    }
    const aggregate = withUpdatedAfter(parsed, get("updated_after"));
    return {
      mode: "aggregate",
      query: {},
      aggregate: { ...aggregate, where: [...aggregate.where, ...collapseClause] },
      serverWhere,
      empty,
      labelPath: null,
      includeMetadata: false,
      includeLabels: false,
      labelApps: undefined,
      variant: null,
      includeStandIns,
      includeStandInUrls: false,
      includePresence: false,
      deleted,
    };
  }

  const rows = parsed as RowQuery;
  // The one unconditional filter this route ever had. Three readings now, with
  // `exclude` the default so every caller that has never sent `deleted` keeps
  // the answer it always got.
  const filters: Filter[] =
    deleted === "include"
      ? []
      : [{ field: "deletedAt", operator: deleted === "only" ? "isNotNull" : "isNull" }];
  const updatedAfter = hlcLowerBound(get("updated_after"));
  if (updatedAfter) filters.push(updatedAfter);

  const query: Query = {
    filters,
    where: [...parsedWhere, ...collapseClause, ...serverWhere],
    ...(rows.order.length > 0 ? { sort: sortFor(rows) } : {}),
    limit: rows.limit,
    ...(pageTokenParam === undefined ? {} : { cursor: pageTokenParam }),
    ...(notLabelParam === undefined ? {} : { excludeLabel: labelRef("notLabel", notLabelParam) }),
  };

  return {
    mode: "rows",
    query,
    aggregate: null,
    serverWhere,
    empty,
    labelPath:
      labelParam === undefined
        ? null
        : // The reverse-index read, parsed. `labelValue` keeps its two
          // readings: absent is a presence filter and `""` asks for bare flags
          // specifically, because collapsing them returns a superset — which
          // looks like it works.
          planFindByLabel({
            ...labelRef("label", labelParam),
            value: labelValue,
            // The grant, applied inside the index so unreadable rows are never
            // materialized and the page comes back full.
            readableTypes: grants.allAccess ? undefined : grants.readableTypes,
            limit: rows.limit,
            cursor: pageTokenParam,
          }),
    includeMetadata: include.includes("metadata"),
    includeLabels: include.includes("labels"),
    labelApps: get("labelApps"),
    variant: variantRequest(get("variant")),
    includeStandIns,
    includeStandInUrls,
    includePresence,
    deleted,
  };
}

/** Reject a parameter this route does not accept. */
export function assertRecordParams(names: Iterable<string>): void {
  for (const name of names) {
    if (!RECORD_PARAMS.includes(name)) {
      throw new QueryParseError(
        `"${name}" is not a parameter of /data/records. Filters go under where as ` +
          `JSON, e.g. where={"${name}":"…"}. Parameters: ${RECORD_PARAMS.join(", ")}`,
      );
    }
  }
}

/**
 * A caller that named a type it may not read gets a 403, not an empty page.
 *
 * The grant is ANDed into the query either way, so an ungranted type returns
 * nothing whether or not this check exists. What it adds is the difference
 * between "there are no photographs of this kind" and "not yours" — the same
 * distinction the route has drawn since `?type=` was a parameter, restated over
 * the parsed clause so the grammar inherits it rather than losing it.
 *
 * Only an `eq` or an `in` names a finite set. A range or a pattern over `type`
 * describes a set the caller may not know the membership of, so the grant
 * predicate narrowing it silently is the right answer there.
 */
function assertNamedTypesReadable(where: readonly WhereClause[], grants: AccessGrants): void {
  for (const clause of where) {
    if (clause.column !== "type") continue;
    const named =
      clause.predicate.op === "eq"
        ? [clause.predicate.value]
        : clause.predicate.op === "in"
          ? [...clause.predicate.values]
          : null;
    if (named === null) continue;
    if (!named.some((type) => typeof type === "string" && grants.readableTypes.has(type))) {
      throw new ApiError(`No read grant on ${named.map((t) => JSON.stringify(t)).join(", ")}`, 403);
    }
  }
}

/**
 * The page size, clamped rather than rejected.
 *
 * The grammar rejects a `limit` above its ceiling, because a caller writing one
 * has misunderstood the contract and a silently smaller page is how that
 * misunderstanding survives. This route clamps instead: `?limit=1000` has meant
 * "give me everything" on both servers since before the ceiling existed, and
 * the page it gets back carries `hasMore` and a cursor, so nothing is lost —
 * the caller pages once more.
 */
function boundedLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new QueryParseError(`limit must be a whole number of at least 1`);
  }
  return Math.min(parsed, MAX_LIMIT);
}

/**
 * The ordering, as `record-queries.ts` names it.
 *
 * The parser's null position is not passed through, because that compiler
 * emits every key as `(expr IS NULL, expr)` and therefore sorts nulls last in
 * both dialects whatever the key's direction — the one convention that makes a
 * cursor mean the same thing against a local and a cloud data-server. A caller
 * asking for `nullsfirst` is asking for an ordering this route cannot produce,
 * so it is refused rather than quietly answered with the other one.
 *
 * The primary-key tiebreaker the parser appends is passed through as well;
 * `orderingFor` recognizes a trailing `id` and adopts its direction rather than
 * appending a second one.
 */
function sortFor(rows: RowQuery): SortField[] {
  return rows.order.map((term) => {
    if (term.nulls !== "last") {
      throw new QueryParseError(
        `/data/records sorts nulls last on every key, because the cursor it cuts ` +
          `has to mean the same thing on both engines; "${term.column}.nullsfirst" ` +
          `is not available here`,
      );
    }
    const field = SORT_FIELD_OF[term.column];
    if (field === undefined) {
      throw new QueryParseError(`"${term.column}" is not an ordering key of /data/records`);
    }
    return { field, direction: term.direction };
  });
}

/**
 * `updated_after=<iso>` as a lower bound on the serialized HLC.
 *
 * The server owns this one. `updated_at` is a sync-internal clock and the
 * parser refuses it in `where` on purpose, so converting an instant a caller
 * can express into a bound only the platform can construct is the server's job
 * rather than a hole in the grammar.
 *
 * An unparseable date is ignored rather than rejected, which is what both
 * servers have always done.
 */
function hlcLowerBound(raw: string | undefined): Filter | null {
  if (raw === undefined || raw === "") return null;
  const ms = new Date(raw).getTime();
  if (Number.isNaN(ms)) return null;
  return {
    field: "updatedAt",
    operator: "gt",
    value: serializeHLC({ wallTime: ms, counter: 0, nodeId: "" }),
  };
}

/**
 * The same bound, for the aggregate path.
 *
 * `queryShared` takes the whole predicate in the parsed value, and the records
 * schema declares `updated_at` as `text` — which is what a serialized HLC is —
 * so the bound rides in as an ordinary clause there.
 */
function withUpdatedAfter(query: AggregateQuery, raw: string | undefined): AggregateQuery {
  const bound = hlcLowerBound(raw);
  if (!bound) return query;
  return {
    ...query,
    where: [
      ...query.where,
      { column: "updated_at", predicate: { op: "gt", value: bound.value as string } },
    ],
  };
}

function variantRequest(variant: string | undefined): RecordVariantRequest | null {
  if (variant === undefined) return null;
  return { label: labelRef("variant", variant) };
}
