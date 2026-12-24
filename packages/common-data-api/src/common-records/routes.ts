/**
 * The data proxy's common-record routes, for every node that holds a SQLite
 * copy of the library: the local data server, and a browser's offline copy
 * (STA-95). One implementation answers both, so a route cannot mean one thing
 * on a laptop and another in a browser tab.
 *
 * - `GET data/records`, `GET data/records/:id`,
 *   `GET data/records/:id/metadata/:typeId` and `GET data/labels`
 * - `POST data/records/changes`, every change since a value a server handed out
 * - `POST data/records/:id/metadata` and `DELETE data/records/:id`
 * - `POST data/labels`, `data/labels/values` and `data/labels/retract`
 *
 * The module holds the route logic and no transport. A node supplies what
 * differs between nodes through {@link CommonRecordRouteContext}: the calling
 * app's grants and label keys, where a record's bytes sit, and the URLs it
 * serves bytes on. A browser keeps no bytes, so it answers `absent`, no path
 * and no URL.
 *
 * A malformed JSON body throws, as an unexpected failure does; the caller
 * decides the status.
 */
import {
  canRead,
  canWrite,
  canWriteMetadataCategory,
  checkMetadataValues,
  createStarkeepId,
  hasMetadataTable,
  labelValueSetKey,
  planLabelRetractions,
  planLabelWrites,
  typeCategory,
  type AccessGrants,
  type Category,
  type DataRecord,
  type HLCClock,
  type HLCTimestamp,
  type MetadataRow,
  type RecordAvailability,
  type RecordLabel,
  type StandInSize,
  type StandInStandards,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import {
  changeLiveRecord,
  LABEL_QUERY_TARGET,
  labelPageFrom,
  loadStandInSummariesForPage,
  loadVariantCandidatesForPage,
  type DatabaseAdapter,
} from "@starkeep/storage-adapter";
import { ApiError } from "../errors.js";
import {
  assertRecordParams,
  planRecordQuery,
  type RecordHydration,
  type RecordQueryPlan,
} from "../query/records-plan.js";
import { planChanges, readChanges } from "../query/changes.js";
import { planLabelQuery } from "../query/common-data-plan.js";
import { applyRecordDelete, planRecordDelete } from "../stand-ins/delete.js";
import { renderStandInSummary } from "../stand-ins/read.js";

/** One request, as the routes see it. */
export interface CommonRecordRequest {
  method: string;
  /** The path under the data proxy's mount, with no leading slash, such as `data/records`. */
  path: string;
  /** The query string, without the `?`. */
  search: string;
  /** Reads the request's body; called only by the routes that take one. */
  readBody: () => Promise<string>;
}

/** An answer as the data servers send it. */
export interface CommonRecordAnswer {
  status: number;
  body: unknown;
}

/** The record reads and the metadata write, as the SDK's `data` operations offer them. */
export interface CommonRecordStore {
  /** A live record, or null for none and for a tombstone. */
  get(id: StarkeepId): Promise<DataRecord | null>;
  getMetadata(typeId: string, recordId: StarkeepId): Promise<MetadataRow | null>;
  /** Writes a metadata row and moves the record's clock, so sync ships it. */
  putMetadata(recordType: string, row: MetadataRow): Promise<void>;
}

/** Where a node's bytes sit, and the URLs it serves them on. */
export interface CommonRecordFiles {
  has(objectStorageKey: string): Promise<boolean>;
  /** A path on this node's disk, or null where the node has none. */
  resolvePath(objectStorageKey: string): Promise<string | null>;
  /** A time-limited URL for bytes this node holds, or undefined where it serves none. */
  fileUrl?(objectStorageKey: string, type: string): { url: string; expiresAt: string } | undefined;
  /** A stand-in summary entry's URL, when the caller asks for `include=stand_in_urls`. */
  standInUrl?(size: StandInSize): Promise<string | undefined>;
}

export interface CommonRecordRouteContext {
  /** The calling app: the author of its label writes, and whose grants gate every route. */
  appId: string;
  grants(): AccessGrants;
  /** The label keys the calling app's manifest declares. */
  declaredLabelKeys(): ReadonlySet<string>;
  database: DatabaseAdapter;
  records: CommonRecordStore;
  clock: Pick<HLCClock, "now">;
  standards(): StandInStandards;
  files: CommonRecordFiles;
  /** The id of a browser's offline copy. A data server leaves it out. */
  copyId?: string;
  /** Told after a write with the records it touched, so the node can schedule sync. */
  onChange?(recordIds: StarkeepId[], timestamp: HLCTimestamp): void;
}

/**
 * A {@link CommonRecordStore} over a database adapter, for a node with no SDK,
 * such as a browser's offline copy. `putMetadata` moves the record's clock
 * after the row, as the SDK's does, because the outbound sync scan is a delta
 * scan over `updated_at`; `version` stays, since a derived fact is not a new
 * revision.
 */
export function adapterRecordStore(
  db: DatabaseAdapter,
  clock: Pick<HLCClock, "now" | "receive">,
): CommonRecordStore {
  return {
    async get(id) {
      const record = await db.get(id);
      return record && !record.deletedAt ? record : null;
    },
    async getMetadata(typeId, recordId) {
      return hasMetadataTable(typeCategory(typeId)) ? db.getMetadata(typeId, recordId) : null;
    },
    async putMetadata(recordType, row) {
      if (!hasMetadataTable(typeCategory(recordType))) return;
      await db.putMetadata(recordType, row);
      const existing = await db.get(row.recordId);
      if (existing) await changeLiveRecord(db, existing, clock);
    },
  };
}

/** Why a stand-in takes no metadata row. Both metadata doors answer with it. */
export const STAND_IN_METADATA_REFUSAL =
  "a stand-in carries no per-category metadata: its fidelity is its size, and the original's row describes the item, so metadata queries show one row per original";

/**
 * The status a thrown rejection means, or null when it is the server's.
 *
 * A parse rejection and a grant denial are both the caller's, and both carry
 * the status they mean. Anything else rethrows, because a 500 that reads as a
 * 400 is a bug hidden behind a plausible answer.
 */
export function clientErrorStatus(err: unknown): number | null {
  if (err instanceof ApiError) return err.statusCode;
  return (err as { status?: number }).status === 400 ? 400 : null;
}

/**
 * One label as the record routes send it. The list route and the single-record
 * route share this shape, so a client renders `label=value` from either.
 */
export function labelOnWire(l: RecordLabel) {
  return {
    app_id: l.appId,
    key: l.key,
    value: l.value,
    // Wire/UI rendering only — storage has no such string.
    label: `${l.appId}/${l.key}`,
  };
}

const ok = (body: unknown): CommonRecordAnswer => ({ status: 200, body });
const fail = (status: number, body: unknown): CommonRecordAnswer => ({ status, body });

function caught(err: unknown): CommonRecordAnswer {
  const status = clientErrorStatus(err);
  if (status === null) throw err;
  return fail(status, { error: err instanceof Error ? err.message : String(err) });
}

/** Answers a common-record route, or null for a path and method this module does not serve. */
export async function answerCommonRecordRoute(
  ctx: CommonRecordRouteContext,
  req: CommonRecordRequest,
): Promise<CommonRecordAnswer | null> {
  const method = req.method.toUpperCase();
  const path = req.path.replace(/^\/+/, "");
  const params = new URLSearchParams(req.search);

  if (path === "data/records" && method === "GET") return listRecords(ctx, params);
  if (path === "data/records/changes" && method === "POST") {
    return listChanges(ctx, await req.readBody());
  }
  if (path === "data/labels" && method === "GET") {
    try {
      const plan = planLabelQuery(ctx.grants(), params);
      const result = await ctx.database.queryCommonData(plan.target, plan.query, {
        serverWhere: plan.serverWhere,
        softDeleted: plan.softDeleted,
      });
      return ok(
        result.mode === "rows"
          ? { rows: result.rows, truncated: result.truncated, page_token: result.pageToken }
          : { groups: result.groups, truncated: result.truncated },
      );
    } catch (err) {
      return caught(err);
    }
  }
  if (path === "data/labels" && method === "POST") return addLabels(ctx, await req.readBody());
  if (path === "data/labels/values" && method === "POST") {
    return replaceLabelValues(ctx, await req.readBody());
  }
  if (path === "data/labels/retract" && method === "POST") {
    return retractLabels(ctx, await req.readBody());
  }

  const metadataWrite = path.match(/^data\/records\/([^/]+)\/metadata$/);
  if (metadataWrite && method === "POST") {
    return writeMetadata(ctx, metadataWrite[1]!, await req.readBody());
  }
  const metadataRead = path.match(/^data\/records\/([^/]+)\/metadata\/([^/]+)$/);
  if (metadataRead && method === "GET") return readMetadata(ctx, metadataRead[1]!);

  const record = path.match(/^data\/records\/([^/]+)$/);
  if (record && method === "GET") return readRecord(ctx, record[1]!, params);
  if (record && method === "DELETE") return deleteRecord(ctx, decodeURIComponent(record[1]!));
  return null;
}

// GET data/records — the query grammar over common_data.records, plus the access
// paths and the hydration that are not grammar.
//
//   where={"type":"image/jpeg"}&order=captured_at.desc&limit=100
//   &page_token=<token>&include=metadata,labels
//   &label=<appId>/<key>&labelValue=<v>&notLabel=<appId>/<key>
//
// `planRecordQuery` parses all of it, and the cloud handler calls the same
// function, so the servers cannot drift on what a parameter means. What stays
// here is the hydration and the node's own answers: availability read off the
// node, and file URLs the node serves.
async function listRecords(
  ctx: CommonRecordRouteContext,
  params: URLSearchParams,
): Promise<CommonRecordAnswer> {
  const db = ctx.database;
  let plan: RecordQueryPlan;
  try {
    assertRecordParams(params.keys());
    plan = planRecordQuery(
      ctx.grants(),
      (name) => params.get(name) ?? undefined,
      // 100 rather than the grammar's 30: callers that send no `limit` rely on
      // this route's own page size.
      { defaultLimit: 100 },
    );
  } catch (err) {
    return caught(err);
  }

  if (plan.mode === "aggregate") {
    // An aggregate over the readable library, compiled by the same builder the
    // metadata and label routes use. `empty` short-circuits it: `type IN ()`
    // is not a predicate either engine will compile.
    const result = plan.empty
      ? { mode: "aggregate" as const, groups: [], truncated: false }
      : await db.queryCommonData({ kind: "records" }, plan.aggregate!, {
          serverWhere: plan.serverWhere,
          // An aggregate carries no `filters`, so the tombstone reading
          // reaches the compiler rather than the query plan.
          softDeleted: plan.deleted,
        });
    return ok({
      groups: result.mode === "aggregate" ? result.groups : [],
      truncated: result.truncated,
    });
  }

  if (plan.empty) return ok({ records: [], hasMore: false, nextCursor: null });

  // Two ways to select a page. The reverse-label query is its own access
  // path, over its own table and in its own order; everything after this
  // point (hydration, rendering) is shared.
  let readable: DataRecord[];
  let pageHasMore: boolean;
  let pageCursor: string | null;

  if (plan.labelPath) {
    // The reverse index, read through the query grammar: the plan carries the
    // parsed query and the grant as the server's own predicate, so unreadable
    // rows are never materialized and the page comes back full. Its page
    // token is the grammar's, cut over `(value, record_id)` — the index's
    // residual order.
    const found = labelPageFrom(
      await db.queryCommonData(LABEL_QUERY_TARGET, plan.labelPath.query, {
        serverWhere: plan.labelPath.serverWhere,
      }),
    );

    // One batched fetch of the matching records, then restore the index's
    // order — `query` returns id-ascending, which is not the (value,
    // record_id) order the cursor is keyed on.
    const ids = found.labels.map((l) => l.recordId);
    const byId = new Map<string, DataRecord>();
    if (ids.length > 0) {
      const fetched = await db.query({
        filters: [
          { field: "id", operator: "in", value: ids },
          { field: "deletedAt", operator: "isNull" },
        ],
        // Combinable with the label filter: "which rendition of *this* record"
        // is one query, not a label scan followed by a client-side parent check.
        where: plan.query.where,
        limit: ids.length,
        ...(plan.query.excludeLabel ? { excludeLabel: plan.query.excludeLabel } : {}),
      });
      for (const r of fetched.records) byId.set(r.id, r);
    }
    // A label whose record is gone (a delete that raced sync) drops out here.
    // That is the one thing that can still short a page, and it is why the
    // contract is "page until nextCursor is null" rather than "a short page
    // means the end". `parentId` and `notLabel` short a page the same way when
    // combined with `label`, for the same reason and with the same remedy.
    readable = ids.map((id) => byId.get(id)).filter((r): r is DataRecord => !!r);
    pageHasMore = found.hasMore;
    pageCursor = found.nextCursor;
  } else {
    const result = await db.query(plan.query);
    readable = result.records;
    pageHasMore = result.hasMore;
    pageCursor = result.nextCursor;
  }

  return ok({
    records: await renderRecords(ctx, readable, plan),
    hasMore: pageHasMore,
    nextCursor: pageCursor,
  });
}

// POST data/records/changes — see `query/changes.ts`.
async function listChanges(
  ctx: CommonRecordRouteContext,
  body: string,
): Promise<CommonRecordAnswer> {
  let plan;
  try {
    plan = planChanges(ctx.grants(), body, ctx.copyId);
  } catch (err) {
    return caught(err);
  }
  const answer = await readChanges(ctx.database, plan);
  return ok({ ...answer, records: await renderRecords(ctx, answer.records, plan) });
}

/** One page of records as this node sends them, with what `plan` adds to each. */
async function renderRecords(
  ctx: CommonRecordRouteContext,
  readable: readonly DataRecord[],
  plan: RecordHydration,
) {
  const db = ctx.database;
  const { includeMetadata, includeLabels } = plan;
  const labelApps = plan.labelApps ?? null;
  const variantLabel = plan.variant?.label;

  // When enrichment is requested, batch-read per-category metadata for the
  // page (one call per represented category) and index it by record id.
  const metadataById = new Map<string, MetadataRow>();
  if (includeMetadata) {
    const idsByCategory = new Map<string, StarkeepId[]>();
    for (const r of readable) {
      const category = typeCategory(r.type);
      if (!hasMetadataTable(category)) continue; // no metadata table
      let ids = idsByCategory.get(category);
      if (!ids) idsByCategory.set(category, (ids = []));
      ids.push(r.id);
    }
    for (const [category, ids] of idsByCategory) {
      for (const [id, row] of await db.getMetadataByIds(category, ids)) {
        metadataById.set(id, row);
      }
    }
  }

  // Availability, as *this node* sees it. The same record is instant here and
  // archived in the cloud, and both answers are correct — which is why it is
  // reported by whichever server was asked rather than stored on the record.
  //
  // On a node with a disk the answer is nearly always instant: bytes on a
  // disk are readable or they are not here. The one interesting case is
  // `absent`, which is what an elided record looks like — metadata present,
  // blob deliberately declined — and a client that cannot tell that apart from
  // "readable" will render a broken image instead of an explanation. A
  // browser's copy elides every file, so it answers `absent` throughout.
  const availabilityByRecord = new Map<string, RecordAvailability>();
  if (readable.length > 0) {
    const storedAvailability = await db.getAvailability(
      readable.map((r) => r.objectStorageKey).filter(Boolean),
    );
    for (const r of readable) {
      const stored = storedAvailability.get(r.objectStorageKey);
      if (stored && stored.state !== "instant") {
        availabilityByRecord.set(
          r.id,
          stored.state === "archived"
            ? {
                state: "archived",
                tier: stored.tier ?? "DEEP_ARCHIVE",
                expectedLatencyHours: stored.expectedLatencyHours ?? 12,
              }
            : stored.state === "restoring"
              ? {
                  state: "restoring",
                  readyAt:
                    stored.readyAtMs === null ? null : new Date(stored.readyAtMs).toISOString(),
                }
              : { state: "absent" },
        );
        continue;
      }
      // No stored row: fall back to whether the bytes are actually here. One
      // filesystem stat per record on a page is microseconds — the reason the
      // cloud cannot do this is that its equivalent is a HeadObject per
      // record, which is O(library) in network requests.
      const here = r.objectStorageKey ? await ctx.files.has(r.objectStorageKey) : false;
      availabilityByRecord.set(r.id, here ? { state: "instant" } : { state: "absent" });
    }
  }

  // The page's derived children, when asked for: every child carrying the
  // named label, with its dimensions. Generic over child records, a label key
  // and the width/height columns, so this node never learns what any
  // particular derived kind is.
  const candidatesById = variantLabel
    ? await loadVariantCandidatesForPage(db, readable, variantLabel, (type) =>
        canRead(ctx.grants(), type),
      )
    : null;
  const candidateAvailability = new Map<string, boolean>();
  if (candidatesById) {
    await Promise.all(
      [...candidatesById.values()].flat().map(async (candidate) => {
        candidateAvailability.set(candidate.id, await ctx.files.has(candidate.objectStorageKey));
      }),
    );
  }

  // Label hydration: one batched primary-key-prefix seek for the whole page,
  // the same shape `include=metadata` uses.
  //
  // Not gated per namespace: any app that can read the record's type sees
  // every app's labels on it. That is the read model — labels are assertions
  // offered to other apps, and hiding who said what would defeat the point.
  const labelsById = new Map<string, RecordLabel[]>();
  if (includeLabels && readable.length > 0) {
    const wantedApps = labelApps
      ? new Set(
          labelApps
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : null;
    for (const [id, labels] of await db.getLabelsByRecordIds(readable.map((r) => r.id))) {
      labelsById.set(id, wantedApps ? labels.filter((l) => wantedApps.has(l.appId)) : labels);
    }
  }

  // Each original's sizes, and where each sits on this node. Always present on
  // an original in a stand-in category: the listing collapses stand-ins into
  // their original, so this is the only place a reader learns which sizes
  // exist without a second query.
  const standInSummaries = await loadStandInSummariesForPage(
    db,
    readable,
    ctx.standards(),
    placementOf(ctx.files),
  );

  return Promise.all(
    readable.map(async (r) => ({
      id: r.id,
      kind: r.kind,
      type: r.type,
      category: typeCategory(r.type),
      // Immutable provenance: which app created the record. Surfaced so the
      // Drive UI can show "this came from photos" even when photos isn't
      // cloud-installed.
      origin_app_id: r.originAppId,
      created_at: new Date(r.createdAt.wallTime).toISOString(),
      updated_at: new Date(r.updatedAt.wallTime).toISOString(),
      version: r.version,
      content_hash: r.contentHash,
      object_storage_key: r.objectStorageKey,
      mime_type: r.mimeType,
      size_bytes: r.sizeBytes,
      original_filename: r.originalFilename,
      original_created_at: r.originalCreatedAt,
      original_updated_at: r.originalUpdatedAt,
      parent_id: r.parentId,
      stand_in_role: r.standInRole,
      fidelity: r.fidelity,
      canonical_threshold: r.canonicalThreshold,
      self_canonical: r.selfCanonical,
      // Null on a live record, which is every record this route answers
      // without `?deleted=`. A Trash view reads it.
      deleted_at: r.deletedAt ? new Date(r.deletedAt.wallTime).toISOString() : null,
      availability: availabilityByRecord.get(r.id) ?? { state: "instant" },
      path: r.objectStorageKey ? await ctx.files.resolvePath(r.objectStorageKey) : null,
      // `null` = enrichment requested but no metadata row (e.g. bytes ingested
      // by the folder watcher, which doesn't extract metadata).
      ...(includeMetadata ? { metadata: metadataById.get(r.id) ?? null } : {}),
      // `[]` rather than null when a record has none: absence of labels is an
      // empty set, not an unknown, which is the opposite of the metadata case
      // above (no metadata row = genuinely not extracted).
      ...(includeLabels ? { labels: (labelsById.get(r.id) ?? []).map(labelOnWire) } : {}),
      ...(standInSummaries.has(r.id)
        ? {
            stand_ins: await renderStandInSummary(
              standInSummaries.get(r.id)!,
              plan.includeStandInUrls ? ctx.files.standInUrl : undefined,
            ),
          }
        : {}),
      // Candidates with no stored dimensions are dropped rather than sent with
      // nulls: they cannot be ordered, so there is nothing a caller could do
      // with one.
      ...(candidatesById
        ? {
            variant_candidates: (candidatesById.get(r.id) ?? [])
              .filter((v) => (v.width ?? 0) > 0 && (v.height ?? 0) > 0)
              .map((v) => {
                const here = candidateAvailability.get(v.id) ?? false;
                const served = here ? ctx.files.fileUrl?.(v.objectStorageKey, v.type) : undefined;
                return {
                  id: v.id,
                  type: v.type,
                  label_value: v.labelValue,
                  object_storage_key: v.objectStorageKey,
                  width: v.width,
                  height: v.height,
                  long_edge: Math.max(v.width!, v.height!),
                  available_here: here,
                  ...(served
                    ? {
                        url: served.url,
                        url_lifetime: { kind: "expires", expires_at: served.expiresAt },
                      }
                    : {}),
                };
              })
              .sort((a, b) => a.long_edge - b.long_edge),
          }
        : {}),
    })),
  );
}

/** Where a record's bytes sit, as this node answers for a size summary. */
function placementOf(files: CommonRecordFiles) {
  return async (record: DataRecord): Promise<"here" | "cloud"> =>
    record.objectStorageKey && (await files.has(record.objectStorageKey)) ? "here" : "cloud";
}

// GET data/records/:id
async function readRecord(
  ctx: CommonRecordRouteContext,
  rawId: string,
  params: URLSearchParams,
): Promise<CommonRecordAnswer> {
  const db = ctx.database;
  const record = await ctx.records.get(createStarkeepId(rawId));
  if (!record) return fail(404, { error: "Record not found" });
  // The same answer as the cloud: 404 for no record, 403 for a type the
  // caller's grants do not cover.
  if (!canRead(ctx.grants(), record.type)) return fail(403, { error: "Forbidden" });
  // Same `include` vocabulary as the list route. Asking about one record is
  // the cheapest possible form of "is this record a rendition"; without it the
  // only way to answer that was to list the library and look, which is
  // O(library) to learn one bit.
  const includeLabels = params
    .get("include")
    ?.split(",")
    .map((v) => v.trim())
    .includes("labels");
  const summary = (
    await loadStandInSummariesForPage(db, [record], ctx.standards(), placementOf(ctx.files))
  ).get(record.id);
  return ok({
    record: {
      id: record.id,
      kind: record.kind,
      type: record.type,
      category: typeCategory(record.type),
      created_at: new Date(record.createdAt.wallTime).toISOString(),
      updated_at: new Date(record.updatedAt.wallTime).toISOString(),
      version: record.version,
      content_hash: record.contentHash,
      object_storage_key: record.objectStorageKey,
      mime_type: record.mimeType,
      size_bytes: record.sizeBytes,
      original_filename: record.originalFilename,
      original_created_at: record.originalCreatedAt,
      original_updated_at: record.originalUpdatedAt,
      parent_id: record.parentId,
      stand_in_role: record.standInRole,
      fidelity: record.fidelity,
      canonical_threshold: record.canonicalThreshold,
      self_canonical: record.selfCanonical,
      path:
        record.kind === "data" && record.objectStorageKey
          ? await ctx.files.resolvePath(record.objectStorageKey)
          : null,
      ...(includeLabels
        ? {
            labels: ((await db.getLabelsByRecordIds([record.id])).get(record.id) ?? [])
              .filter((l) => !l.deletedAt)
              .map(labelOnWire),
          }
        : {}),
      ...(summary ? { stand_ins: await renderStandInSummary(summary) } : {}),
    },
  });
}

// GET data/records/:id/metadata/:typeId — read type-specific metadata for a
// record. Requires read or readwrite access to the record's *own* type.
//
// The path's `typeId` is caller-supplied, so deriving the category from it and
// checking the category grant let any grant in a category read every record in
// that category. The record's `type` decides both the grant check and which
// metadata table answers, which leaves the path segment carrying nothing. It
// stays in the URL because existing callers send it, and it is ignored.
async function readMetadata(
  ctx: CommonRecordRouteContext,
  rawId: string,
): Promise<CommonRecordAnswer> {
  const record = await ctx.records.get(createStarkeepId(rawId));
  if (!record || record.deletedAt) return fail(404, { error: "Record not found" });
  if (!canRead(ctx.grants(), record.type)) {
    return fail(403, {
      error: "AccessDenied",
      detail: `app "${ctx.appId}" has no read grant on type "${record.type}"`,
    });
  }
  const category = typeCategory(record.type);
  // `other` and `starkeep` have no metadata table; nothing to read.
  if (!hasMetadataTable(category)) return ok({ metadata: null });
  return ok({ metadata: await ctx.records.getMetadata(category, createStarkeepId(rawId)) });
}

// POST data/records/:id/metadata — write metadata for a record. The app
// extracts the values (e.g. EXIF from image bytes); the route validates keys
// against the per-category schema and persists. Requires metadataWrite on the
// record's own category.
//
// **The record's type decides everything: the grant, the column schema and the
// table.** The body's `typeId` is read and ignored, exactly as the read route
// ignores its path segment, and for the same reason — a caller-supplied
// discriminant lets a caller pick which table its grant is checked against.
async function writeMetadata(
  ctx: CommonRecordRouteContext,
  rawId: string,
  text: string,
): Promise<CommonRecordAnswer> {
  const { typeId, metadata } = JSON.parse(text) as {
    typeId?: string;
    metadata?: Record<string, unknown>;
  };
  if (!typeId) return fail(400, { error: "typeId is required" });
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return fail(400, { error: "metadata must be an object" });
  }
  // Read first, because the record is what the rest of this is derived from.
  // It is also the grant discriminant written into the row, and a row labelled
  // with a caller-supplied type would be readable by whoever the caller named.
  const subject = await ctx.records.get(createStarkeepId(rawId));
  if (!subject || subject.deletedAt) return fail(404, { error: "Record not found" });
  if (subject.standInRole) {
    return fail(400, { error: "StandInMetadata", detail: STAND_IN_METADATA_REFUSAL });
  }
  const category = typeCategory(subject.type);
  if (!canWriteMetadataCategory(ctx.grants(), category)) {
    return fail(403, {
      error: "AccessDenied",
      detail: `app "${ctx.appId}" has no metadataWrite grant on category "${category}"`,
    });
  }
  if (!hasMetadataTable(category)) {
    return fail(400, {
      error: `Category "${category}" has no metadata table — only mapped categories support metadata`,
    });
  }
  const checked = checkMetadataValues(category as Category, metadata);
  if (!checked.ok) return fail(400, { error: checked.message });
  // Through the store rather than the adapter, deliberately: the store also
  // moves the record's `updated_at`, which is the only thing that makes this
  // write visible to sync. See `DataOperations.putMetadata` in the SDK.
  await ctx.records.putMetadata(subject.type, {
    recordId: createStarkeepId(rawId),
    ...metadata,
  });
  return ok({ ok: true });
}

// DELETE data/records/:id — delete the item a listing shows.
//
// Cascades to the record's stand-ins and derived records, and to every label
// on any of them, through the same planner the cloud's delete and the SDK use.
// A canonical stand-in whose original is live is refused on its own; deleting
// the original deletes both.
async function deleteRecord(
  ctx: CommonRecordRouteContext,
  rawId: string,
): Promise<CommonRecordAnswer> {
  const db = ctx.database;
  const record = await db.get(createStarkeepId(rawId));
  const grants = ctx.grants();
  if (!record || record.deletedAt || !canRead(grants, record.type)) {
    return fail(404, { error: "Record not found" });
  }
  if (!canWrite(grants, record.type)) return fail(403, { error: "Forbidden" });
  const plan = await planRecordDelete(db, record);
  if (!plan.ok) return fail(plan.status, plan.body);
  const deleted = await applyRecordDelete(db, plan, ctx.clock as HLCClock);
  ctx.onChange?.(
    deleted.map((r) => r.id),
    deleted[deleted.length - 1]!.updatedAt,
  );
  return ok({ deleted: true, ids: deleted.map((r) => r.id) });
}

type LabelEntry = { recordId?: string; key?: string; value?: string };

/**
 * This app's live values per `(record, key)`, for the value-cardinality cap. A
 * second batched read on the write path, and the reason the cap is a cap rather
 * than a suggestion: counted over the batch alone it is cleared by sending 32
 * values repeatedly.
 *
 * Tombstoned rows are excluded — a retracted value is a freed slot, and
 * counting it would make a key that has been edited enough times permanently
 * unwritable.
 */
async function appLabelValueSets(
  ctx: CommonRecordRouteContext,
  recordIds: StarkeepId[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (recordIds.length === 0) return out;
  for (const labels of (await ctx.database.getLabelsByRecordIds(recordIds)).values()) {
    for (const l of labels) {
      if (l.appId !== ctx.appId || l.deletedAt) continue;
      const k = labelValueSetKey(l.recordId, l.key);
      let set = out.get(k);
      if (!set) out.set(k, (set = new Set()));
      set.add(l.value);
    }
  }
  return out;
}

/**
 * Resolve a batch of requested label writes into adapter rows, or an error.
 * The `SELECT id, type` here is the part the single-statement upsert hides,
 * and it is very likely the dominant cost of a bulk labelling job — it is what
 * to measure first if one is slow.
 */
export async function planLabelWriteBatch(
  ctx: CommonRecordRouteContext,
  entries: Array<{ recordId: StarkeepId; key: string; value?: string }>,
) {
  const ids = [...new Set(entries.map((e) => e.recordId))];
  const found = await ctx.database.query({
    filters: [
      { field: "id", operator: "in", value: ids },
      { field: "deletedAt", operator: "isNull" },
    ],
    limit: ids.length,
  });
  const recordTypes = new Map(found.records.map((r) => [r.id as string, r.type]));
  const grants = ctx.grants();
  return planLabelWrites({
    entries,
    recordTypes,
    declaredKeys: ctx.declaredLabelKeys(),
    // A read grant is enough — see planLabelWrites for why labelling does not
    // require readwrite.
    canReadType: (type) => canRead(grants, type),
    existingValues: await appLabelValueSets(ctx, ids),
  });
}

// POST data/labels — add labels (insert-or-update).
// Body: { labels: [{ recordId, key, value? }, …] }
//
// Adds; does not replace. A key is set-valued, so writing `faces=Bob` where
// `faces=Alice` already sits leaves both — POST data/labels/values is the
// endpoint that makes a key hold exactly a given set.
//
// `appId` is never in the body: it is the authenticated subject, which is what
// makes squatting another app's namespace unrepresentable rather than merely
// rejected.
async function addLabels(ctx: CommonRecordRouteContext, text: string): Promise<CommonRecordAnswer> {
  const entries = (JSON.parse(text) as { labels?: LabelEntry[] }).labels;
  if (!Array.isArray(entries) || entries.length === 0) {
    return fail(400, { error: "labels must be a non-empty array" });
  }
  if (entries.some((e) => !e.recordId || !e.key)) {
    return fail(400, { error: "each label needs a recordId and a key" });
  }
  const plan = await planLabelWriteBatch(
    ctx,
    entries as Array<{ recordId: StarkeepId; key: string; value?: string }>,
  );
  if (!plan.ok) return fail(plan.status, { error: "InvalidLabelWrite", detail: plan.error });

  const hlc = ctx.clock.now();
  await ctx.database.upsertLabels(plan.writes.map((w) => ({ ...w, appId: ctx.appId, hlc })));
  // A label write does NOT touch records.updated_at — one that did would
  // re-ship the whole record and disturb every peer's watermark. Labels are
  // common data, so the Drive channel owns them, not the writing app's.
  ctx.onChange?.(
    plan.writes.map((w) => w.recordId),
    hlc,
  );
  return ok({ written: plan.writes.length });
}

// POST data/labels/values — make each key hold exactly `values`.
// Body: { labels: [{ recordId, key, values: [...] }, …] }
//
// The set-valued write. Upserts the listed values and tombstones the rest of
// that key's values on that record, atomically per entry — the diff an app
// would otherwise have to compute itself, non-atomically, from a read it would
// have to do first. An empty `values` clears the key.
//
// This is what a **single-valued** key uses to update: since `value` joined the
// primary key, POST data/labels no longer overwrites, so "set the count to 4"
// written as a plain add leaves `count=3` beside it.
async function replaceLabelValues(
  ctx: CommonRecordRouteContext,
  text: string,
): Promise<CommonRecordAnswer> {
  const entries = (
    JSON.parse(text) as {
      labels?: Array<{ recordId?: string; key?: string; values?: unknown }>;
    }
  ).labels;
  if (!Array.isArray(entries) || entries.length === 0) {
    return fail(400, { error: "labels must be a non-empty array" });
  }
  if (
    entries.some(
      (e) =>
        !e.recordId ||
        !e.key ||
        !Array.isArray(e.values) ||
        e.values.some((v) => typeof v !== "string"),
    )
  ) {
    return fail(400, {
      error: "each entry needs a recordId, a key, and a values array of strings",
    });
  }
  const normalized = entries.map((e) => ({
    recordId: e.recordId as StarkeepId,
    key: e.key as string,
    // Deduped here: the upsert half is one multi-row statement and cannot
    // touch a row twice on DSQL, and a repeat is the same row anyway.
    values: [...new Set(e.values as string[])],
  }));

  // An entry with no values writes nothing — it only tombstones — so it is a
  // retraction of the whole key and is gated as one: no declared-key check (an
  // uninstalled key's rows must stay reachable by their author) and no
  // record-existence check (clearing a key on a deleted record is a no-op).
  // Sending it through the write gate would be the bug planLabelRetractions
  // exists to avoid.
  const clears = normalized.filter((e) => e.values.length === 0);
  const sets = normalized.filter((e) => e.values.length > 0);

  const clearPlan = planLabelRetractions(clears);
  if (!clearPlan.ok) {
    return fail(clearPlan.status, { error: "InvalidLabelRetraction", detail: clearPlan.error });
  }

  // The rest is gated exactly like an add — same key shape, same declared-key
  // check, same record-existence check, same read grant, same value-cardinality
  // cap.
  const plan = await planLabelWriteBatch(
    ctx,
    sets.flatMap((e) => e.values.map((value) => ({ recordId: e.recordId, key: e.key, value }))),
  );
  if (!plan.ok) return fail(plan.status, { error: "InvalidLabelWrite", detail: plan.error });

  const typeByRecord = new Map(plan.writes.map((w) => [w.recordId, w.recordType]));
  const hlc = ctx.clock.now();
  await ctx.database.replaceLabelValues(
    sets.map((e) => ({
      recordId: e.recordId,
      appId: ctx.appId,
      key: e.key,
      values: e.values,
      recordType: typeByRecord.get(e.recordId)!,
      hlc,
    })),
  );
  // Omitted `value` — retract every value of the key, which is what an empty
  // `values` asked for.
  await ctx.database.retractLabels(
    clearPlan.writes.map((e) => ({ recordId: e.recordId, key: e.key, appId: ctx.appId, hlc })),
  );
  ctx.onChange?.(
    normalized.map((e) => e.recordId),
    hlc,
  );
  return ok({ replaced: normalized.length });
}

// POST data/labels/retract — tombstone labels.
// Body: { labels: [{ recordId, key, value? }, …] }
//
// An omitted `value` retracts **every** value of that key on that record;
// `value: ""` retracts the bare flag alone.
async function retractLabels(
  ctx: CommonRecordRouteContext,
  text: string,
): Promise<CommonRecordAnswer> {
  const entries = (JSON.parse(text) as { labels?: LabelEntry[] }).labels;
  if (!Array.isArray(entries) || entries.length === 0) {
    return fail(400, { error: "labels must be a non-empty array" });
  }
  if (entries.some((e) => !e.recordId || !e.key)) {
    return fail(400, { error: "each retraction needs a recordId and a key" });
  }
  // Checks far less than the write path — no declared-key check, no
  // record-existence check, no grant check. See planLabelRetractions.
  const plan = planLabelRetractions(
    entries as Array<{ recordId: StarkeepId; key: string; value?: string }>,
  );
  if (!plan.ok) {
    return fail(plan.status, { error: "InvalidLabelRetraction", detail: plan.error });
  }
  const hlc = ctx.clock.now();
  await ctx.database.retractLabels(plan.writes.map((r) => ({ ...r, appId: ctx.appId, hlc })));
  ctx.onChange?.(
    plan.writes.map((r) => r.recordId),
    hlc,
  );
  return ok({ retracted: plan.writes.length });
}
