/**
 * App shared data: the entries that all users of your app read and change
 * together, and the names of these people.
 *
 * Your app declares the tables under `infraRequirements.appSharedData` in its
 * manifest and gives each table a rule. The cloud takes the author of an entry
 * from the sign-in and checks the rule at every change, so a changed page
 * cannot get around it.
 *
 * The entries of a table with `"in": "groups"` belong to groups, and each group
 * has its own people: see {@link listGroups}. Name the group in the caller for
 * every call about such a table.
 *
 * Call these functions on your app's server, with the token of the signed-in
 * person. On a computer, every call there reports `cloudRequired`, because the
 * entries live in the cloud.
 *
 * A browser can keep a copy of the tables with `"offline": true`. Your page calls
 * the same functions from `@starkeep/app-client/browser/shared-data` and names the
 * copy, also without a connection. The cloud may refuse a change later, and
 * {@link listRefusedChanges} names each change that it did not take.
 *
 * A call throws when no answer arrives, as `fetch` does.
 */

import {
  APP_NOT_ALLOWED,
  ENTRY_TOO_LARGE,
  EVERYONE_SET_ID,
  GROUP_EXISTS,
  NOT_AUTHOR,
  NOT_OWNER,
  NOT_STORED,
  PARENT_DELETED,
  READ_ONLY,
} from "@starkeep/protocol-primitives";
import type { AppCredentials } from "./credentials";
import { isGroupId } from "./group-id";
import { signedAsk } from "./signed-ask";

/** The signed-in person for whom your app's server calls. */
export interface SharedDataCaller {
  userToken: string | null;
  creds?: AppCredentials;
  /**
   * The ID of the group that the call is about. Leave it out for the entries and the
   * files of all users.
   */
  group?: string;
}

/** A page of your app, which reads and changes the browser's copy. */
export interface CopyCaller {
  /** The client of `openOfflineData`. */
  copy: { fetch(path: string, init?: RequestInit): Promise<Response> };
  /** As in {@link SharedDataCaller}. */
  group?: string;
}

/** For whom a call acts. */
type EntriesCaller = SharedDataCaller | CopyCaller;

/**
 * Why a call was refused.
 *
 * - `not-author`: another person added the entry, and the table's rule is "author".
 * - `changed`: the entry changed since the read that `ifUpdatedAt` names.
 * - `missing`: no entry has the key, or somebody deleted it.
 * - `parent-deleted`: somebody deleted what the entry belongs to, such as the task of a comment.
 * - `too-large`: the entry would hold more than 16 KiB. `error` names the limit.
 * - `not-allowed`: the person's account may not use the app.
 * - `not-stored`: the browser could not keep the change, as on a full disk.
 * - `read-only`: the person can only read the group.
 * - `not-owner`: only the owner of the group may change its people or delete it.
 * - `no-group`: the group does not exist for the person. Its owner took the person off
 *   the list or deleted it, no group has the ID, or the text is no group's ID.
 * - `group-exists`: another group has the ID, or had it.
 * - `other`: everything else. `status` and `error` say what.
 */
export type SharedDataRefusal =
  | "not-author"
  | "changed"
  | "missing"
  | "parent-deleted"
  | "too-large"
  | "not-allowed"
  | "not-stored"
  | "read-only"
  | "not-owner"
  | "no-group"
  | "group-exists"
  | "other";

/** The refusals that a code names, each with its status. */
const REASONS: Readonly<Record<string, SharedDataRefusal>> = {
  [`403 ${NOT_AUTHOR}`]: "not-author",
  [`403 ${APP_NOT_ALLOWED}`]: "not-allowed",
  [`409 ${PARENT_DELETED}`]: "parent-deleted",
  [`400 ${ENTRY_TOO_LARGE}`]: "too-large",
  [`507 ${NOT_STORED}`]: "not-stored",
  [`403 ${READ_ONLY}`]: "read-only",
  [`403 ${NOT_OWNER}`]: "not-owner",
  [`409 ${GROUP_EXISTS}`]: "group-exists",
};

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
/** The address of a group. */
export const groupPath = (group: string) => `/app-data/sets/${encodeURIComponent(group)}`;
/** The address of what the caller names: a group, or all users of the app. */
export const setPath = ({ group }: EntriesCaller) => (group === undefined ? SET : groupPath(group));
const tablePath = (table: string, caller: EntriesCaller) =>
  `${setPath(caller)}/db/${encodeURIComponent(table)}`;

