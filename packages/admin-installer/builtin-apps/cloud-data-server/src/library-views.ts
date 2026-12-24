/**
 * Views of another person's library (STA-461). A person can let one other
 * person of the cloud look at the own library in one app, and change nothing.
 * A row of `platform.library_views` holds each view.
 *
 * This file holds three parts:
 *
 * - {@link findLibraryView} answers whether a person may use a view, and what
 *   the view opens.
 * - {@link viewRead} is the closed list of reads. A request that the list does
 *   not name gets no answer, so a new route stays shut for a view.
 * - {@link readViewRows} reads the rows of the app that the view opens.
 *
 * What a view opens is the overlap of two lists: the one that the owner agreed
 * to with the invitation, and the one of the app's present manifest. An update
 * of the app therefore closes at once what it takes off its list, and never
 * shows an existing viewer more (F291).
 */
import { ApiError, type ChangesPlan } from "@starkeep/common-data-api";
import {
  CLOUD_TABLES,
  typeCategory,
  type DataRecord,
  type RecordLabel,
} from "@starkeep/protocol-primitives";
import type { DatabaseAdapter } from "@starkeep/storage-adapter";
import { postgresCompiler, withOccRetry } from "@starkeep/storage-aurora-dsql";
import { within, type OpenPlatformClient } from "./account-apps.js";

const TABLE = CLOUD_TABLES.libraryViews;

/** The start of every address of views, below `/apps/<app>`. */
export const LIBRARY_VIEWS_ROUTE = "/data/library-views";

/**
 * How long this container keeps a view and its list. An ended view stops within
 * this time in every container, and at once in the one that ended it.
 */
export const LIBRARY_VIEWS_TTL_MS = 120_000;

/** The code and the text of every answer about a view that does not open. */
export const NO_LIBRARY_VIEW = "NO_LIBRARY_VIEW";
export const NO_LIBRARY_VIEW_MESSAGE = "There is no such view";
export const LIBRARY_VIEWS_UNAVAILABLE_MESSAGE = "The cloud could not check this view. Try again.";

/** The longest life of a link to a file that a view hands out. */
export const VIEW_FILE_URL_SECONDS = 3_600;

/** The most records that one request of a view may name. */
const MAX_IDS = 100;

/** The app rows on one page. Only the view's own token leads to the next page. */
const ROWS_PER_PAGE = 100;

/** The order of a library: by capture time, then by the time of the import. */
const LIBRARY_ORDER = "captured_at.desc,created_at.desc";

// --- What a view opens --------------------------------------------------------

/** One table of the app, as the manifest's `libraryViews` names it. */
export interface ViewTable {
  readonly name: string;
  readonly columns: readonly string[];
  /** The key that holds a record's ID. A request then names one record. */
  readonly recordColumn: string | null;
  readonly onlyWhere: Readonly<Record<string, string | number | boolean>>;
}

/** Everything that a view opens. */
export interface ViewOffer {
  /** The categories of the app's file types. A new format of one shows at once. */
  readonly categories: readonly string[];
  readonly labelKeys: readonly string[];
  readonly tables: readonly ViewTable[];
}

const NAME = /^[a-z_][a-z0-9_]*$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isListOf = (value: unknown, form: RegExp): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string" && form.test(v));
const isConstant = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "boolean" || Number.isSafeInteger(value);

/**
 * A stored list, or null for one in another form. The installer checked the
 * manifest, so another form is a mistake somewhere, and a mistake opens nothing.
 */
