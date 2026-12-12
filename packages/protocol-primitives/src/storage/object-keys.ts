// Object-storage key construction. Single source of truth for every node and
// the cloud Lambda handler so they stay aligned.
//
// Two namespaces, each with the owning user's segment:
//   common-data/<userId>/<category>/<2-char>/<hash>
//                                        data record blobs, bucketed by the
//                                        derived category (image, document, …,
//                                        other). Governed by the per-app
//                                        access path + the per-category IAM
//                                        ceiling (common-data/<userId>/<category>/*
//                                        per granted category, the user from
//                                        the session's `starkeep:userId` tag).
//   apps/<appId>/<userId>/syncable/<...> app-specific syncable files, owned by
//                                        the named app and user, synced as a
//                                        unit with the rest of that app's
//                                        syncable data
//
// The same key names the same object on every node and in S3, so a key is
// never translated on its way through sync. Each user's data lives under its
// own segment, which is what lets IAM keep one user's sessions out of another
// user's objects. A library no cloud has bound to a user writes under
// `LOCAL_USER_SEGMENT`, and binding renames that segment once.
//
// The prefix is determined by what is being stored, NOT by who is writing it.
// A `kind:"data"` record blob always lives under `common-data/<userId>/<category>/...`,
// even when an app with `readwrite` access produced it — that's how a
// different app with read access to the same category can resolve the key
// under its own IAM grants, and it keeps the prefix set bounded (~11 per user)
// so `other`/unmapped files are enumerable. The system does not provide an
// app-private non-syncable namespace; apps that want such storage handle it
// themselves.
//
// See `~/projects/starkeep/plan-multi-user-roles-2026-10-16.md`, step 4.5.

import { isCategoryId, typeCategory } from "../types/core-types.js";

/** The prefix of every common-data object's key, on every device and in S3. */
export const COMMON_DATA_KEY_PREFIX = "common-data/";

/** The path prefix of a common-data file's URL on the cloud's address. */
export const COMMON_DATA_URL_PREFIX = `/${COMMON_DATA_KEY_PREFIX}`;

const COMMON_DATA_SEGMENT = COMMON_DATA_KEY_PREFIX.slice(0, -1);

/**
 * The user segment of a library that no cloud has bound to a user yet. The
 * library's first successful contact with a cloud renames it to the user's id.
 */
export const LOCAL_USER_SEGMENT = "local";

/**
 * The shape a user segment must have: a Cognito `sub` (a UUID) or
 * {@link LOCAL_USER_SEGMENT}. It becomes a path segment, so nothing that could
 * address another prefix gets through.
 */
export const USER_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function checkUserSegment(fn: string, userId: string): void {
  if (!USER_SEGMENT_PATTERN.test(userId)) {
    throw new Error(`${fn}: invalid user segment ${JSON.stringify(userId)}`);
  }
}

// `type` is the record's canonical Starkeep type (`<category>/<format>`). The
// category is its prefix, so the key stays category-bucketed and
// `other/*`/unmapped records land under `common-data/<userId>/other/...`.
export function dataRecordObjectKey(userId: string, type: string, contentHash: string): string {
  checkUserSegment("dataRecordObjectKey", userId);
  const shard = contentHash.slice(0, 2);
  return `${COMMON_DATA_KEY_PREFIX}${userId}/${typeCategory(type)}/${shard}/${contentHash}`;
}

// Recover the content hash a `common-data/<userId>/<category>/<shard>/<hash>` key
// names, or null if the key isn't one of ours in that exact shape.
//
// This is what makes upload verification free: the key already *is* the
// SHA-256, so a signer can pin the expected checksum from the key alone and
// never has to trust an uploader-supplied value. The shard must agree with the
// hash — a key whose shard doesn't match its hash was not built by
// `dataRecordObjectKey` and is rejected rather than trusted.
//
// App-syncable keys are deliberately not content-addressed and always return
// null here; they carry no derivable checksum.
export function contentHashFromDataRecordObjectKey(key: string): string | null {
  const segments = key.split("/");
  if (segments.length !== 5) return null;
  const [namespace, userId, , shard, hash] = segments as [string, string, string, string, string];
  if (namespace !== COMMON_DATA_SEGMENT) return null;
  if (!USER_SEGMENT_PATTERN.test(userId)) return null;
  if (!/^[a-f0-9]{64}$/.test(hash)) return null;
  if (shard !== hash.slice(0, 2)) return null;
  return hash;
}