/** A request that changes something, or one that needs a body. */
interface Write {
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
}

/** One request for a person, signed or to the browser's copy. `appServer` marks it as one of the app's own server code. */
export async function ask(
  appId: string,
  path: string,
  caller: EntriesCaller,
  write?: Write,
  { appServer = false }: { appServer?: boolean } = {},
): Promise<{ status: number; body: unknown }> {
  const init = {
    method: write?.method ?? "GET",
    headers:
      write?.body === undefined
        ? ({} as Record<string, string>)
        : { "Content-Type": "application/json" },
    ...(write?.body === undefined ? {} : { body: JSON.stringify(write.body) }),
  };
  const res =
    "copy" in caller
      ? await caller.copy.fetch(path, init)
      : await signedAsk(appId, path, caller, { ...init, appServer });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * Whether the caller names something that is no group. Such a text would reach
 * another address: `groups` stands for all groups of the person, and
 * `set-everyone` for the entries of all users.
 */
export const namesNoGroup = ({ group }: EntriesCaller) => group !== undefined && !isGroupId(group);

/** The answer about a group that is not there for the person. */
export const NO_GROUP = {
  ok: false,
  cloudRequired: false,
  reason: "no-group",
  status: 404,
  error: "This group is not there",
} as const;

export async function call<T>(
  appId: string,
  path: string,
  caller: EntriesCaller,
  read: (body: unknown) => T,
  write?: Write,
): Promise<SharedDataResult<T>> {
  if (namesNoGroup(caller)) return NO_GROUP;
  const { status, body } = await ask(appId, path, caller, write);
  return status < 300 ? { ok: true, value: read(body) } : refusalOf(status, body, caller);
}

function refusalOf(status: number, body: unknown, caller: EntriesCaller): SharedDataResult<never> {
  const ofGroup = caller.group !== undefined;
  const { code, skipped, error } = (body ?? {}) as Record<string, unknown>;
  // A row's 404 says "missing". Any other 404 means that the server does not
  // know the address: a computer's data server, or a cloud without the app's
  // shared tables.
  const unknownAddress = status === 404 && skipped !== "missing";
  // A page has no environment, and a copy has the cloud behind it.
  const inCloud = "copy" in caller || process.env.STARKEEP_APP_CLIENT_MODE === "cloud";
  if ((status === 501 && code === "cloud-required") || (unknownAddress && !inCloud)) {
    return { ok: false, cloudRequired: true };
  }
  const known = REASONS[`${status} ${String(code)}`];
  const reason: SharedDataRefusal =
    known ??
    (status === 409
      ? "changed"
      : skipped === "missing"
        ? "missing"
        : unknownAddress && ofGroup
          ? "no-group"
          : "other");
  return {
    ok: false,
    cloudRequired: false,
    reason,
    status,
    error: unknownAddress
      ? ofGroup
        ? NO_GROUP.error
        : "The cloud keeps no shared entries for this app. Its Starkeep may need an update."
      : typeof error === "string"
        ? error
        : `The cloud answered ${status}`,
  };
}

/** One page of a shared table's entries, whoever added them. */
export async function listSharedEntries(
  appId: string,
  table: string,
  caller: EntriesCaller,
  query: SharedEntryQuery = {},
): Promise<SharedDataResult<SharedEntryPage>> {
  return readPage<SharedEntry>(appId, tablePath(table, caller), caller, query);
}

export async function readPage<E extends SharedEntry>(
  appId: string,
  path: string,
  caller: EntriesCaller,
  query: SharedEntryQuery,
): Promise<SharedDataResult<{ entries: E[]; pageToken: string | null }>> {
  const params = new URLSearchParams();
  if (query.where) params.set("where", JSON.stringify(query.where));
  if (query.order) params.set("order", JSON.stringify(query.order));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.pageToken) params.set("page_token", query.pageToken);
  const search = params.size > 0 ? `?${params}` : "";
  return call(appId, `${path}${search}`, caller, (body) => {
    const page = body as { rows: E[]; page_token: string | null };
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
  caller: EntriesCaller,
): Promise<SharedDataResult<{ added: true } | { added: false; found: "live" | "deleted" }>> {
  const read = (body: unknown) => {
    const { skipped } = body as { skipped?: "live" | "deleted" };
    return skipped === undefined
      ? { added: true as const }
      : { added: false as const, found: skipped };
  };
  return call(appId, tablePath(table, caller), caller, read, {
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
  caller: EntriesCaller,
): Promise<SharedDataResult<null>> {
  return call(appId, tablePath(table, caller), caller, () => null, {
    method: "POST",
    body: { row },
  });
}

/** Change the named columns of one entry. `key` names every column of the table's key. */
export async function changeSharedEntry(
  appId: string,
  table: string,
  key: Key,
  patch: Readonly<Record<string, unknown>>,
  caller: EntriesCaller,
  options: { ifUpdatedAt?: string } = {},
): Promise<SharedDataResult<null>> {
  return call(appId, tablePath(table, caller), caller, () => null, {
    method: "PATCH",
    body: { where: key, patch, ...options },
  });
}

/** Delete one entry. A repeated deletion succeeds. */
export async function deleteSharedEntry(
  appId: string,
  table: string,
  key: Key,
  caller: EntriesCaller,
  options: { ifUpdatedAt?: string } = {},
): Promise<SharedDataResult<null>> {
  return call(appId, tablePath(table, caller), caller, () => null, {
    method: "DELETE",
    body: { where: key, ...options },
  });
}

/**
 * The people with a name who may use the app. With `ids`, exactly these people,
 * also ones who no longer use the app: pass the `created_by` of the entries on
 * the page. The answer names each of them once.
 *
 * In a group, `ids` also gives the names of everybody on its list. Without `ids`,
 * the call lists the people of the app, from whom a group's owner picks.
 */
export async function listPeople(
  appId: string,
  caller: EntriesCaller,
  options: { ids?: readonly string[] } = {},
): Promise<SharedDataResult<Person[]>> {
  if (namesNoGroup(caller)) return NO_GROUP;
  if (options.ids?.length === 0) return { ok: true, value: [] };
  // Each ID once, because a page names an author at every entry, and the IDs
  // stand in the address, which must stay short.
  const ids = options.ids && [...new Set(options.ids)];
  const search = ids ? `?ids=${ids.map(encodeURIComponent).join(",")}` : "";
  // The people of the app stand at the address of all users alone.
  const from = ids ? caller : { ...caller, group: undefined };
  return call(appId, `${setPath(from)}/people${search}`, from, (body) =>
    (body as { id: string; name?: string }[]).map(({ id, name }) => ({ id, name: name ?? null })),
  );
}

/** A change in the browser's copy that the cloud did not take. The entry shows the cloud's values again. */
export interface RefusedChange {
  id: string;
  table: string;
  key: Key;
  /** The values that the entry did not get. `deleted_at` stands for a deletion. */
  changes: Readonly<Record<string, unknown>>;
  /**
   * Why, such as `not-author` or `entry-too-large`. `after-deletion` says that
   * somebody deleted something before this change, such as the entry itself.
   * `parent-deleted` says that somebody deleted what the entry belongs to.
   */
  code: string;
  /** When this browser learned of it, in ISO 8601 and UTC. */
  refusedAt: string;
}

/**
 * The person's changes in this browser that the cloud did not take, the oldest
 * first. Each one stays until {@link removeRefusedChange} takes it off the list, or
 * until the copy leaves the browser, as at a sign-out. After the person's session
 * ended by itself, the list answers again once the same person signed in.
 */
export async function listRefusedChanges(
  appId: string,
  caller: CopyCaller,
): Promise<SharedDataResult<RefusedChange[]>> {
  return call(
    appId,
    `${setPath(caller)}/refused`,
    caller,
    (body) => (body as { refused: RefusedChange[] }).refused,
  );
}

/** Take a change off the list of {@link listRefusedChanges}, such as after the person read it. */
export async function removeRefusedChange(
  appId: string,
  id: string,
  caller: CopyCaller,
): Promise<SharedDataResult<null>> {
  const path = `${setPath(caller)}/refused/${encodeURIComponent(id)}`;
  return call(appId, path, caller, () => null, { method: "DELETE" });
}
