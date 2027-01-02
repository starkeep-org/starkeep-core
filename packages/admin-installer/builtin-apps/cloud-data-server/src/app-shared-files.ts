/**
 * Shared files: the files that all users of an app keep together (STA-463), and
 * those of the app's groups (STA-625). The addresses stand below
 * `/apps/<app>/app-data/sets/<set or group>/files`:
 *
 * - `POST /` starts an upload and answers an ID and a link that takes the bytes.
 * - `POST /<id>/keep` confirms the file once the bytes are there.
 * - `POST /links` answers links that open confirmed files.
 * - `DELETE /<id>` removes a file.
 *
 * Only the app's own server code gets here. For a file of all users, the app
 * decides who opens, adds and removes it. For a file of a group, the scope says
 * what the person may do, from the group's list. Starkeep decides everything else:
 * the ID, the limits, and the headers under which a browser gets a file.
 *
 * **No request here touches a file of another set or group.** Every key comes from
 * {@link sharedFileKey}, and {@link SharedFileBytes} takes no other text. The one
 * exception is {@link deleteLeftovers}, which has keys and a session of its own and
 * can only delete.
 */
import { randomUUID } from "node:crypto";
import { sharedFileHeaders } from "@starkeep/app-client/content-disposition";
import {
  EVERYONE_SET_ID,
  FILES_FULL,
  FILE_NOT_ARRIVED,
  NO_SUCH_FILE,
  FILE_TOO_LARGE,
  GROUP_ID_PATTERN,
  READ_ONLY,
  SHARED_FILES_MAX_BYTES,
  SHARED_FILE_LINK_SECONDS,
  SHARED_FILE_MAX_BYTES,
  appSyncableObjectPrefix,
} from "@starkeep/protocol-primitives";
import {
  sha256HexToBase64,
  type ObjectFacts,
  type SignedPutUrlOptions,
  type SignedUrlOptions,
} from "@starkeep/storage-adapter";
import {
  DsqlFileRoom,
  DsqlSharedFiles,
  ReadOnly,
  keepsGroupFiles,
  type AnnouncedSharedFile,
  type DatabaseClient,
  type StoredFile,
} from "@starkeep/storage-aurora-dsql";
import { removeFilesOfDeletedGroups, type TwoRoles } from "./deleted-group-files.js";
import { clientErr, ok, type APIGatewayResponse } from "./handler-utils.js";
import type { GroupScope, SetScope } from "./request-scope.js";

/** The most files that one request asks links for. */
const MAX_LINKS = 100;
/** The most files whose bytes one request deletes with their group or entries. The cleanup takes the others. */
const MAX_DELETED_TOGETHER = 200;
/** The most leftovers that one request deletes. */
const MAX_LEFTOVERS = 20;

// ---- The key ---------------------------------------------------------------

declare const keyBrand: unique symbol;
/** The storage key of a shared file. Only {@link sharedFileKey} makes one. */
export type SharedFileKey = string & { readonly [keyBrand]: true };

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whose files a request reaches: those of all users of the app, or of one group. */
export type FileScope = SetScope | GroupScope;

/**
 * The storage key of the file `id` of the scope's set or group, or null for an ID
 * that Starkeep never gives.
 */
export function sharedFileKey(scope: FileScope, id: string): SharedFileKey | null {
  const isOwner =
    scope.reaches === "group"
      ? GROUP_ID_PATTERN.test(scope.libraryId)
      : scope.reaches === "set" && scope.libraryId === EVERYONE_SET_ID;
  if (!isOwner || !FILE_ID.test(id)) return null;
  return `${appSyncableObjectPrefix(scope.appId, scope.libraryId)}${id}` as SharedFileKey;
}

declare const leftoverBrand: unique symbol;
/** The storage key of a leftover, which no function signs. Only {@link leftoverKey} makes one. */
export type LeftoverKey = string & { readonly [leftoverBrand]: true };

