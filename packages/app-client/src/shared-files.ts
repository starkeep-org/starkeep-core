/**
 * Shared files: the files that all users of your app keep together, and those of
 * your app's groups.
 *
 * Your app declares `files` under `infraRequirements.appSharedData` in its manifest:
 * `"everyone"` for files of all users, `"groups"` for files in groups, or both in a
 * list. Starkeep stores the bytes and gives each file an ID, and your app stores the
 * ID in one of its shared entries:
 *
 * 1. {@link startSharedFile} answers an ID and a link. The page sends the bytes
 *    to the link.
 * 2. {@link keepSharedFile} confirms the file once the bytes are there.
 * 3. Your app stores the ID in an entry, and never before step 2: Starkeep
 *    removes a file that nobody confirmed.
 *
 * **Name the group in the caller for a file of a group.** Starkeep then checks at
 * each call what the person may do in the group. Everybody on the list opens the
 * files, and everybody who can write adds and removes them. A file belongs to the
 * group of its upload for good, and no call reaches it through another group.
 *
 * **Without a group, your app decides who may open, add and remove a file.** Starkeep
 * does not know which entry names a file, so each of these calls succeeds for every
 * user of the app. Check the person's access before each call, and take the ID from
 * the stored entry and never from the page.
 *
 * Call these functions on your app's server, with the token of the signed-in
 * person. The files live in the cloud only. On a computer, every call reports
 * `cloudRequired`. A call throws when no answer arrives, as `fetch` does.
 */

import {
  FILES_FULL,
  FILE_NOT_ARRIVED,
  FILE_TOO_LARGE,
  NO_SUCH_FILE,
  READ_ONLY,
} from "@starkeep/protocol-primitives";
import { NO_GROUP, ask, namesNoGroup, setPath, type SharedDataCaller } from "./shared-data";

/**
 * Why the cloud refused a call.
 *
 * - `too-large`: the file is larger than a shared file may be. `error` names the limit.
 * - `full`: the app's shared files hold as much as they may. `error` names the limit.
 * - `not-arrived`: the bytes are not there, or they are other ones than announced.
 * - `missing`: no file has the ID, somebody removed it, an hour has passed since
 *   the start of the upload, or another person started it. A file of another group
 *   is missing, too.
 * - `read-only`: the person can only read the group.
 * - `no-group`: the group does not exist for the person, the text is no group's ID,
 *   or the installed version of your app keeps no files in groups.
 * - `other`: everything else. `status` and `error` say what.
 */
export type SharedFileRefusal =
  | "too-large"
  | "full"
  | "not-arrived"
  | "missing"
  | "read-only"
  | "no-group"
  | "other";

/** How a call ended. */
export type SharedFileResult<T> =
  | { ok: true; value: T }
  | { ok: false; cloudRequired: true }
  | {
      ok: false;
      cloudRequired: false;
      reason: SharedFileRefusal;
      status: number;
      error: string;
    };

/** What the page tells about a file before it sends the bytes. */
export interface NewSharedFile {
  /** The type of the file, such as "image/png", or "" when the browser knows none. */
  mimeType: string;
  sizeBytes: number;
  /** The SHA-256 of the bytes, in lowercase hex. */
  contentHash: string;
}

export interface StartedSharedFile {
  id: string;
  /**
   * Where the page sends the bytes, within five minutes:
   * `fetch(url, { method: "PUT", headers, body })`. The link takes the announced
   * bytes and no others.
   */
  upload: { url: string; headers: Record<string, string> };
}

/** A confirmed file, as its uploader announced it. */
export interface SharedFile {
  id: string;
  mimeType: string;
  sizeBytes: number;
}

/** The most links that the cloud answers at once. */
const LINKS_PER_REQUEST = 100;

/** One request below the address of the files, which `path` continues. */
async function call<T>(
  appId: string,
  path: string,
  caller: SharedDataCaller,
  read: (body: unknown) => T,
  write: { method: "POST" | "DELETE"; body?: unknown },
): Promise<SharedFileResult<T>> {
  if (namesNoGroup(caller)) return NO_GROUP;
  const address = `${setPath(caller)}/files${path}`;
  const { status, body } = await ask(appId, address, caller, write, { appServer: true });
  return status < 300
    ? { ok: true, value: read(body) }
    : refusalOf(status, body, caller.group !== undefined);
}

