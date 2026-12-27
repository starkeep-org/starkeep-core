/**
 * App shared data: the entries that all users of your app read and change
 * together, and the names of these people.
 *
 * Your app declares the tables under `infraRequirements.appSharedData` in its
 * manifest and gives each table a rule. The cloud takes the author of an entry
 * from the sign-in and checks the rule at every change, so a changed page
 * cannot get around it.
 *
 * Call these functions on your app's server, with the token of the signed-in
 * person. The entries live in the cloud only. On a computer, every call reports
 * `cloudRequired`. A call throws when no answer arrives, as `fetch` does.
 */

import { ENTRY_TOO_LARGE, EVERYONE_SET_ID, NOT_AUTHOR } from "@starkeep/protocol-primitives";
import { loadAppCredentials, type AppCredentials } from "./credentials";
import { signedFetch, USER_TOKEN_HEADER } from "./sign";

/** The signed-in person a call acts for. */
export interface SharedDataCaller {
  userToken: string | null;
  creds?: AppCredentials;
}

/**
 * Why the cloud refused a call.
 *
 * - `not-author`: another person added the entry, and the table's rule is "author".
 * - `changed`: the entry changed since the read that `ifUpdatedAt` names.
 * - `missing`: no entry has the key, or somebody deleted it.
 * - `too-large`: the entry would hold more than 16 KiB. `error` names the limit.
 * - `other`: everything else. `status` and `error` say what.
 */
export type SharedDataRefusal = "not-author" | "changed" | "missing" | "too-large" | "other";

/** How a call ended. */
export type SharedDataResult<T> =
  | { ok: true; value: T }
  | { ok: false; cloudRequired: true }
  | {
      ok: false;
      cloudRequired: false;
      reason: SharedDataRefusal;
      status: number;
      error: string;
    };

/** An entry: the columns of the table, and what Starkeep keeps beside them. */
export interface SharedEntry {
  [column: string]: unknown;
  /** The ID of the person who added the entry. {@link listPeople} has the name. */
  created_by: string;
  /** Pass it as `ifUpdatedAt` to change the entry only if nobody else did. */
  updated_at: string;
}

/** The query grammar of `GET /app-data/db/<table>`, for whole entries. */
export interface SharedEntryQuery {
  where?: Readonly<Record<string, unknown>>;
  order?: readonly { readonly col: string; readonly dir?: "asc" | "desc" }[];
  limit?: number;
  /** The `pageToken` of the page before. */
  pageToken?: string | null;
}

export interface SharedEntryPage {
  entries: SharedEntry[];
  /** Ask for the next page with it. Null on the last page. */
  pageToken: string | null;
}

/** A person who uses the app, or who added an entry. */
export interface Person {
  id: string;
  /** Null when no admin typed a name for the person. */
  name: string | null;
}

/** The columns of a table's key, with their values. */
type Key = Readonly<Record<string, unknown>>;

/** The address of what all users of the app keep together. */
export const SET = `/app-data/sets/${EVERYONE_SET_ID}`;
const tablePath = (table: string) => `${SET}/db/${encodeURIComponent(table)}`;

/** A request that changes something, or one that needs a body. */
interface Write {
  method: "POST" | "PATCH" | "DELETE";
  body?: unknown;
}