/** The storage key of a leftover of any set or group of the app. */
function leftoverKey(appId: string, { ownerId, id }: StoredFile): LeftoverKey | null {
  const isOwner = ownerId === EVERYONE_SET_ID || GROUP_ID_PATTERN.test(ownerId);
  if (!isOwner || !FILE_ID.test(id)) return null;
  return `${appSyncableObjectPrefix(appId, ownerId)}${id}` as LeftoverKey;
}

/** What a request about shared files does with the storage. */
export interface SharedFileBytes {
  getSignedPutUrl(key: SharedFileKey, options: SignedPutUrlOptions): Promise<string>;
  getSignedUrl(key: SharedFileKey, options: SignedUrlOptions): Promise<string>;
  stat(key: SharedFileKey): Promise<ObjectFacts | null>;
  delete(key: SharedFileKey): Promise<void>;
}

/** What the cleanup does with the storage. It opens nothing and stores nothing. */
export interface LeftoverBytes {
  delete(key: LeftoverKey): Promise<void>;
}

// ---- The requests ----------------------------------------------------------

export type FileRequest =
  | { readonly kind: "start" }
  | { readonly kind: "links" }
  | { readonly kind: "keep"; readonly id: string }
  | { readonly kind: "remove"; readonly id: string };

/** The request behind an address below `/files`, or null for one that does not exist. */
export function fileRequestOf(method: string, path: string): FileRequest | null {
  if (method === "POST" && path === "") return { kind: "start" };
  if (method === "POST" && path === "/links") return { kind: "links" };
  const [, id = "", rest = ""] = /^\/([^/]+)(\/.*)?$/.exec(path) ?? [];
  if (!FILE_ID.test(id)) return null;
  if (method === "POST" && rest === "/keep") return { kind: "keep", id };
  if (method === "DELETE" && rest === "") return { kind: "remove", id };
  return null;
}

/** The connections of the answers. Each session of the storage opens on first use. */
export interface FileConnections {
  /** The bytes of the scope's files, through a session that reaches no others. */
  openFiles(scope: FileScope): Promise<SharedFileBytes>;
  /** The leftovers of the whole app, through a session that only deletes. */
  openLeftovers(): Promise<LeftoverBytes>;
}
type Connections = FileConnections & TwoRoles;

const rowsOf = ({ appId, libraryId }: FileScope, client: DatabaseClient) =>
  new DsqlSharedFiles(client, appId, libraryId);

export async function answerFileRequest(
  scope: FileScope,
  request: FileRequest,
  body: string,
  connections: Connections,
): Promise<APIGatewayResponse> {
  if (request.kind !== "links" && !scope.mayWrite) {
    return clientErr(new ReadOnly().message, 403, READ_ONLY);
  }
  switch (request.kind) {
    case "start": {
      const file = announcedFile(body);
      return typeof file === "string" ? clientErr(file, 400) : startFile(scope, file, connections);
    }
    case "links": {
      const files = askedFiles(body);
      return typeof files === "string" ? clientErr(files, 400) : linksOf(scope, files, connections);
    }
    case "keep":
      return keepFile(scope, request.id, connections);
    case "remove":
      return removeFile(scope, request.id, connections);
  }
}

function parsed(body: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The file that the app announces, or why it is none. */
function announcedFile(body: string): AnnouncedSharedFile | string {
  const { mimeType, sizeBytes, contentHash } = parsed(body);
  // A browser names no type for a file that it does not know.
  const type = mimeType === "" ? "application/octet-stream" : mimeType;
  if (
    typeof type !== "string" ||
    type.length > 255 ||
    !/^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/.test(type)
  ) {
    return 'mimeType names the type of the file, such as "image/png"';
  }
  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    return "sizeBytes is the number of bytes of the file";
  }
  if (typeof contentHash !== "string" || !/^[0-9a-f]{64}$/.test(contentHash)) {
    return "contentHash is the SHA-256 of the bytes, in lowercase hex";
  }
  return { mimeType: type.split(";")[0]!.trim().toLowerCase(), sizeBytes, contentHash };
}

interface AskedFile {
  readonly id: string;
  readonly name: string;
}

