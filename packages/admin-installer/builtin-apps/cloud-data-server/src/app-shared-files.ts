/**
 * Shared files (STA-463): the files that all users of an app keep together. The
 * addresses stand below `/apps/<app>/app-data/sets/<set>/files`:
 *
 * - `POST /` starts an upload and answers an ID and a link that takes the bytes.
 * - `POST /<id>/keep` confirms the file once the bytes are there.
 * - `POST /links` answers links that open confirmed files.
 * - `DELETE /<id>` removes a file.
 *
 * The app decides which of its users opens, adds and removes a file, so only the
 * app's own server code gets here. Starkeep decides everything else: the ID, the
 * limits, and the headers under which a browser gets a file.
 *
 * **No request here touches another file.** Every key comes from
 * {@link sharedFileKey}, and {@link SharedFileBytes} takes no other text.
 */
import { randomUUID } from "node:crypto";
import { sharedFileHeaders } from "@starkeep/app-client/content-disposition";
import {
  EVERYONE_SET_ID,
  FILES_FULL,
  FILE_NOT_ARRIVED,
  NO_SUCH_FILE,
  FILE_TOO_LARGE,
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
  DsqlSharedFiles,
  type AnnouncedSharedFile,
  type DatabaseClient,
} from "@starkeep/storage-aurora-dsql";
import { clientErr, ok, type APIGatewayResponse } from "./handler-utils.js";
import type { SetScope } from "./request-scope.js";

/** The most files that one request asks links for. */
const MAX_LINKS = 100;
/** The most leftovers that one request deletes. */
const MAX_LEFTOVERS = 20;

// ---- The key ---------------------------------------------------------------

declare const keyBrand: unique symbol;
/** The storage key of a shared file. Only {@link sharedFileKey} makes one. */
export type SharedFileKey = string & { readonly [keyBrand]: true };

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The storage key of the file `id` of the app's set, or null for an ID that Starkeep never gives. */
export function sharedFileKey(scope: SetScope, id: string): SharedFileKey | null {
  if (scope.reaches !== "set" || scope.libraryId !== EVERYONE_SET_ID || !FILE_ID.test(id)) {
    return null;
  }
  return `${appSyncableObjectPrefix(scope.appId, scope.libraryId)}${id}` as SharedFileKey;
}

/** What a request about shared files does with the storage. */
export interface SharedFileBytes {
  getSignedPutUrl(key: SharedFileKey, options: SignedPutUrlOptions): Promise<string>;
  getSignedUrl(key: SharedFileKey, options: SignedUrlOptions): Promise<string>;
  stat(key: SharedFileKey): Promise<ObjectFacts | null>;
  delete(key: SharedFileKey): Promise<void>;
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

interface Connections {
  readonly client: DatabaseClient;
  openFiles(): Promise<SharedFileBytes>;
}

const rowsOf = ({ appId, libraryId }: SetScope, client: DatabaseClient) =>
  new DsqlSharedFiles(client, appId, libraryId);

export async function answerFileRequest(
  scope: SetScope,
  request: FileRequest,
  body: string,
  connections: Connections,
): Promise<APIGatewayResponse> {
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
  scope: SetScope,
  file: AnnouncedSharedFile,
  { client, openFiles }: Connections,
): Promise<APIGatewayResponse> {
  if (file.sizeBytes > SHARED_FILE_MAX_BYTES) {
    const limit = SHARED_FILE_MAX_BYTES / 1024 ** 2;
    return clientErr(`A shared file may hold at most ${limit} MB`, 400, FILE_TOO_LARGE);
  }
  const bytes = await openFiles();
  const rows = rowsOf(scope, client);
  await deleteLeftovers(scope, rows, bytes);
  // Two uploads that start together may pass the limit by their own size.
  if ((await rows.totalBytes()) + file.sizeBytes > SHARED_FILES_MAX_BYTES) {
    const limit = SHARED_FILES_MAX_BYTES / 1024 ** 3;
    return clientErr(
      `The shared files of an app may hold at most ${limit} GB together. Remove some of them first.`,
      409,
      FILES_FULL,
    );
  }
  const id = randomUUID();
  await rows.start(id, scope.personId, file);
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
  scope: SetScope,
  id: string,
  { client, openFiles }: Connections,
): Promise<APIGatewayResponse> {
  const rows = rowsOf(scope, client);
  const file = await rows.startedBy(scope.personId, id);
  if (!file) return noFile();
  const { mimeType, sizeBytes } = file;
  const kept = ok({ id, mimeType, sizeBytes });
  if (file.kept) return kept;
  const facts = await (await openFiles()).stat(sharedFileKey(scope, id)!);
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
  scope: SetScope,
  files: readonly AskedFile[],
  { client, openFiles }: Connections,
): Promise<APIGatewayResponse> {
  const ids = [...new Set(files.map(({ id }) => id))].filter((id) => FILE_ID.test(id));
  const types = await rowsOf(scope, client).keptTypes(ids);
  if (types.size === 0) return ok({ links: [] });
  const bytes = await openFiles();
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
  scope: SetScope,
  id: string,
  { client, openFiles }: Connections,
): Promise<APIGatewayResponse> {
  const rows = rowsOf(scope, client);
  if (!(await rows.remove(id))) return noFile();
  const bytes = await openFiles();
  await bytes.delete(sharedFileKey(scope, id)!);
  await deleteLeftovers(scope, rows, bytes);
  return ok({ id });
}

/**
 * Delete some uploads that the app never confirmed, and what is left of removed
 * files. No entry names such a file, because an app confirms a file before it
 * stores the entry. The bytes go first, so no bytes stay without a row. A file
 * that the app may still confirm is younger, by the same clock.
 *
 * A failure leaves the leftovers for the next request and never fails this one.
 */
async function deleteLeftovers(
  scope: SetScope,
  rows: DsqlSharedFiles,
  bytes: SharedFileBytes,
): Promise<void> {
  try {
    const ids = await rows.leftovers(MAX_LEFTOVERS);
    const deleted = await Promise.allSettled(
      ids.map((id) => bytes.delete(sharedFileKey(scope, id)!)),
    );
    const gone = ids.filter((_id, i) => deleted[i]!.status === "fulfilled");
    if (gone.length < ids.length) {
      console.warn(
        `[shared-files] ${ids.length - gone.length} leftovers stay for the next request`,
      );
    }
    await rows.forget(gone);
  } catch (err) {
    console.warn("[shared-files] deleting the leftovers failed:", err);
  }
}