const REASONS: Readonly<Record<string, SharedFileRefusal>> = {
  [FILE_TOO_LARGE]: "too-large",
  [FILES_FULL]: "full",
  [FILE_NOT_ARRIVED]: "not-arrived",
  [NO_SUCH_FILE]: "missing",
  [READ_ONLY]: "read-only",
};

function refusalOf(status: number, body: unknown, ofGroup: boolean): SharedFileResult<never> {
  const { code, error } = (body ?? {}) as Record<string, unknown>;
  // A computer's data server knows no shared files, and one from before them does
  // not know the mark of the app's server, either, so it answers 401.
  const inCloud = process.env.STARKEEP_APP_CLIENT_MODE === "cloud";
  if (!inCloud && (status === 401 || status === 404 || status === 501)) {
    return { ok: false, cloudRequired: true };
  }
  const reason = REASONS[String(code)];
  // A missing file has a code. The 404 without one is about the group.
  if (ofGroup && status === 404 && reason === undefined) return NO_GROUP;
  return {
    ok: false,
    cloudRequired: false,
    reason: reason ?? "other",
    status,
    error: typeof error === "string" ? error : `The cloud answered ${status}`,
  };
}

/** Start an upload. The signed-in person is the only one who can confirm it. */
export async function startSharedFile(
  appId: string,
  { mimeType, sizeBytes, contentHash }: NewSharedFile,
  caller: SharedDataCaller,
): Promise<SharedFileResult<StartedSharedFile>> {
  const read = (body: unknown) => {
    const { id, url, headers } = body as { id: string } & StartedSharedFile["upload"];
    return { id, upload: { url, headers } };
  };
  return call(appId, "", caller, read, {
    method: "POST",
    body: { mimeType, sizeBytes, contentHash },
  });
}

/**
 * Confirm a file whose bytes have arrived, within an hour after the start. Store
 * the ID in an entry after this call and never before. A repeated confirmation
 * succeeds.
 */
export async function keepSharedFile(
  appId: string,
  id: string,
  caller: SharedDataCaller,
): Promise<SharedFileResult<SharedFile>> {
  const read = (body: unknown) => {
    const { id: kept, mimeType, sizeBytes } = body as SharedFile;
    return { id: kept, mimeType, sizeBytes };
  };
  return call(appId, `/${encodeURIComponent(id)}/keep`, caller, read, { method: "POST" });
}

/**
 * The links that open files, by the ID of the file. `name` is the one under
 * which a browser saves the file. The answer leaves out a file that nobody
 * confirmed or that somebody removed.
 *
 * A link opens the file for whoever holds it, for five minutes. Ask for all files
 * of a page at once, and again when a member comes back to an open page.
 */
export async function sharedFileLinks(
  appId: string,
  files: readonly { readonly id: string; readonly name: string }[],
  caller: SharedDataCaller,
): Promise<SharedFileResult<Record<string, string | undefined>>> {
  if (namesNoGroup(caller)) return NO_GROUP;
  const links: Record<string, string> = {};
  // One request after the other: a cloud runs at most ten functions at once.
  for (let from = 0; from < files.length; from += LINKS_PER_REQUEST) {
    const some = files.slice(from, from + LINKS_PER_REQUEST).map(({ id, name }) => ({ id, name }));
    const read = (body: unknown) => (body as { links: { id: string; url: string }[] }).links;
    const answer = await call(appId, "/links", caller, read, {
      method: "POST",
      body: { files: some },
    });
    if (!answer.ok) return answer;
    for (const { id, url } of answer.value) links[id] = url;
  }
  return { ok: true, value: links };
}

/**
 * Remove a file for everybody. Its links stop at once. A repeated removal
 * succeeds for two hours and then says `missing`. Remove the ID from the entry
 * first, so no entry names a file that is gone. Remove the file also when its
 * entry goes: no call lists the files, so one that no entry names stays. The files
 * of a group go with the group, so the deletion of a group needs no such call.
 */
export async function removeSharedFile(
  appId: string,
  id: string,
  caller: SharedDataCaller,
): Promise<SharedFileResult<null>> {
  return call(appId, `/${encodeURIComponent(id)}`, caller, () => null, {
    method: "DELETE",
  });
}