/** The files that the app asks links for, or why the list is none. */
function askedFiles(body: string): readonly AskedFile[] | string {
  const { files } = parsed(body);
  if (!Array.isArray(files) || files.length > MAX_LINKS) {
    return `files lists at most ${MAX_LINKS} files`;
  }
  const asked = files as Partial<Record<string, unknown> | null>[];
  return asked.every((file) => typeof file?.id === "string" && typeof file.name === "string")
    ? (asked as unknown as AskedFile[])
    : "Each file of files needs an id and a name";
}

// ---- The four calls --------------------------------------------------------

async function startFile(
  scope: FileScope,
  file: AnnouncedSharedFile,
  connections: Connections,
): Promise<APIGatewayResponse> {
  if (file.sizeBytes > SHARED_FILE_MAX_BYTES) {
    const limit = SHARED_FILE_MAX_BYTES / 1024 ** 2;
    return clientErr(`A shared file may hold at most ${limit} MB`, 400, FILE_TOO_LARGE);
  }
  const { client } = connections;
  const bytes = await connections.openFiles(scope);
  await deleteLeftovers(scope, connections);
  // One limit counts over all files of the app, in whichever set or group they
  // are. Two uploads that start together may pass it by their own size.
  const { appId } = scope;
  const room = new DsqlFileRoom(client, appId);
  const isFull = async () => (await room.totalBytes()) + file.sizeBytes > SHARED_FILES_MAX_BYTES;
  if (
    (await isFull()) &&
    // Files of a deleted group take no room.
    ((await removeFilesOfDeletedGroups({ appId }, connections)).length === 0 || (await isFull()))
  ) {
    const limit = SHARED_FILES_MAX_BYTES / 1024 ** 3;
    return clientErr(
      `The shared files of an app may hold at most ${limit} GB together. Remove some of them first.`,
      409,
      FILES_FULL,
    );
  }
  const id = randomUUID();
  await rowsOf(scope, client).start(id, scope.personId, file);
  const checksumSha256 = sha256HexToBase64(file.contentHash);
  const url = await bytes.getSignedPutUrl(sharedFileKey(scope, id)!, {
    expiresIn: SHARED_FILE_LINK_SECONDS,
    checksumSha256,
    contentLength: file.sizeBytes,
  });
  // The signature binds this header, so the upload must send it.
  return ok({ id, url, headers: { "x-amz-checksum-sha256": checksumSha256 } });
}

/**
 * Confirm a file for the person who started it. Another person gets the same
 * answer as for an ID that no file has: the ID stands in every link, so a member
 * may know the ID of a file that the app no longer shows to the member, and
 * could otherwise attach the file to an own entry and open it again.
 */
async function keepFile(
  scope: FileScope,
  id: string,
  { client, openFiles }: Connections,
): Promise<APIGatewayResponse> {
  const rows = rowsOf(scope, client);
  const file = await rows.startedBy(scope.personId, id);
  if (!file) return noFile();
  const { mimeType, sizeBytes } = file;
  const kept = ok({ id, mimeType, sizeBytes });
  if (file.kept) return kept;
  const facts = await (await openFiles(scope)).stat(sharedFileKey(scope, id)!);
  if (
    facts === null ||
    facts.sizeBytes !== sizeBytes ||
    facts.checksumSha256 !== sha256HexToBase64(file.contentHash)
  ) {
    return clientErr("The bytes of the file have not arrived", 409, FILE_NOT_ARRIVED);
  }
  return (await rows.keep(scope.personId, id)) ? kept : noFile();
}

const noFile = () => clientErr("No such file", 404, NO_SUCH_FILE);

/** The links of the confirmed files among `files`. The answer leaves out every other one. */
async function linksOf(
  scope: FileScope,
  files: readonly AskedFile[],
  { client, openFiles }: Connections,
): Promise<APIGatewayResponse> {
  const ids = [...new Set(files.map(({ id }) => id))].filter((id) => FILE_ID.test(id));
  const types = await rowsOf(scope, client).keptTypes(ids);
  if (types.size === 0) return ok({ links: [] });
  const bytes = await openFiles(scope);
  const links = await Promise.all(
    files.flatMap(({ id, name }) => {
      const type = types.get(id);
      const key = type === undefined ? null : sharedFileKey(scope, id);
      if (type === undefined || key === null) return [];
      const { contentType, disposition } = sharedFileHeaders(type, name);
      const link = bytes.getSignedUrl(key, {
        expiresIn: SHARED_FILE_LINK_SECONDS,
        responseContentType: contentType,
        responseContentDisposition: disposition,
      });
      return [link.then((url) => ({ id, url }))];
    }),
  );
  return ok({ links });
}