/**
 * The URL path that names a data record blob without its shard:
 * `common-data/<userId>/<category>/<hash>`, or null for any key that
 * {@link contentHashFromDataRecordObjectKey} rejects or whose category is not
 * one of ours.
 *
 * Browsers fetch common-data bytes from CloudFront at this path, and a CloudFront
 * Function on the `common-data/*` behavior inserts `<hash[0:2]>/` back before the
 * request reaches S3. The URL then never carries a two-character segment.
 * Ad blockers block the segment `/ad/`, so a URL with the shard failed for one
 * hash in 256 (STA-118). The shard derives from the hash, so the mapping needs
 * no lookup and adds nothing the signed path does not already name.
 *
 * The function's pattern must accept every path this returns. Both sides keep
 * that promise through `commonDataFilePathFunctionCode` in admin-installer and
 * its tests.
 */
export function shardlessUrlPathFromDataRecordObjectKey(key: string): string | null {
  const hash = contentHashFromDataRecordObjectKey(key);
  if (hash === null) return null;
  const [, userId, category] = key.split("/") as [string, string, string];
  if (!isCategoryId(category)) return null;
  return `${COMMON_DATA_KEY_PREFIX}${userId}/${category}/${hash}`;
}

/**
 * The owning user's segment of a key in either namespace, or null for a key
 * outside both. The cloud refuses a key whose segment is not the caller's.
 */
export function userIdFromObjectKey(key: string): string | null {
  const segments = key.split("/");
  let candidate: string | undefined;
  if (segments[0] === COMMON_DATA_SEGMENT && segments.length >= 3) candidate = segments[1];
  else if (segments[0] === "apps" && segments.length >= 4 && segments[3] === "syncable")
    candidate = segments[2];
  return candidate !== undefined && USER_SEGMENT_PATTERN.test(candidate) ? candidate : null;
}

/**
 * The category of a `common-data/<userId>/<category>/...` key, or null for any
 * other key.
 */
export function categoryFromCommonDataObjectKey(key: string): string | null {
  const segments = key.split("/");
  if (segments[0] !== COMMON_DATA_SEGMENT || segments.length < 4) return null;
  return segments[2] ?? null;
}

/**
 * The same key under another user's segment, or the key unchanged when it
 * carries no user segment. Binding a library renames every key from
 * {@link LOCAL_USER_SEGMENT} to the user's id with this.
 */
export function rebindObjectKey(key: string, toUserId: string): string {
  checkUserSegment("rebindObjectKey", toUserId);
  const segments = key.split("/");
  if (userIdFromObjectKey(key) === null) return key;
  if (segments[0] === COMMON_DATA_SEGMENT) segments[1] = toUserId;
  else segments[2] = toUserId;
  return segments.join("/");
}

/** The prefix every common-data object of one user lives under. */
export function commonDataObjectPrefix(userId: string): string {
  checkUserSegment("commonDataObjectPrefix", userId);
  return `${COMMON_DATA_KEY_PREFIX}${userId}/`;
}

/** The prefix every syncable file of one app and one user lives under. */
export function appSyncableObjectPrefix(appId: string, userId: string): string {
  if (!appId || /[/\s]/.test(appId)) {
    throw new Error(`appSyncableObjectPrefix: invalid appId ${JSON.stringify(appId)}`);
  }
  checkUserSegment("appSyncableObjectPrefix", userId);
  return `apps/${appId}/${userId}/syncable/`;
}

// Build the canonical object key for an app's syncable file. `subKey` is the
// app-relative path under apps/<appId>/<userId>/syncable/. Idempotent if the
// caller already passed a fully qualified key for the same app and user.
// Rejects keys that would escape the namespace (`..` segments, absolute paths).
export function appSyncableObjectKey(appId: string, userId: string, subKey: string): string {
  const prefix = appSyncableObjectPrefix(appId, userId);
  const relative = subKey.startsWith(prefix) ? subKey.slice(prefix.length) : subKey;
  if (relative.startsWith("/")) {
    throw new Error(
      `appSyncableObjectKey: subKey must not start with "/" (got ${JSON.stringify(subKey)})`,
    );
  }
  const segments = relative.split("/");
  if (segments.some((s) => s === "..")) {
    throw new Error(
      `appSyncableObjectKey: subKey must not contain ".." (got ${JSON.stringify(subKey)})`,
    );
  }
  return `${prefix}${relative}`;
}