function offerFrom(categories: unknown, list: unknown): ViewOffer | null {
  if (!isListOf(categories, /^[a-z0-9]+$/) || !isObject(list)) return null;
  const { labelKeys = [], tables = [] } = list;
  if (!isListOf(labelKeys, /^[a-z0-9][a-z0-9._-]*$/) || !Array.isArray(tables)) return null;
  const read: ViewTable[] = [];
  for (const table of tables as unknown[]) {
    if (!isObject(table)) return null;
    const { name, columns, recordColumn = null, onlyWhere = {} } = table;
    if (typeof name !== "string" || !NAME.test(name)) return null;
    if (!isListOf(columns, NAME) || columns.length === 0) return null;
    if (recordColumn !== null && !(typeof recordColumn === "string" && NAME.test(recordColumn))) {
      return null;
    }
    if (!isObject(onlyWhere)) return null;
    if (!Object.entries(onlyWhere).every(([c, v]) => NAME.test(c) && isConstant(v))) return null;
    read.push({ name, columns, recordColumn, onlyWhere: onlyWhere as ViewTable["onlyWhere"] });
  }
  return { categories, labelKeys, tables: read };
}

function parsed(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * What the app's stored manifest offers, or null when the app has no views. The
 * installer stored the manifest after the cloud operator approved it. A new
 * invitation keeps this answer, as JSON, in the column `opens`.
 */
export function offerOfManifest(manifest: unknown): ViewOffer | null {
  const raw = parsed(manifest);
  const requirements = isObject(raw) ? raw.infraRequirements : null;
  if (!isObject(requirements) || !isObject(requirements.libraryViews)) return null;
  const grants = Array.isArray(requirements.fileAccess)
    ? (requirements.fileAccess as unknown[])
    : [];
  const types = grants.flatMap((g) => (isObject(g) && Array.isArray(g.types) ? g.types : []));
  if (!types.every((t): t is string => typeof t === "string")) return null;
  return offerFrom([...new Set(types.map((t) => typeCategory(t)))], requirements.libraryViews);
}

/** The list that an invitation kept, from the column `opens`. */
function offerOfInvitation(opens: unknown): ViewOffer | null {
  const raw = parsed(opens);
  return isObject(raw) ? offerFrom(raw.categories, raw) : null;
}

/** What both lists open. */
export function overlapOf(agreed: ViewOffer, present: ViewOffer): ViewOffer {
  const both = (a: readonly string[], b: readonly string[]) => a.filter((v) => b.includes(v));
  return {
    categories: both(agreed.categories, present.categories),
    labelKeys: both(agreed.labelKeys, present.labelKeys),
    tables: agreed.tables.flatMap((a) => {
      const p = present.tables.find((t) => t.name === a.name);
      const table = p && overlapOfTables(a, p);
      return table ? [table] : [];
    }),
  };
}

function overlapOfTables(agreed: ViewTable, present: ViewTable): ViewTable | null {
  const columns = agreed.columns.filter((c) => present.columns.includes(c));
  if (columns.length === 0) return null;
  // A list that asks for one record is the narrower one, so it wins.
  const recordColumn = agreed.recordColumn ?? present.recordColumn;
  if (present.recordColumn !== null && present.recordColumn !== recordColumn) return null;
  // Both conditions hold. No row meets two values of one column.
  const onlyWhere = { ...agreed.onlyWhere, ...present.onlyWhere };
  if (Object.entries(agreed.onlyWhere).some(([c, v]) => onlyWhere[c] !== v)) return null;
  return { name: agreed.name, columns, recordColumn, onlyWhere };
}

// --- Who may use a view -------------------------------------------------------

/** What a request claims: this person, in this app, through this view. */
export interface AskedView {
  readonly viewId: string;
  readonly viewerId: string;
  readonly appId: string;
}

/** A view that admits its viewer. */
export interface LibraryView extends AskedView {
  /** The person whose library the view opens. */
  readonly ownerId: string;
  readonly opens: ViewOffer;
}

/** The cloud could not read its views, so it can neither open nor refuse one. */
export class LibraryViewsUnavailable extends Error {
  constructor(cause: unknown) {
    super(LIBRARY_VIEWS_UNAVAILABLE_MESSAGE, { cause });
    this.name = "LibraryViewsUnavailable";
  }
}

type Db = Record<string, Record<string, unknown>>;
const compiler = postgresCompiler as unknown as import("kysely").Kysely<Db>;

export const VIEW_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const cache = new Map<string, { view: LibraryView; until: number }>();
const cacheKey = (asked: AskedView) => JSON.stringify([asked.viewerId, asked.appId, asked.viewId]);

/** Test seam: forget every view, as a new container does. */
export function __resetLibraryViewsForTests(): void {
  cache.clear();
}

/** Forget each view that one of these people gave or holds, right after a view ended. */
export function forgetViewsOf(personIds: readonly string[]): void {
  for (const [key, { view }] of cache) {
    if (personIds.includes(view.ownerId) || personIds.includes(view.viewerId)) cache.delete(key);
  }
}

/**
 * Whether the row names exactly this view, this viewer and this app. A wrong
 * row here would open a stranger's library past every later wall, so the code
 * compares again what the statement already asked for. An invitation has no
 * viewer and admits nobody.
 */
function admits(view: LibraryView, asked: AskedView): boolean {
  return (
    asked.viewerId !== "" &&
    view.ownerId !== "" &&
    view.viewId === asked.viewId &&
    view.viewerId === asked.viewerId &&
    view.appId === asked.appId
  );
}

/**
 * The view that a request asks for, or null when it does not open: the ID is
 * unknown, the view belongs to other people or to another app, or the app offers
 * no views any more. Every case gives the same answer. Throws
 * {@link LibraryViewsUnavailable} when the cloud cannot tell.
 *
 * `request-scope.ts` alone asks. It checked the viewer before, and checks
 * afterwards that the owner may use the app.
 */
export async function findLibraryView(
  asked: AskedView,
  openClient: OpenPlatformClient,
  options: { waitMs?: number } = {},
): Promise<LibraryView | null> {
  if (!VIEW_ID.test(asked.viewId)) return null;
  const askedAt = Date.now();
  const key = cacheKey(asked);
  const cached = cache.get(key);
  if (cached && askedAt < cached.until) return admits(cached.view, asked) ? cached.view : null;
  cache.delete(key);

  let view: LibraryView | null;
  try {
    view = await within(loadView(asked, openClient), options.waitMs);
  } catch (err) {
    console.error("[library-views] reading a view failed:", err);
    throw new LibraryViewsUnavailable(err);
  }
  if (!view || !admits(view, asked)) return null;
  // Only a view that opens stays in memory: a refusal would hold back somebody
  // who accepts in another container. The time counts from before the read.
  cache.set(key, { view, until: askedAt + LIBRARY_VIEWS_TTL_MS });
  return view;
}

async function loadView(
  asked: AskedView,
  openClient: OpenPlatformClient,
): Promise<LibraryView | null> {
  const client = await openClient();
  const { sql, parameters } = compiler
    .selectFrom(`${TABLE} as v`)
    .innerJoin(`${CLOUD_TABLES.appRegistry} as r`, "r.app_id", "v.app_id")
    .select(["v.id", "v.owner_user_id", "v.viewer_user_id", "v.app_id", "v.opens", "r.manifest"])
    .where("v.id", "=", asked.viewId)
    .where("v.viewer_user_id", "=", asked.viewerId)
    .where("v.app_id", "=", asked.appId)
    .compile();
  const { rows } = await withOccRetry("library-views", () => client.query(sql, [...parameters]));
  const row = rows[0];
  if (!row) return null;
  const agreed = offerOfInvitation(row.opens);
  const present = offerOfManifest(row.manifest);
  if (!agreed || !present) return null;
  // `String(null)` would be a name, so a missing person stays the empty one,
  // which admits nobody.
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    viewId: text(row.id),
    ownerId: text(row.owner_user_id),
    viewerId: text(row.viewer_user_id),
    appId: text(row.app_id),
    opens: overlapOf(agreed, present),
  };
}

