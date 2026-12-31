/**
 * Server-only client that talks to the local-data-server *as Starkeep Drive*.
 *
 * A browser can't hold Drive's HMAC secret, so all data access goes through
 * these server-side helpers: read Drive's `hmac_secret` from the local-data-
 * server's SQLite registry, sign each request, and call the LDS `/data/*`
 * endpoints. The LDS then enforces `appCanRead(starkeep-drive)` — which, via
 * Drive's all-access (User-Data-Owner) grant, spans every extension plus the
 * Drive-only `other` catch-all. No bypass: Drive reads through the exact same
 * per-app access path as any installed app.
 */

import {
  FILES_STAY_HERE_MESSAGE,
  LOCAL_TABLES,
  type LibrarySync,
} from "@starkeep/protocol-primitives";
import { DatabaseSync } from "node:sqlite";
import { dataDbPath, signRequest } from "@starkeep/app-client";
import {
  DummyDriver,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";

// Compile-only Kysely instance (DummyDriver never executes); statements run
// synchronously through node:sqlite. Local to this file because the drive app
// is bundled by Turbopack, which can't consume @starkeep/storage-sqlite's
// live TS source (where the shared compiler lives).
const sqliteCompiler = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

const DRIVE_APP_ID = "starkeep-drive";
const DATA_DB_PATH = dataDbPath();
// Follows the data server's own port variable, which admin-web passes down when
// it spawns Drive, so a second Starkeep instance on this machine reaches its own
// data server. The e2e harness sets the full URL.
export const LDS_URL =
  process.env.STARKEEP_LOCAL_DATA_SERVER_URL ??
  `http://127.0.0.1:${process.env.STARKEEP_PORT || "9820"}`;

/**
 * Read Drive's HMAC secret from the local-data-server's SQLite registry.
 * Opened read-only with a short busy_timeout and closed immediately, so a
 * concurrent LDS write doesn't fail this read (the LDS DB is not in WAL mode).
 */
function readDriveSecret(): string | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(DATA_DB_PATH, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000");
    const query = sqliteCompiler
      .selectFrom(LOCAL_TABLES.appRegistry)
      .select("hmac_secret")
      .where("app_id", "=", DRIVE_APP_ID)
      .where("status", "=", "active")
      .compile();
    const row = db.prepare(query.sql).get(...(query.parameters as string[])) as
      | { hmac_secret: string }
      | undefined;
    return row?.hmac_secret ?? null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * Build the signed headers for a GET to the local-data-server as Drive.
 *
 * `signRequest` from `@starkeep/app-client`, not a local `createHmac`. This
 * used to hand-roll the input string and the three header names, which agreed
 * with the package by luck and by review rather than by construction — and an
 * app that reimplements the platform's mechanics instead of calling them is
 * the shape that produced the August exposure, in first-party code.
 *
 * `path` may carry a query string; `signRequest` canonicalizes it the way the
 * LDS verifier does — pathname only, percent-decoded. The hand-rolled version
 * stripped the query but did not decode, so an encoded path would have signed
 * something the verifier never computes.
 */
function signedDriveGetHeaders(secret: string, path: string): Record<string, string> {
  return signRequest({
    appId: DRIVE_APP_ID,
    hmacSecret: secret,
    method: "GET",
    path,
  });
}

export class DriveNotInstalledError extends Error {
  constructor() {
    super(
      "Starkeep Drive is not installed locally (no hmac_secret in the local-data-server registry). Is the local-data-server running?",
    );
    this.name = "DriveNotInstalledError";
  }
}

/**
 * GET a local-data-server `/data/*` path signed as Starkeep Drive. The HMAC
 * binds method + path + timestamp (empty body for GET), matching the LDS
 * `validateAppHmac`.
 */
async function ldsGet<T>(path: string): Promise<T> {
  const secret = readDriveSecret();
  if (!secret) throw new DriveNotInstalledError();
  const res = await fetch(`${LDS_URL}${path}`, {
    headers: signedDriveGetHeaders(secret, path),
    cache: "no-store",
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`local-data-server ${path} → ${res.status} ${res.statusText} ${body}`);
  }
  return (await res.json()) as T;
}

export interface DriveRecord {
  id: string;
  kind: string;
  /** The record's file extension (e.g. "jpg", "md", "xyz"). */
  type: string;
  /** Derived organizational category (e.g. "image", "document", "other"). */
  category: string;
  origin_app_id: string;
  created_at: string;
  updated_at: string;
  version: number;
  content_hash: string | null;
  object_storage_key: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  original_filename: string | null;
  parent_id: string | null;
  /** Null on a live record; the moment of deletion on a tombstone. */
  deleted_at?: string | null;
  /** Whether this computer holds the file: "instant" when it does. */
  availability?: { state: CloudAvailabilityState };
}

/** One page of a list, and the token that continues it after its last record. */
export interface ListPage<R> {
  records: R[];
  /** Null when the list ends here. */
  nextCursor: string | null;
}

/** The data server's and the cloud's ceiling for one page. */
export const LIST_LIMIT = 500;

/**
 * A page of a list, the most recently changed records first. The token names
 * the last record rather than a number, so a change between two pages neither
 * skips a record nor repeats one.
 */
function newestFirst(limit: number, token: string | null, type?: string): URLSearchParams {
  const qs = new URLSearchParams({
    limit: String(limit),
    order: JSON.stringify([{ col: "updated_at", dir: "desc" }]),
  });
  // The type filter is a `where` clause rather than a named parameter: one
  // grammar answers both data planes, and a record type is an ordinary
  // equality over a column of `common_data.records`.
  if (type) qs.set("where", JSON.stringify({ type }));
  if (token) qs.set("page_token", token);
  return qs;
}

/** A page of this computer's records. */
export async function listRecords(
  limit: number,
  token: string | null,
  type?: string,
): Promise<ListPage<DriveRecord>> {
  return ldsGet(`/data/records?${newestFirst(limit, token, type).toString()}`);
}

/**
 * How many files the list shows of each type. `/data/types` counts previews as
 * well, which the list leaves out. Without a limit, the answer names at most 50
 * types in the cloud and 100 here.
 */
const COUNT_BY_TYPE = new URLSearchParams({
  select: "type",
  aggregate: JSON.stringify({ count: { fn: "count" } }),
  limit: String(LIST_LIMIT),
}).toString();

export interface TypeCount {
  type: string;
  count: number;
}

export async function countTypes(): Promise<TypeCount[]> {
  const { groups } = await ldsGet<{ groups: TypeCount[] }>(`/data/records?${COUNT_BY_TYPE}`);
  return groups;
}

/**
 * How many records one request names. The IDs travel in the address, whose
 * length the cloud limits, and the cloud checks its storage for each of them.
 */
export const ID_BATCH = 100;

function byIds(ids: readonly string[]): URLSearchParams {
  return new URLSearchParams({
    limit: String(ID_BATCH),
    where: JSON.stringify({ id: { in: ids } }),
  });
}

/** At most {@link ID_BATCH} records of this computer, deleted ones included. */
export async function localRecordsByIds(ids: readonly string[]): Promise<DriveRecord[]> {
  if (ids.length === 0) return [];
  const qs = byIds(ids);
  qs.set("deleted", "include");
  const { records } = await ldsGet<{ records: DriveRecord[] }>(`/data/records?${qs.toString()}`);
  return records;
}

/**
 * The library's promise about a deleted item: how long it stays recoverable, and
 * how long its bytes stay.
 *
 * `retention_days: null` means this node cannot read the deployment's settings, so
 * it does not know the value. A Trash view then shows no date rather than
 * a date it made up, and the reaper reaps nothing.
 */
export interface TrashPolicy {
  retention_days: number | null;
  default_retention_days: number;
  knows_library_value: boolean;
}

export async function getTrashPolicy(): Promise<TrashPolicy> {
  return ldsGet<TrashPolicy>("/data/trash");
}

/**
 * A page of the deleted records, newest deletion first: a deletion is a
 * record's last change.
 *
 * `deleted=only` is the server's own parameter rather than a `where` clause: no
 * caller can name `deleted_at`, which is what keeps the reading from being
 * contradicted. The same request with `updated_after=` is an app's delete feed.
 */
export async function listDeletedRecords(
  limit: number,
  token: string | null,
): Promise<ListPage<DriveRecord>> {
  const qs = newestFirst(limit, token);
  qs.set("deleted", "only");
  return ldsGet(`/data/records?${qs.toString()}`);
}

/**
 * Take one delete back, through the planner pair the delete itself used.
 *
 * Exact inside the retention window, because nothing was destroyed: the reaper
 * performs every hard delete and it has not run on this item yet.
 */
export async function restoreRecord(id: string): Promise<{ ids: string[] }> {
  const secret = readDriveSecret();
  if (!secret) throw new DriveNotInstalledError();
  const path = `/data/records/${encodeURIComponent(id)}/restore`;
  const res = await fetch(`${LDS_URL}${path}`, {
    method: "POST",
    headers: {
      ...signRequest({ appId: DRIVE_APP_ID, hmacSecret: secret, method: "POST", path, body: "" }),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const parsed = JSON.parse(body) as { error?: string; detail?: string };
      message = parsed.detail ?? parsed.error ?? message;
    } catch {
      /* non-JSON body */
    }
    throw new Error(message);
  }
  return JSON.parse(body) as { ids: string[] };
}

/** A local-data-server answer that was not 2xx, with the status kept for the caller. */
export class LdsResponseError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LdsResponseError";
  }
}

/**
 * Send a request to a local-data-server `/data/*` path signed as Starkeep
 * Drive, with an optional JSON body. The HMAC binds the method, the path and
 * the body, as `restoreRecord` does above. A non-2xx answer throws
 * {@link LdsResponseError} with the server's own message.
 */
async function ldsSend<T>(method: string, path: string, body?: unknown): Promise<T> {
  const secret = readDriveSecret();
  if (!secret) throw new DriveNotInstalledError();
  const bodyless = method === "GET" || method === "DELETE";
  const bodyStr = bodyless ? undefined : JSON.stringify(body ?? {});
  const res = await fetch(`${LDS_URL}${path}`, {
    method,
    headers: {
      ...signRequest({
        appId: DRIVE_APP_ID,
        hmacSecret: secret,
        method,
        path,
        ...(bodyStr === undefined ? {} : { body: bodyStr }),
      }),
      ...(bodyStr === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(bodyStr === undefined ? {} : { body: bodyStr }),
    cache: "no-store",
  });
  const text = await res.text();
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const parsed = JSON.parse(text) as { error?: string; detail?: string };
      message = parsed.detail ?? parsed.error ?? message;
    } catch {
      /* non-JSON body */
    }
    throw new LdsResponseError(res.status, message);
  }
  return JSON.parse(text) as T;
}

/** A public link as the platform's owner routes answer it. */
export interface PublicShare {
  id: string;
  linkToken: string;
  source: { kind: "label"; key: string; value: string } | { kind: "record"; recordId: string };
  serves: "stand-in" | "original";
  title: string;
  createdAtMs: number;
  expiresAtMs: number | null;
}

/**
 * The cloud's main address, which every answer with a public link carries: the
 * custom domain once the cloud answers there. An older cloud names none.
 */
interface NamesMainAddress {
  mainBaseUrl?: string;
}

/** One public link, with the cloud's main address. */
export type PublicShareAnswer = { publicShare: PublicShare } & NamesMainAddress;

/**
 * Drive's public links. They live in the cloud alone; the local data server
 * forwards `/data/public-shares` there with this computer's sign-in.
 * `mayPublish` is the admin-web switch.
 */
export async function listPublicShares(): Promise<
  { publicShares: PublicShare[]; mayPublish: boolean } & NamesMainAddress
> {
  return ldsSend("GET", "/data/public-shares");
}

export async function createPublicShare(input: {
  recordId: string;
  serves: "stand-in" | "original";
  title: string;
  lifetime: string;
}): Promise<PublicShareAnswer> {
  return ldsSend("POST", "/data/public-shares", {
    source: { kind: "record", recordId: input.recordId },
    serves: input.serves,
    title: input.title,
    lifetime: input.lifetime,
  });
}

export async function updatePublicShare(
  id: string,
  change: { title?: string; lifetime?: string; rotateLink?: true },
): Promise<PublicShareAnswer> {
  return ldsSend("PATCH", `/data/public-shares/${encodeURIComponent(id)}`, change);
}

export async function deletePublicShare(id: string): Promise<void> {
  await ldsSend("DELETE", `/data/public-shares/${encodeURIComponent(id)}`);
}

export interface FileUrl {
  url: string;
  source: "local" | "remote";
  mimeType: string | null;
  sizeBytes: number | null;
  expiresIn: number;
}

/**
 * Resolve a record's bytes to a fetchable URL via the LDS `file-url` route,
 * signed as Drive. The LDS returns a short-lived token URL when the file is on
 * this device (`source: "local"`) or a signed remote URL when it lives only in
 * object storage. Either way the returned URL needs no further auth, so the
 * browser can follow it directly. Throws if the record has no attached file.
 */
export async function getFileUrl(id: string): Promise<FileUrl> {
  return ldsGet<FileUrl>(`/data/records/${encodeURIComponent(id)}/file-url`);
}

/** The fields of one record that decide how Drive serves its bytes. */
export interface RecordServeFacts {
  id: string;
  type: string;
  mime_type: string | null;
}

/**
 * Read one record through the data server's `GET /data/records/:id`, signed as
 * Drive. The file route takes the type it serves the bytes under from here,
 * never from its link, which any website can change.
 */
export async function getRecord(id: string): Promise<RecordServeFacts> {
  const { record } = await ldsGet<{ record: RecordServeFacts }>(
    `/data/records/${encodeURIComponent(id)}`,
  );
  return record;
}

/**
 * The cloud-data-server's record shape is a subset of the local one — notably
 * it omits `origin_app_id`, `kind` and the local file `path`. For a merge we
 * only rely on the fields both sides share (`id`, `type`, sizes, hashes).
 */
export type CloudRecord = Pick<
  DriveRecord,
  | "id"
  | "type"
  | "category"
  | "created_at"
  | "updated_at"
  | "version"
  | "content_hash"
  | "object_storage_key"
  | "mime_type"
  | "size_bytes"
  | "original_filename"
  | "parent_id"
> & {
  /**
   * Whether the cloud can serve the bytes now. The cloud's listing carries it
   * for every record. `unchecked` marks an answer whose check failed. The plain
   * list never checks: only {@link cloudRecordsByIds} does.
   */
  availability?: { state: CloudAvailabilityState; unchecked?: true };
  /**
   * The original's sizes, on a photo or a video. A size with a record that is
   * not the original's own is a stand-in the cloud holds.
   */
  stand_ins?: {
    sizes: ReadonlyArray<{ role: string; record_id: string | null }>;
  };
};

export type CloudAvailabilityState =
  | "instant"
  | "restoring"
  | "archived"
  | "absent"
  | "awaiting-upload";

/** Thrown when the cloud is unreachable/unconfigured (LDS replied 5xx). */
export class CloudUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudUnavailableError";
  }
}