/**
 * Remove a file. Nobody gets a link any more once the row says so, and then the
 * bytes go, which ends the links that members hold. A repeated removal succeeds
 * while the row is there, and deletes the bytes again.
 */
async function removeFile(
  scope: FileScope,
  id: string,
  connections: Connections,
): Promise<APIGatewayResponse> {
  if (!(await rowsOf(scope, connections.client).remove(id))) return noFile();
  const bytes = await connections.openFiles(scope);
  await bytes.delete(sharedFileKey(scope, id)!);
  await deleteLeftovers(scope, connections);
  return ok({ id });
}

/**
 * Remove the files of the scope's group after its deletion. A failure leaves files
 * for a later request and never fails this one, because the group is gone already.
 */
export async function removeFilesWithGroup(
  scope: GroupScope,
  connections: Connections,
): Promise<void> {
  const { appId, libraryId: candidate } = scope;
  try {
    if (!(await keepsGroupFiles(connections.client, appId))) return;
    const files = await removeFilesOfDeletedGroups({ appId, candidate }, connections);
    await deleteRemovedBytes(
      scope,
      files.map(({ id }) => id),
      connections,
    );
  } catch (err) {
    console.warn("[shared-files] deleting the files of a group failed:", err);
  }
}

/**
 * Delete the bytes of files whose rows say already that they are removed. Nobody
 * gets a link to them any more, so a failure leaves the bytes to
 * {@link deleteLeftovers} and never fails the request.
 */
export async function deleteRemovedBytes(
  scope: FileScope,
  ids: readonly string[],
  { openFiles }: Pick<FileConnections, "openFiles">,
): Promise<void> {
  const keys = ids.slice(0, MAX_DELETED_TOGETHER).flatMap((id) => sharedFileKey(scope, id) ?? []);
  if (keys.length === 0) return;
  try {
    const bytes = await openFiles(scope);
    const deleted = await Promise.allSettled(keys.map((key) => bytes.delete(key)));
    const failed = deleted.filter(({ status }) => status === "rejected").length;
    if (failed > 0) console.warn(`[shared-files] ${failed} files of a group stay for the cleanup`);
  } catch (err) {
    console.warn("[shared-files] deleting the bytes of removed files failed:", err);
  }
}

/**
 * Delete some uploads that the app never confirmed, and what is left of removed
 * files. They may be in any set or group of the app, because nobody may ever send
 * another request for the group of a leftover. No entry names such a file, because
 * an app confirms a file before it stores the entry. The bytes go first, so no
 * bytes stay without a row. A file that the app may still confirm is younger, by
 * the same clock.
 *
 * A failure leaves the leftovers for the next request and never fails this one.
 */
async function deleteLeftovers(
  { appId }: FileScope,
  { client, openLeftovers }: Connections,
): Promise<void> {
  try {
    const room = new DsqlFileRoom(client, appId);
    const files = await room.leftovers(MAX_LEFTOVERS);
    if (files.length === 0) return;
    const bytes = await openLeftovers();
    const deleted = await Promise.allSettled(
      files.map(async (file) => {
        const key = leftoverKey(appId, file);
        if (key === null) throw new Error("the row names no file of a set or a group");
        await bytes.delete(key);
      }),
    );
    const gone = files.filter((_file, i) => deleted[i]!.status === "fulfilled");
    if (gone.length < files.length) {
      console.warn(
        `[shared-files] ${files.length - gone.length} leftovers stay for the next request`,
      );
    }
    await room.forget(gone);
  } catch (err) {
    console.warn("[shared-files] deleting the leftovers failed:", err);
  }
}