// --- The closed list of reads -------------------------------------------------

/** `/data/library-views/<id>/<rest>` as the ID and `/<rest>`, or null for every other path. */
export function viewAddress(subPath: string): { viewId: string; path: string } | null {
  if (!subPath.startsWith(`${LIBRARY_VIEWS_ROUTE}/`)) return null;
  const rest = subPath.slice(LIBRARY_VIEWS_ROUTE.length + 1);
  const slash = rest.indexOf("/");
  return slash <= 0 ? null : { viewId: rest.slice(0, slash), path: rest.slice(slash) };
}

/**
 * One of the reads of a view. The data server builds each query from these
 * fields alone and never from the request.
 */
export type ViewRead =
  /** `GET /records`, as the parameters of `GET /data/records`. */
  | { readonly kind: "records"; readonly query: Readonly<Record<string, string>> }
  /** `POST /records/changes`, as the body of `POST /data/records/changes`. */
  | { readonly kind: "changes"; readonly body: string }
  /** `POST /records/file-urls`. */
  | { readonly kind: "file-urls"; readonly ids: readonly string[]; readonly expiresIn: number }
  /** `GET /app-rows/<table>`. `recordId` is set exactly for a table with a `recordColumn`. */
  | {
      readonly kind: "app-rows";
      readonly table: ViewTable;
      readonly recordId: string | null;
      readonly pageToken: string | null;
    };