/** One signed request for a person. `appServer` marks it as one of the app's own server code. */
export async function ask(
  appId: string,
  path: string,
  caller: SharedDataCaller,
  write?: Write,
  { appServer = false }: { appServer?: boolean } = {},
): Promise<{ status: number; body: unknown }> {
  const creds = caller.creds ?? (await loadAppCredentials(appId));
  if (!creds) throw new Error(`${appId} is not installed on this surface`);
  const res = await signedFetch(creds, path, {
    method: write?.method ?? "GET",
    appServer,
    headers: {
      ...(caller.userToken ? { [USER_TOKEN_HEADER]: caller.userToken } : {}),
      ...(write?.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(write?.body === undefined ? {} : { body: JSON.stringify(write.body) }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function call<T>(
  appId: string,
  path: string,
  caller: SharedDataCaller,
  read: (body: unknown) => T,
  write?: Write,
): Promise<SharedDataResult<T>> {
  const { status, body } = await ask(appId, path, caller, write);
  return status < 300 ? { ok: true, value: read(body) } : refusalOf(status, body);
}

function refusalOf(status: number, body: unknown): SharedDataResult<never> {
  const { code, skipped, error } = (body ?? {}) as Record<string, unknown>;
  // A row's 404 says "missing". Any other 404 means that the server does not
  // know the address: a computer's data server, or a cloud without the app's
  // shared tables.
  const unknownAddress = status === 404 && skipped !== "missing";
  const inCloud = process.env.STARKEEP_APP_CLIENT_MODE === "cloud";
  if ((status === 501 && code === "cloud-required") || (unknownAddress && !inCloud)) {
    return { ok: false, cloudRequired: true };
  }
  const reason: SharedDataRefusal =
    status === 403 && code === NOT_AUTHOR
      ? "not-author"
      : status === 409
        ? "changed"
        : skipped === "missing"
          ? "missing"
          : status === 400 && code === ENTRY_TOO_LARGE
            ? "too-large"
            : "other";
  return {
    ok: false,
    cloudRequired: false,
    reason,
    status,
    error: unknownAddress
      ? "The cloud keeps no shared entries for this app. Its Starkeep may need an update."
      : typeof error === "string"
        ? error
        : `The cloud answered ${status}`,
  };
}

/** One page of a shared table's entries, whoever added them. */
export async function listSharedEntries(
  appId: string,
  table: string,
  caller: SharedDataCaller,
  query: SharedEntryQuery = {},
): Promise<SharedDataResult<SharedEntryPage>> {
  const params = new URLSearchParams();
  if (query.where) params.set("where", JSON.stringify(query.where));
  if (query.order) params.set("order", JSON.stringify(query.order));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.pageToken) params.set("page_token", query.pageToken);
  const search = params.size > 0 ? `?${params}` : "";
  return call(appId, `${tablePath(table)}${search}`, caller, (body) => {
    const page = body as { rows: SharedEntry[]; page_token: string | null };
    return { entries: page.rows, pageToken: page.page_token };
  });
}

/**
 * Add an entry under an ID that no entry has yet, such as a
 * `crypto.randomUUID()`. The signed-in person becomes its author.
 *
 * `added: false` says that an entry holds the ID, or a deleted one did. After a
 * lost answer, send the same entry again, and read `found: "live"` as success.
 */
export async function addSharedEntry(
  appId: string,
  table: string,
  row: Readonly<Record<string, unknown>>,
  caller: SharedDataCaller,
): Promise<SharedDataResult<{ added: true } | { added: false; found: "live" | "deleted" }>> {
  const read = (body: unknown) => {
    const { skipped } = body as { skipped?: "live" | "deleted" };
    return skipped === undefined
      ? { added: true as const }
      : { added: false as const, found: skipped };
  };
  return call(appId, tablePath(table), caller, read, {
    method: "POST",
    body: { row, ifAbsent: true },
  });
}

/**
 * Store an entry, over the one that holds its ID, or over a deleted one. Name
 * every column: one that `row` leaves out keeps its stored value, also the value
 * of a deleted entry. The author stays the person who added the ID first. To
 * change some columns, use {@link changeSharedEntry}, which never brings back a
 * deleted entry.
 */
export async function putSharedEntry(
  appId: string,
  table: string,
  row: Readonly<Record<string, unknown>>,
  caller: SharedDataCaller,
): Promise<SharedDataResult<null>> {
  return call(appId, tablePath(table), caller, () => null, { method: "POST", body: { row } });
}

/** Change the named columns of one entry. `key` names every column of the table's key. */
export async function changeSharedEntry(
  appId: string,
  table: string,
  key: Key,
  patch: Readonly<Record<string, unknown>>,
  caller: SharedDataCaller,
  options: { ifUpdatedAt?: string } = {},
): Promise<SharedDataResult<null>> {
  return call(appId, tablePath(table), caller, () => null, {
    method: "PATCH",
    body: { where: key, patch, ...options },
  });
}

/** Delete one entry. A repeated deletion succeeds. */
export async function deleteSharedEntry(
  appId: string,
  table: string,
  key: Key,
  caller: SharedDataCaller,
  options: { ifUpdatedAt?: string } = {},
): Promise<SharedDataResult<null>> {
  return call(appId, tablePath(table), caller, () => null, {
    method: "DELETE",
    body: { where: key, ...options },
  });
}

/**
 * The people with a name who may use the app. With `ids`, exactly these people,
 * also ones who no longer use the app: pass the `created_by` of the entries on
 * the page. The answer names each of them once.
 */
export async function listPeople(
  appId: string,
  caller: SharedDataCaller,
  options: { ids?: readonly string[] } = {},
): Promise<SharedDataResult<Person[]>> {
  if (options.ids?.length === 0) return { ok: true, value: [] };
  // Each ID once, because a page names an author at every entry, and the IDs
  // stand in the address, which must stay short.
  const ids = options.ids && [...new Set(options.ids)];
  const search = ids ? `?ids=${ids.map(encodeURIComponent).join(",")}` : "";
  return call(appId, `${SET}/people${search}`, caller, (body) =>
    (body as { id: string; name?: string }[]).map(({ id, name }) => ({ id, name: name ?? null })),
  );
}