/** The account has no common data, so its files stay on this computer. */
export class FilesStayHereError extends Error {
  constructor() {
    super(FILES_STAY_HERE_MESSAGE);
    this.name = "FilesStayHereError";
  }
}

/** Whether the account that the computer syncs as has no library in the cloud. */
async function filesStayHere(): Promise<boolean> {
  try {
    const { library } = await ldsGet<{ library?: LibrarySync }>("/sync/status");
    return library?.syncs === false;
  } catch {
    return false;
  }
}

async function ldsGetCloud<T>(path: string): Promise<T> {
  const secret = readDriveSecret();
  if (!secret) throw new DriveNotInstalledError();
  const res = await fetch(`${LDS_URL}${path}`, {
    headers: signedDriveGetHeaders(secret, path),
    cache: "no-store",
  });
  const body = await res.text();
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const parsed = JSON.parse(body) as { error?: string };
      if (parsed.error) message = parsed.error;
    } catch {
      /* non-JSON body */
    }
    if (await filesStayHere()) throw new FilesStayHereError();
    // 5xx here means "cloud not configured / not signed in / unreachable" —
    // surface it softly so the caller can still render the local view.
    if (res.status >= 500) throw new CloudUnavailableError(message);
    throw new Error(message);
  }
  return JSON.parse(body) as T;
}

/** A page of the cloud's records, as many as one request carries. */
export async function listCloudRecords(
  token: string | null,
  type?: string,
): Promise<ListPage<CloudRecord>> {
  return ldsGetCloud(`/cloud/data/records?${newestFirst(LIST_LIMIT, token, type).toString()}`);
}

/**
 * At most {@link ID_BATCH} records of the cloud, after the cloud checked that it
 * holds each file. The check comes with the stand-ins' addresses, which Drive
 * does not use.
 */
export async function cloudRecordsByIds(ids: readonly string[]): Promise<CloudRecord[]> {
  if (ids.length === 0) return [];
  const qs = byIds(ids);
  qs.set("include", "stand-in-urls");
  const { records } = await ldsGetCloud<{ records: CloudRecord[] }>(
    `/cloud/data/records?${qs.toString()}`,
  );
  return records;
}

export async function countCloudTypes(): Promise<TypeCount[]> {
  const { groups } = await ldsGetCloud<{ groups: TypeCount[] }>(
    `/cloud/data/records?${COUNT_BY_TYPE}`,
  );
  return groups;
}