/** The part of a view that decides about its reads. The scope of a view holds it. */
export type OpenView = Pick<LibraryView, "appId" | "opens">;

/** A read of the app's rows. */
export type AppRowsRead = Extract<ViewRead, { kind: "app-rows" }>;

export interface ViewRequest {
  readonly method: string;
  /** The path below the view, from {@link viewAddress}. */
  readonly path: string;
  readonly query: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

/**
 * The read that a request asks for, or null when no read has this method and
 * path, which the caller answers with 404. Throws an {@link ApiError} with 400
 * for a parameter that the read does not take.
 */
export function viewRead(request: ViewRequest, view: OpenView): ViewRead | null {
  const { method, path } = request;
  if (method === "GET" && path === "/records") return recordsRead(request.query, view);
  if (method === "POST" && path === "/records/changes") return changesRead(request.body, view);
  if (method === "POST" && path === "/records/file-urls") return fileUrlsRead(request.body);
  if (method === "GET" && path.startsWith("/app-rows/")) {
    const name = path.slice("/app-rows/".length);
    const table = view.opens.tables.find((t) => t.name === name);
    return table ? appRowsRead(table, request.query) : null;
  }
  return null;
}

const refuse = (message: string): never => {
  throw new ApiError(message, 400);
};

/** Refuse each name that the read does not take, and leave out the missing ones. */
function only<T>(
  given: Readonly<Record<string, T | undefined>>,
  names: readonly string[],
): Record<string, T> {
  const taken: Record<string, T> = {};
  for (const [name, value] of Object.entries(given)) {
    if (value === undefined) continue;
    if (!names.includes(name)) refuse(`"${name}" does not work in a view`);
    taken[name] = value;
  }
  return taken;
}

const INCLUDES = ["metadata", "labels", "stand-in-urls"];

/** The one value that a parameter takes in a view. */
function fixed(name: string, value: unknown, allowed: string): string {
  return value === allowed ? allowed : refuse(`${name} must be "${allowed}" in a view`);
}

function included(edges: unknown): string[] {
  const known = Array.isArray(edges) && edges.every((e) => INCLUDES.includes(e as string));
  return known ? (edges as string[]) : refuse(`include takes ${INCLUDES.join(", ")} in a view`);
}

const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function idsOf(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isId)) {
    return refuse(`${name} must be a list of record ids`);
  }
  return value.length > MAX_IDS
    ? refuse(`${name} must hold at most ${MAX_IDS} record ids`)
    : (value as string[]);
}

/** The label that marks the pictures which the app made of a record. */
const derivedLabel = (appId: string) => `${appId}/derived`;

function recordsRead(given: ViewRequest["query"], view: OpenView): ViewRead {
  const q = only(given, [
    "limit",
    "page_token",
    "order",
    "include",
    "where",
    "label",
    "notLabel",
    "variant",
  ]);
  const query: Record<string, string> = {
    // Only originals. Every crop, poster and movie of a live photo has a parent.
    where: JSON.stringify({ ...idFilter(q.where), parent_id: { is: null } }),
    // The labels of other apps are data of other apps.
    labelApps: view.appId,
  };
  if (q.limit !== undefined) query.limit = q.limit;
  if (q.page_token !== undefined) query.page_token = q.page_token;
  if (q.order !== undefined) query.order = fixed("order", q.order, LIBRARY_ORDER);
  if (q.include !== undefined) query.include = included(q.include.split(",")).join(",");
  if (q.label !== undefined) {
    const offered = view.opens.labelKeys.some((key) => q.label === `${view.appId}/${key}`);
    query.label = offered ? q.label : refuse("this view does not open that label");
  }
  for (const name of ["notLabel", "variant"]) {
    if (q[name] !== undefined) query[name] = fixed(name, q[name], derivedLabel(view.appId));
  }
  return { kind: "records", query };
}

/** `where` with `id` alone, as one ID or as `{ "in": [...] }`. */
function idFilter(where: string | undefined): { id?: string | { in: string[] } } {
  if (where === undefined) return {};
  const filter = parsed(where);
  if (isObject(filter) && Object.keys(filter).join() === "id") {
    const { id } = filter;
    if (isId(id)) return { id };
    if (isObject(id) && Object.keys(id).join() === "in") return { id: { in: idsOf(id.in, "id") } };
  }
  return refuse("where takes id alone in a view");
}

function bodyOf(text: string): Record<string, unknown> {
  const body = parsed(text);
  return isObject(body) ? body : refuse("the body must be a JSON object");
}

function changesRead(text: string, view: OpenView): ViewRead {
  const body = only(bodyOf(text), ["since", "limit", "include", "notLabel"]);
  if (body.include !== undefined) included(body.include);
  if (body.notLabel !== undefined) fixed("notLabel", body.notLabel, derivedLabel(view.appId));
  return { kind: "changes", body: JSON.stringify(body) };
}

function fileUrlsRead(text: string): ViewRead {
  const { ids, expiresIn = VIEW_FILE_URL_SECONDS } = only(bodyOf(text), ["ids", "expiresIn"]);
  // NaN and Infinity have no form in JSON, and 1e999 reads as Infinity.
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return refuse("expiresIn must be a positive number of seconds");
  }
  return {
    kind: "file-urls",
    ids: idsOf(ids, "ids"),
    expiresIn: Math.min(expiresIn, VIEW_FILE_URL_SECONDS),
  };
}

function appRowsRead(table: ViewTable, given: ViewRequest["query"]): ViewRead {
  if (table.recordColumn === null) {
    const { page_token: pageToken = null } = only(given, ["page_token"]);
    return { kind: "app-rows", table, recordId: null, pageToken };
  }
  const { record } = only(given, ["record"]);
  // Without this, one request would collect the rows of all records.
  if (!isId(record)) return refuse("record must name one record");
  return { kind: "app-rows", table, recordId: record, pageToken: null };
}

// --- The reads of records -----------------------------------------------------

/** A request to a route of the own library, on the session of the view. */
export interface PlainRequest {
  readonly method: "GET" | "POST";
  readonly subPath: "/data/records" | "/data/records/changes" | "/data/records/file-urls";
  readonly query: Readonly<Record<string, string>>;
  readonly body: string | undefined;
}

/** The route that answers a read of records, with the parameters of the closed list. */
export function plainRequestOf(read: Exclude<ViewRead, AppRowsRead>): PlainRequest {
  switch (read.kind) {
    case "records":
      return { method: "GET", subPath: "/data/records", query: read.query, body: undefined };
    case "changes":
      return { method: "POST", subPath: "/data/records/changes", query: {}, body: read.body };
    case "file-urls": {
      const { ids, expiresIn } = read;
      return {
        method: "POST",
        subPath: "/data/records/file-urls",
        query: {},
        body: JSON.stringify({ ids, expiresIn }),
      };
    }
  }
}

/** The changes that a view shows: of originals alone, as its list. */
export function changesOfView(plan: ChangesPlan, view: OpenView): ChangesPlan {
  const original = { column: "parent_id", predicate: { op: "is", value: null } } as const;
  return {
    ...plan,
    labelApps: view.appId,
    scope: { ...plan.scope, where: [...(plan.scope.where ?? []), original] },
  };
}

/** The labels that a view shows on each record: the offered keys of its app. */
export function labelsOfView<Id>(
  labels: ReadonlyMap<Id, RecordLabel[]>,
  view: OpenView,
): Map<Id, RecordLabel[]> {
  const shown = ({ appId, key }: RecordLabel) =>
    appId === view.appId && view.opens.labelKeys.includes(key);
  return new Map([...labels].map(([id, all]) => [id, all.filter(shown)]));
}

/**
 * The records among `records` whose files a view shows: an original, a smaller
 * version of one, and a picture that the app derived from one. A crop, the movie
 * of a live photo and every file below one of these stay closed.
 */
export async function recordsOfView(
  records: readonly DataRecord[],
  db: Pick<DatabaseAdapter, "query" | "getLabelsByRecordIds">,
  view: OpenView,
): Promise<DataRecord[]> {
  const children = records.filter((r) => r.parentId !== null);
  if (children.length === 0) return [...records];
  const parentIds = [...new Set(children.map((r) => r.parentId!))];
  const { records: originals } = await db.query({
    filters: [
      { field: "id", operator: "in", value: parentIds },
      { field: "deletedAt", operator: "isNull" },
    ],
    where: [{ column: "parent_id", predicate: { op: "is", value: null } }],
    limit: parentIds.length,
  });
  const ofOriginal = new Set<string>(originals.map((r) => r.id));
  const labels = await db.getLabelsByRecordIds(children.map((r) => r.id));
  const derived = derivedLabel(view.appId);
  return records.filter(
    (r) =>
      r.parentId === null ||
      (ofOriginal.has(r.parentId) &&
        (r.standInRole !== null ||
          (labels.get(r.id) ?? []).some((l) => `${l.appId}/${l.key}` === derived))),
  );
}

// --- The app's rows -----------------------------------------------------------

/** The one function of the app's own tables that a view uses, bound to the owner's library. */
export interface AppRowReader {
  query(
    table: string,
    params: { select: string; where: string; limit: string; page_token?: string },
  ): Promise<
    | { mode: "rows"; rows: readonly Record<string, unknown>[]; pageToken: string | null }
    | { mode: "aggregate" }
  >;
}

/**
 * The rows of one table of the app, with the listed columns alone. The query
 * comes from the list: its columns, its condition, and one record or one page.
 * The engine leaves deleted rows out and orders by the table's key.
 *
 * `showsRecord` says whether the view shows a record. Its row comes only then:
 * a photo that a device deleted can leave its caption behind.
 */
export async function readViewRows(
  read: AppRowsRead,
  reader: AppRowReader,
  showsRecord: (recordId: string) => Promise<boolean>,
): Promise<{ rows: Record<string, unknown>[]; page_token: string | null }> {
  const { table, recordId, pageToken } = read;
  if ((table.recordColumn === null) !== (recordId === null)) {
    throw new Error(`the read of ${table.name} does not fit its list`);
  }
  if (recordId !== null && !(await showsRecord(recordId))) return { rows: [], page_token: null };
  const answer = await reader.query(table.name, {
    select: table.columns.join(","),
    where: JSON.stringify({
      ...table.onlyWhere,
      ...(table.recordColumn === null ? {} : { [table.recordColumn]: recordId }),
    }),
    limit: String(ROWS_PER_PAGE),
    ...(pageToken === null ? {} : { page_token: pageToken }),
  });
  if (answer.mode !== "rows") throw new Error("a view reads rows");
  return {
    // A second time by the list, so no column slips in with the engine's answer.
    rows: answer.rows.map((row) =>
      Object.fromEntries(table.columns.filter((c) => c in row).map((c) => [c, row[c]])),
    ),
    page_token: answer.pageToken,
  };
}
