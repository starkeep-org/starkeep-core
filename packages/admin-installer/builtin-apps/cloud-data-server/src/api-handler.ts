/**
 * Cloud API Lambda handler — per-app isolated access to DSQL and S3.
 *
 * The Lambda execution role has NO data-plane access. For every request:
 *   1. Extract appId from the path prefix /apps/{appId}/
 *   2. STS-assume the app's IAM role (${STACK_PREFIX}-app-{appId}-role), cached ~14 min
 *   3. Connect to DSQL as the app's PG role using DbConnect (not Admin)
 *   4. Scope all S3 access to apps/{appId}/ prefix under the app role
 *
 * Environment variables:
 *   AURORA_ENDPOINT  — Aurora DSQL cluster hostname
 *   S3_BUCKET        — S3 bucket for object storage (files)
 *   STACK_PREFIX     — e.g. "starkeep"
 *   AWS_REGION       — set automatically by Lambda runtime
 *
 * The CDS Lambda's broker capability is the cloud-data-server role's
 * "broker-power" inline policy + each per-app role trusting the CDS role
 * directly. AssumeRole is a single hop: Lambda exec role → per-app role.
 * Manager is not involved in the runtime data path.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { SSMClient, GetParameterCommand, ParameterNotFound } from "@aws-sdk/client-ssm";
import { InvokeCommand, LambdaClient, TooManyRequestsException } from "@aws-sdk/client-lambda";
import { getSignedUrl as getCloudFrontSignedUrl } from "@aws-sdk/cloudfront-signer";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";
import {
  AuroraDsqlDatabaseAdapter,
  createDsqlByteCoverageStore,
  applyPgTypeParsers,
  postgresCompiler,
  ownerScopedCompiler,
  assertOwnerScoped,
  guardNodeWatermarks,
  guardSingleFlight,
  LABEL_WATERMARKS_TABLE,
  NODE_WATERMARKS_TABLE,
  RECORD_WATERMARKS_TABLE,
  type SingleFlightOptions,
} from "@starkeep/storage-aurora-dsql";
import {
  cachedPlatformState,
  isHealthRoute,
  databaseUpgradeField,
  platformRefusal,
  readPlatformState,
  syncHealthFields,
  syncVersionRefusalFor,
  type PlatformState,
} from "./platform-state.js";
import {
  CONNECT_LIMIT_MS,
  closeClient,
  databaseNotReachedAnswer,
  noteStatement,
  notingWrites,
  oneAfterTheOther,
  onlyReads,
  queryReadOnly,
  withNewAttempt,
} from "./database-connection.js";
import { S3ObjectStorageAdapter } from "@starkeep/storage-s3";
import {
  createDataRecord,
  createHLCClock,
  serializeHLC,
  deserializeHLC,
  type HLCTimestamp,
  appSyncableObjectKey,
  cloudAppTable,
  categoryFromCommonDataObjectKey,
  contentHashFromDataRecordObjectKey,
  shardlessUrlPathFromDataRecordObjectKey,
  dataRecordObjectKey,
  userIdFromObjectKey,
  USER_SEGMENT_PATTERN,
  isRetrievalIntent,
  tagsForIntent,
  observationFor,
  shouldReplace,
  reconcileAvailability,
  vanishedObservation,
  estimateRestore,
  DEFAULT_AVAILABILITY,
  DEFAULT_RETRIEVAL_INTENT,
  DEFAULT_TRASH_RETENTION_DAYS,
  RETRIEVAL_INTENTS,
  checkMetadataValues,
  typeCategory,
  isCategoryId,
  isKnownType,
  planLabelWrites,
  planLabelRetractions,
  labelValueSetKey,
  STAND_IN_MIME_TYPES,
  SETTINGS_TYPE_ID,
  OTHER_TYPE_ID,
  ACCOUNT_APPS_UNAVAILABLE,
  ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
  DEPLOYMENT_SETTINGS_ROUTE,
  PUSH_TICKET_ROUTE,
  MAX_TICKET_CHANNELS,
  AUTH_CONFIG_ROUTE,
  MOBILE_KEYS_ROUTE,
  NO_COMMON_DATA,
  NO_COMMON_DATA_MESSAGE,
  BROWSER_KEYS_ROUTE,
  APP_ACCESS_ROUTE,
  appAccessAnswer,
  isConnectPath,
  DATA_GROUP,
  stampFor,
  hasMetadataTable,
  PROTOCOL_VERSION,
  CLOUD_TABLES,
  COMMON_DATA_KEY_PREFIX,
  SHARED_FILE_LINK_SECONDS,
  SYNC_VERSION_HEADER,
  isSyncClientRequest,
  fileUrlLifetime,
  FILE_URL_MAX_LIFETIME_SECONDS,
  EVERYONE_SET_ID,
  type SharedExchangeAnswer,
} from "@starkeep/protocol-primitives";
import { issueTicket, pushConfig, pushSettings, requestedChannels } from "./push-ticket.js";
import {
  BytesNoticeThrottle,
  NoticeBatch,
  bytesNoticeTarget,
  countingApplier,
  iotPublisher,
  publishNotices,
  writeNoticeChannel,
} from "./notices.js";
import type {
  Category,
  DataRecord,
  StarkeepId,
  HLCClock,
  MetadataRow,
  RecordLabel,
  AvailabilityEventKind,
  InventoryRow,
  RecordAvailability,
  RetrievalIntent,
  VariantCandidate,
} from "@starkeep/protocol-primitives";
import {
  createInProcessSyncTransport,
  createLibrarySettings,
  reapDeleted,
  roomBeside,
  sanitizeExchangeRequest,
  shortKey,
  InvalidExchangeRequest,
  type ByteWalkReport,
  type RetentionWindow,
  exceedsTransaction,
} from "@starkeep/sync-engine";
import {
  DsqlAppSyncableNamespaceStore,
  DsqlAppSyncableApplier,
  withOccRetry,
} from "@starkeep/storage-aurora-dsql";
import {
  answerRowRequest,
  createAppSpecificFactory,
  rowRequestRefusal,
  CorruptFileIndexRowError,
  appFileListingJson,
  assertRecordParams,
  clientErrorStatus,
  planLabelQuery,
  planMetadataQuery,
  planChanges,
  planRecordQuery,
  readChanges,
  flatOrderDeprecation,
  ApiError,
  liveStandIn,
  planFidelityReport,
  planOriginalFidelity,
  planStandInWrite,
  reconcileReportedFidelity,
  recordOriginalFidelity,
  markSelfCanonical,
  ORIGINAL_GONE,
  FIDELITY_RECORD_GONE,
  stampUnstampedOriginals,
  awaitsStamp,
  standInExists,
  renderStandInSummary,
  resolveContentRead,
  planRecordDelete,
  applyRecordDelete,
  replaceAndClearLabels,
  planRecordRestore,
  applyRecordRestore,
  RESTORE_SLOT_TAKEN,
  keepCanonicalOfArchivedOriginal,
  evaluateArchiving,
  applyArchiveEvaluation,
  archiveTriggersFor,
  triggersThatCanAct,
  pageBacklog,
  BACKLOG_KINDS,
  FILE_RECORDS_TABLE,
  type ArchiveTrigger,
  type BacklogKind,
  type ChangesPlan,
  type RecordHydration,
  type RecordQueryPlan,
  type CommonDataQueryPlan,
  type StandInWriteError,
  type WireStandInSummary,
} from "@starkeep/common-data-api";
import {
  createBytePresence,
  createPresentKeyCache,
  PRESENCE_CONCURRENCY,
  type BytePresence,
} from "./byte-presence.js";
import type { AppSpecificOperations } from "@starkeep/common-data-api";
import type {
  DatabaseClientFactory,
  DatabaseClient,
  AuroraDsqlDatabaseAdapterOptions,
} from "@starkeep/storage-aurora-dsql";
import type {
  CompletedPart,
  Filter,
  DatabaseAdapter,
  ObjectStorageAdapter,
} from "@starkeep/storage-adapter";
import {
  changeLiveRecord,
  MULTIPART_MAX_PARTS,
  sha256HexToBase64,
  isStandInSlotConflict,
  loadStandInSummariesForPage,
  loadVariantCandidatesForPage,
  labelPageFrom,
  LABEL_QUERY_TARGET,
} from "@starkeep/storage-adapter";
import type { StoredAvailability } from "@starkeep/storage-adapter";
import {
  ok,
  clientErr,
  type APIGatewayEvent,
  type APIGatewayResponse,
  type LambdaContext,
} from "./handler-utils.js";
import { handleConnectRoute, isConnectRoute } from "./connect-routes.js";
import {
  answersOnConnectAddress,
  arrivedOnConnectAddress,
  consentPlace,
  issuerHostFor,
  readConnectAddress,
} from "./connect-address.js";
import { message, type ConnectDeps } from "./connect-pages.js";
import { readSignInHost, signInHosts } from "./sign-in-address.js";
import { StoredSecrets } from "./stored-secrets.js";
import { handleOAuthMetadata, isOAuthMetadataPath } from "./oauth-metadata.js";
import { delegatedMayCall, isDelegatedWrite, jobMayCall } from "./delegation-policy.js";
import { findEnrollment, leaseIsLive, stopEnrollment, type JobRow } from "./job-store.js";
import { SIGNED_OUT_MESSAGE } from "./job-messages.js";
import type { DispatcherDeps, InvokeResult, ManualRunEvent } from "./dispatcher.js";
import { handleJobRoute, jobRouteOf } from "./job-routes.js";
import { handleVaultRoute, vaultRouteOf } from "./vault-routes.js";
import {
  findDelegation,
  isLive,
  loadConnectableApps,
  revokeDelegation,
  touchDelegation,
  type DelegationRow,
} from "./delegation-store.js";
import {
  delegationSigningKeyFromPem,
  openRefreshToken,
  verifyDelegationToken,
  type DelegationSigningKey,
} from "./delegation-tokens.js";
import { checkDelegationUser } from "./delegation-user-check.js";
import { VIEWER_HOST_HEADER, cameThroughCloudFront, carriesOriginHeader } from "./origin-header.js";
import { answerLinkPage, isLinkPagePath } from "./public-link-page.js";
import {
  HOST_MODE_HEADER,
  hostModeOf,
  tokenCookieName,
} from "@starkeep/app-client/session-cookies";
import { fromAnotherSite, readCookie } from "./session-authorizer.js";
import {
  keepsOfflineCopy,
  loadBrowserKey,
  registerBrowserKey,
  touchBrowserKey,
  verifyBrowserSignature,
  type BrowserKeyRecord,
} from "./browser-keys.js";
import {
  appMayPublish,
  deleteOwnedShare,
  DEFAULT_PUBLIC_SHARE_LIFETIME,
  expiresAtFor,
  findOwnedShare,
  findShareByToken,
  insertShare,
  isExpired,
  listOwnedShares,
  loadPublicSharePage,
  newLinkToken,
  newShare,
  normalizeTitle,
  ownerView,
  hasDisplayStandIn,
  projectPublicSharePage,
  publicItemsToken,
  publicFileToken,
  parseSource,
  loadPublicShareRecord,
  isFileType,
  PublicFileGrant,
  publicFileResponse,
  type PublicFileResponse,
  signLargestStandIn,
  updateOwnedShare,
  PUBLIC_SHARE_CACHE_SECONDS,
  PUBLIC_SHARE_URL_TTL_SECONDS,
  type PublicDisplaySet,
  type PublicShareRow,
  type PublicShareServes,
  type PublicShareSource,
} from "./public-shares.js";
import {
  answerPublicPreview,
  changePreview,
  isMissingLink,
  loadPreviewStates,
  parsePreview,
  previewStateOf,
  publicPreviewToken,
  type PreviewPicture,
} from "./public-share-previews.js";
import { inTransaction } from "./in-transaction.js";
import { handleSignInRoute, isSignInRoute, type OwnAddress } from "./sign-in-routes.js";
import {
  attestMobileKey,
  loadMobileKey,
  revokedSerials,
  storeMobileKey,
  verifyMobileSignature,
  type AttestedMobileKey,
} from "./mobile-keys.js";
import type { MobileIdentity } from "./mobile-attestation.js";
import {
  connectorsPoolConfig,
  devicePoolConfig,
  mobilePoolConfig,
  userPoolConfig,
  verifyUserToken,
} from "./verify-user-token.js";
import {
  loadAccessGrants,
  loadDeclaredLabelKeys,
  canRead,
  canWrite,
  canReadCategory,
  canWriteCategory,
  type AccessGrants,
} from "./access-enforcer.js";
import { ACCOUNT_APPS_WAIT_MS, within, type OpenPlatformClient } from "./account-apps.js";
import {
  changesOfView,
  labelsOfView,
  plainRequestOf,
  readViewRows,
  recordsOfView,
  VIEW_FILE_URL_SECONDS,
  viewAddress,
  viewRead,
  type AppRowsRead,
  type PlainRequest,
} from "./library-views.js";
import { answerLibraryViewRoute, libraryViewRouteOf } from "./library-view-routes.js";
import {
  leftoversSessionPolicy,
  setFilesSessionPolicy,
  setSessionPolicy,
  viewSessionPolicy,
} from "./view-session.js";
import { answerSharedPart, sharedDataOf, sharedPartCounts } from "./app-shared-data.js";
import type { FileScope } from "./app-shared-files.js";
import { answerSharedDataRequest } from "./group-routes.js";
import {
  admit,
  asksFor,
  decide,
  holdsCommonData,
  leadsToCommonData,
  libraryOfStoredKey,
  type Caller,
  type CallerRefusal,
  type Decider,
  type LibraryId,
  type OwnScope,
  type RequestScope,
  SHARED_ROWS,
  type ViewScope,
} from "./request-scope.js";

// `pg` keeps its type parsers in module state, so this runs once, at import,
// before any client on this module issues a query. Without it the driver turns
// a `timestamp without time zone` into a `Date` using the *process* zone, and
// one stored value reads back as a different instant on a runtime that is not
// UTC. Lambda is UTC, which is exactly why the defect would stay invisible
// here and appear somewhere else. See `pg-timestamps.ts`.
applyPgTypeParsers(pg);

// ---------------------------------------------------------------------------
// Per-app credential cache (STS sessions ~15 min, refreshed at 14 min)
// ---------------------------------------------------------------------------

/** The app role and the library a session was assumed for. */
interface AppSessionKey {
  readonly appId: string;
  readonly accountId: string;
  readonly reached: ReachedLibrary | null;
}

/**
 * The library that a session reaches, and whether as its owner, through a view
 * or as a set. The files of a set, and those of each group, have a session of their
 * own, without the database (`setFilesSessionPolicy`). For its entries, a group uses
 * the session of the set (`SHARED_ROWS`). The session for leftovers names no owner,
 * and only deletes (`leftoversSessionPolicy`).
 */
type ReachedLibrary =
  | { readonly libraryId: LibraryId; readonly reaches: "own" | "view" | "set" | "set-files" }
  | typeof LEFTOVERS;

/** The leftovers of shared files, in all sets and groups of an app. */
const LEFTOVERS = { libraryId: null, reaches: "leftovers" } as const;

/**
 * One app session. The fields change in place when `renewAppCreds` replaces
 * a refused session, so every adapter built on the object signs with the
 * session it holds at the time of the call.
 */
interface CachedCreds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiresAt: number; // ms epoch
  readonly session: AppSessionKey;
}

/**
 * Keyed by app, user and kind of access: each user's session carries that user's
 * tag, and the session of a view of the same library may only read.
 */
const credentialCache = new Map<string, CachedCreds>();
const CRED_REFRESH_BUFFER_MS = 60_000; // refresh 60s before expiry
/** A link ends with its session, so a session for shared files outlives a whole link. */
const SET_FILES_REFRESH_BUFFER_MS = SHARED_FILE_LINK_SECONDS * 1000 + CRED_REFRESH_BUFFER_MS;

// ---------------------------------------------------------------------------
// Per-app HMAC secret cache (SSM SecureString, refreshed every 5 min)
// ---------------------------------------------------------------------------
//
// Every /apps/{appId}/* request is HMAC-signed (see packages/app-client/src/
// sign.ts). The verifier below reads the secret from
// /${stackPrefix}/app-creds/${appId} and keeps it per warm Lambda instance
// (stored-secrets.ts). The installer creates the SecureString once, at cloud
// install (admin-installer/src/app-creds.ts), and the app's own Lambdas sign
// with it. Its existence also marks the app installed for the device branches
// below, which decrypt nothing.

// How long a stored secret, or "installed", holds without another look at
// Parameter Store. Defaults to 5 min (trading SSM call volume for up to a
// 5-min lag on credential rotation/revocation). Overridable via
// the HMAC_CACHE_TTL_MS Lambda env var — the Tier-3 e2e suite sets it low so
// installs/uninstalls take effect promptly without waiting out the cache; left
// unset in real deployments, which keep the 5-min default.
function resolveHmacCacheTtlMs(): number {
  const raw = process.env.HMAC_CACHE_TTL_MS;
  if (raw === undefined) return 5 * 60_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 5 * 60_000;
}

const HMAC_CACHE_TTL_MS = resolveHmacCacheTtlMs();
const storedSecrets = new StoredSecrets(getSsmClient, HMAC_CACHE_TTL_MS);

let ssmClientSingleton: SSMClient | null = null;
function getSsmClient(): SSMClient {
  if (ssmClientSingleton) return ssmClientSingleton;
  ssmClientSingleton = new SSMClient({
    region: process.env.AWS_REGION ?? "us-east-1",
  });
  return ssmClientSingleton;
}

/**
 * The category the platform's own files live in, Drive-only. Today it holds
 * only the retired settings records. A device may not write it. See
 * {@link deviceMayCall}.
 */
const PLATFORM_CATEGORY = typeCategory(SETTINGS_TYPE_ID);

/**
 * Whether a signed-in device may call this route at all.
 *
 * A device acts as Starkeep Drive or an installed app, and those identities may
 * do far more than sync — Drive may delete records and write any common record.
 * A device needs a small part of that: it exchanges records, moves bytes and
 * reads the deployment's settings. So a device reaches exactly the routes its
 * host's sync calls, and nothing else. A stolen device can then sync, which its
 * key already allowed, but cannot delete records through the record routes.
 *
 * That is health, the deployment's settings, the exchange, its notice ticket
 * and the file routes
 * the object-storage adapter calls, plus a read-only view of the cloud's
 * records, which Drive's UI shows beside the local view through the local data
 * server, and the owner's public-share routes, so a person can publish a
 * public share from any device. One device client serves desktops and phones, so a phone
 * holds the same list.
 *
 * The desktop list comes from an audit of every cloud call the local data
 * server makes: its supervisor's transports, its object-storage adapters, its
 * settings read, its `/cloud/data/*` proxy and its `/data/public-shares`
 * forward.
 *
 * Writes that these routes allow are checked separately for the platform
 * category: see {@link deviceWriteRefusal}.
 */
export function deviceMayCall(method: string, subPath: string): boolean {
  if (method === "GET" && subPath === "/health") return true;
  if (method === "GET" && subPath === DEPLOYMENT_SETTINGS_ROUTE) return true;
  if (method === "POST" && subPath === "/sync/exchange") return true;
  // A notice ticket (STA-353): the channels a device may sync, nothing more.
  if (method === "POST" && subPath === PUSH_TICKET_ROUTE) return true;
  if (method === "POST" && UPLOAD_WRITE_ROUTES.has(subPath)) return true;
  if (method === "GET" && /^\/files\/.+\/(presign|stat)$/.test(subPath)) return true;
  if (method === "HEAD" && /^\/files\/.+$/.test(subPath)) return true;
  if (method === "GET" && (subPath === "/data/types" || subPath === "/data/records")) {
    return true;
  }
  if (isPublicSharesPath(subPath)) return ["GET", "POST", "PATCH", "DELETE"].includes(method);
  return false;
}

/** The owner's public-share routes: the collection and one share. */
function isPublicSharesPath(subPath: string): boolean {
  return subPath === "/data/public-shares" || /^\/data\/public-shares\/[^/]+$/.test(subPath);
}

/**
 * The routes that authorize a blob write, each naming its key in the body.
 *
 * One set, because a device reaches all of them and the platform-category
 * refusal below must cover every one: a multipart upload is the same write as
 * a single PUT, in pieces.
 */
const UPLOAD_WRITE_ROUTES: ReadonlySet<string> = new Set([
  "/files/presign",
  "/files/presign-batch",
  "/files/multipart/presign",
  "/files/multipart/complete",
]);

/**
 * A walk report in the shape a log line carries: HLCs serialized, keys
 * shortened to their first characters.
 */
export function walkSummary(walk: ByteWalkReport | null): unknown {
  if (walk === null) return null;
  const marks = (w: Record<string, HLCTimestamp>) =>
    Object.fromEntries(Object.entries(w).map(([author, hlc]) => [author, serializeHLC(hlc)]));
  return {
    from: marks(walk.from),
    to: marks(walk.to),
    pins: Object.fromEntries(
      Object.entries(walk.pins).map(([author, pin]) => [
        author,
        { key: shortKey(pin.key), hlc: serializeHLC(pin.hlc) },
      ]),
    ),
  };
}

/** Items in one presign batch; the uploader sends at most this many. */
export const MAX_PRESIGN_BATCH = 32;

/** One item of a presign batch, as the route reads it. */
export interface PresignBatchItem {
  readonly key: string;
  readonly contentType?: string;
  readonly contentHash?: string;
  readonly sizeBytes?: number;
  /** False asks only whether the cloud holds the file. */
  readonly sign: boolean;
}

/** The items a presign batch names, or why the list is refused. */
export function parsePresignBatchItems(value: unknown): PresignBatchItem[] | string {
  if (!Array.isArray(value) || value.length === 0) return "items must be a non-empty array";
  if (value.length > MAX_PRESIGN_BATCH) return `at most ${MAX_PRESIGN_BATCH} items per batch`;
  const items: PresignBatchItem[] = [];
  const seen = new Set<string>();
  for (const raw of value as unknown[]) {
    const item = (raw ?? {}) as Record<string, unknown>;
    if (typeof item.key !== "string" || item.key.length === 0) return "every item needs a key";
    if (seen.has(item.key)) return `${item.key} is named twice`;
    seen.add(item.key);
    if (item.contentType !== undefined && typeof item.contentType !== "string") {
      return "contentType must be a string";
    }
    if (item.contentHash !== undefined && typeof item.contentHash !== "string") {
      return "contentHash must be a string";
    }
    if (
      item.sizeBytes !== undefined &&
      (typeof item.sizeBytes !== "number" || !Number.isFinite(item.sizeBytes) || item.sizeBytes < 0)
    ) {
      return "sizeBytes must be a non-negative number";
    }
    if (item.sign !== undefined && item.sign !== false) return "sign may only be false";
    items.push({
      key: item.key,
      ...(item.contentType !== undefined ? { contentType: item.contentType as string } : {}),
      ...(item.contentHash !== undefined ? { contentHash: item.contentHash as string } : {}),
      ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes as number } : {}),
      sign: item.sign !== false,
    });
  }
  return items;
}

/**
 * The uploader's report on a presign batch, bounded before it reaches a log
 * line. The cloud logs it and never acts on it, so a report that is not an
 * object, or is too large, is replaced by a note rather than refusing the
 * batch.
 */
export function boundedUploadReport(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { dropped: "not an object" };
  }
  const text = JSON.stringify(value);
  return text.length > MAX_UPLOAD_REPORT_CHARS ? { dropped: `${text.length} characters` } : value;
}

/** Longest report one `upload-batch` line carries. */
const MAX_UPLOAD_REPORT_CHARS = 8_000;

/** S3's base64 SHA-256 of one part: 32 bytes, so 43 characters and one pad. */
const PART_CHECKSUM = /^[A-Za-z0-9+/]{43}=$/;

/** Presign requests per call, to bound the response; a 391 MB video is 25 parts. */
const MAX_PARTS_PER_PRESIGN = 1000;

/**
 * S3's refusals that mean the upload id or its parts no longer add up, so the
 * uploader must start a new upload. Anything else is an ordinary failure.
 */
export const MULTIPART_RESTART_ERRORS: ReadonlySet<string> = new Set([
  "NoSuchUpload",
  "InvalidPart",
  "InvalidPartOrder",
  "EntityTooSmall",
  "BadDigest",
  "InvalidRequest",
]);

/** An upload id as S3 issues it: opaque, URL-safe, never blank. */
export function isUploadId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{1,1024}$/.test(value);
}

function isPartNumber(value: unknown): value is number {
  return (
    Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MULTIPART_MAX_PARTS
  );
}

/** The parts a multipart presign names, or why the list is refused. */
export function parsePartChecksums(
  value: unknown,
): Array<{ partNumber: number; checksumSha256: string }> | string {
  if (!Array.isArray(value) || value.length === 0) return "parts must be a non-empty array";
  if (value.length > MAX_PARTS_PER_PRESIGN) {
    return `at most ${MAX_PARTS_PER_PRESIGN} parts per presign`;
  }
  const seen = new Set<number>();
  const parts: Array<{ partNumber: number; checksumSha256: string }> = [];
  for (const raw of value as unknown[]) {
    const part = (raw ?? {}) as { partNumber?: unknown; checksumSha256?: unknown };
    if (!isPartNumber(part.partNumber)) {
      return `partNumber must be an integer from 1 to ${MULTIPART_MAX_PARTS}`;
    }
    if (typeof part.checksumSha256 !== "string" || !PART_CHECKSUM.test(part.checksumSha256)) {
      return "checksumSha256 must be the base64 SHA-256 of the part";
    }
    if (seen.has(part.partNumber)) return `part ${part.partNumber} is named twice`;
    seen.add(part.partNumber);
    parts.push({ partNumber: part.partNumber, checksumSha256: part.checksumSha256 });
  }
  return parts;
}

/**
 * The parts a completion lists, or why the list is refused.
 *
 * The parts must run 1..N with no gap. The composite checksum's part count is
 * the eviction proof's input, and an upload assembled from a gapped list would
 * store a composite no node holding the file can recompute.
 */
export function parseCompletedParts(value: unknown): CompletedPart[] | string {
  if (!Array.isArray(value) || value.length === 0) return "parts must be a non-empty array";
  if (value.length > MULTIPART_MAX_PARTS) return `at most ${MULTIPART_MAX_PARTS} parts`;
  const parts: CompletedPart[] = [];
  for (const raw of value as unknown[]) {
    const part = (raw ?? {}) as { partNumber?: unknown; etag?: unknown; checksumSha256?: unknown };
    if (!isPartNumber(part.partNumber)) {
      return `partNumber must be an integer from 1 to ${MULTIPART_MAX_PARTS}`;
    }
    if (typeof part.etag !== "string" || part.etag.length === 0 || part.etag.length > 128) {
      return "etag must be the ETag the part's PUT returned";
    }
    if (typeof part.checksumSha256 !== "string" || !PART_CHECKSUM.test(part.checksumSha256)) {
      return "checksumSha256 must be the base64 SHA-256 of the part";
    }
    parts.push({
      partNumber: part.partNumber,
      etag: part.etag,
      checksumSha256: part.checksumSha256,
    });
  }
  parts.sort((a, b) => a.partNumber - b.partNumber);
  if (parts.some((p, i) => p.partNumber !== i + 1)) {
    return "parts must run from 1 with no gap or repeat";
  }
  return parts;
}

/**
 * Why a device's write to one of its permitted routes is refused, or null.
 *
 * The routes in {@link deviceMayCall} still let Drive write anything, and two of
 * them carry writes: an exchange carries records, and a presign authorizes an
 * upload. A phone never writes the platform category — it reads the settings
 * file and leaves losing copies for the cloud to tombstone — so a device that
 * tries is refused whole.
 *
 * Checked in the gate, from the raw body, so every rule about devices sits in
 * one place. A body that does not parse is left to the route, which refuses it.
 */
export function deviceWriteRefusal(method: string, subPath: string, body: Buffer): string | null {
  if (method !== "POST") return null;
  if (subPath !== "/sync/exchange" && !UPLOAD_WRITE_ROUTES.has(subPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8") || "{}");
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const refusal = "A device may not write the platform's own files";
  if (subPath === "/sync/exchange") {
    const records = (parsed as { records?: unknown }).records;
    if (!Array.isArray(records)) return null;
    const touchesPlatform = records.some((r: unknown) => {
      const type = typeof r === "object" && r !== null ? (r as { type?: unknown }).type : undefined;
      return typeof type === "string" && typeCategory(type) === PLATFORM_CATEGORY;
    });
    return touchesPlatform ? refusal : null;
  }
  // A batch names its keys per item; the single routes name one key, or a
  // type the broker builds the key from.
  const named: Array<{ key?: unknown; type?: unknown }> =
    subPath === "/files/presign-batch"
      ? Array.isArray((parsed as { items?: unknown }).items)
        ? ((parsed as { items: unknown[] }).items as Array<{ key?: unknown; type?: unknown }>)
        : []
      : [parsed as { key?: unknown; type?: unknown }];
  const touchesPlatform = named.some(
    (item) =>
      (typeof item?.key === "string" &&
        categoryFromCommonDataObjectKey(item.key) === PLATFORM_CATEGORY) ||
      (typeof item?.type === "string" && typeCategory(item.type) === PLATFORM_CATEGORY),
  );
  return touchesPlatform ? refusal : null;
}

/**
 * Why a mobile app's exchange on its own app's channel is refused, or null.
 *
 * That channel carries the app's private rows and no common records. The
 * per-app transport would drop pushed records and labels unread, so a push
 * carrying any is refused whole rather than dropped: common data reaches the
 * cloud through the Drive channel's scoped checks (`mobilePushRefusal`) or
 * not at all. Checked in the gate from the raw body, like
 * {@link deviceWriteRefusal}; a body that does not parse is left to the route.
 */
export function appChannelPushRefusal(
  method: string,
  subPath: string,
  body: Buffer,
): string | null {
  if (method !== "POST" || subPath !== "/sync/exchange") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8") || "{}");
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { records, labels } = parsed as { records?: unknown; labels?: unknown };
  const carries = (list: unknown) => Array.isArray(list) && list.length > 0;
  return carries(records) || carries(labels)
    ? "A mobile app pushes common records and labels on the Drive channel only"
    : null;
}

/**
 * Why an exchange is refused for naming another user's objects, or null.
 *
 * A pushed record or file-index row names its blob by key, and the key
 * carries its owner's segment. The exchange applies rows and later answers
 * byte-coverage questions by those keys, so a key under another user's
 * segment would plant a row pointing at that user's bytes. Every key a push
 * names must be the caller's own. Rows with no key carry no blob and pass.
 */
export function exchangeKeyRefusal(
  body: {
    readonly records?: ReadonlyArray<{ readonly objectStorageKey?: string | null }>;
    readonly appSyncableRows?: PushedAppRows;
  },
  userId: string,
): string | null {
  const foreign = (key: unknown): boolean =>
    typeof key === "string" && key.length > 0 && userIdFromObjectKey(key) !== userId;
  for (const record of body.records ?? []) {
    if (foreign(record.objectStorageKey)) {
      return `A pushed record names ${record.objectStorageKey}, which is not under this user's segment`;
    }
  }
  for (const key of fileRowKeys(body.appSyncableRows)) {
    if (foreign(key))
      return `A pushed file row names ${String(key)}, which is not under this user's segment`;
  }
  return null;
}

/** An app's rows as an exchange pushes them. */
type PushedAppRows = ReadonlyArray<{
  readonly table: string;
  readonly row?: Record<string, unknown>;
  readonly where?: Record<string, unknown>;
}>;

/** Every value that names a blob in the pushed rows of the app's file index. */
function fileRowKeys(rows: PushedAppRows | undefined): unknown[] {
  return (rows ?? [])
    .filter((entry) => entry.table === FILE_RECORDS_TABLE)
    .flatMap((entry) => [
      entry.row?.["id"],
      entry.row?.["object_storage_key"],
      entry.where?.["id"],
    ]);
}

/**
 * Whether a pushed row of the app's file index names a blob of common data. An
 * account without common data pushes no such row.
 */
export function namesCommonDataBlob(rows: PushedAppRows | undefined): boolean {
  return fileRowKeys(rows).some(
    (key) => typeof key === "string" && key.startsWith(COMMON_DATA_KEY_PREFIX),
  );
}

// ---------------------------------------------------------------------------
// Account groups
// ---------------------------------------------------------------------------
//
// Two Cognito groups define an account. `starkeep-admins` administers the
// deployment, and being an admin opens no data. `starkeep-users` holds common
// data. The identity pool hands AWS credentials to admins only. Each door reads
// the groups from the ID token's `cognito:groups` claim, and `request-scope.ts`
// decides about them.

export const ADMINS_GROUP = "starkeep-admins";
/** Shared with the devices, which check it at sign-in. */
export { DATA_GROUP };

function appCredentialName(appId: string): string {
  const stackPrefix = process.env.STACK_PREFIX;
  if (!stackPrefix) throw new Error("STACK_PREFIX env var is required");
  return `/${stackPrefix}/app-creds/${appId}`;
}

function appHmacSecretOf(raw: string | undefined): string | null {
  if (!raw) return null;
  return (JSON.parse(raw) as { hmacSecret?: string }).hmacSecret || null;
}

async function loadAppHmacSecret(appId: string): Promise<string | null> {
  try {
    return await storedSecrets.read(appCredentialName(appId), appHmacSecretOf);
  } catch (err) {
    if (err instanceof ParameterNotFound) return null;
    throw err;
  }
}

/**
 * Whether the cloud holds the app: the installer writes the app's credential
 * as a whole, and an uninstall deletes it. An entry that somebody damaged by
 * hand counts as installed too, though it refuses the app's own signed
 * requests.
 */
function isAppInstalled(appId: string): Promise<boolean> {
  return storedSecrets.exists(appCredentialName(appId));
}

/**
 * Why a signed-in device may not sync on `appId`'s channel, or null when it
 * may (STA-353). The device branch's gate asks it for the path's app, and the
 * notice ticket route asks it for each channel a computer requests, so one
 * check decides both: a check added here narrows the ticket with no second
 * change.
 *
 * The check is that the cloud holds the app: the entry of its HMAC credential
 * exists, as it does for a mobile-only registration too. SSM errors other than
 * "not found" propagate.
 */
async function deviceChannelRefusal(
  claims: { sub: string },
  appId: string,
): Promise<string | null> {
  void claims;
  return (await isAppInstalled(appId)) ? null : `Unknown app: ${appId}`;
}

/** Whether an AWS error is a throttle, which a caller may retry. */
function isThrottled(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name ?? "";
  return /Throttl|TooManyRequests|RequestLimitExceeded|Rate exceeded/i.test(
    `${name} ${(err as Error | null)?.message ?? ""}`,
  );
}

// Freshness window for the signed timestamp (skew-tolerant). Mirrors
// APP_SIG_MAX_SKEW_MS in @starkeep/app-client/src/sign.ts; hand-kept because
// this handler is a separately-deployed artifact and cannot import the package.
const APP_SIG_MAX_SKEW_MS = 5 * 60_000;

// Canonical signed path: pathname only, percent-decoded. Mirrors
// canonicalSignedPath in @starkeep/app-client/src/sign.ts. The subPath the
// handler routes on is already query-free and slash-normalized by API Gateway;
// decoding here aligns it with the logical path the client signed.
function canonicalSignedPath(path: string): string {
  const q = path.indexOf("?");
  const pathname = q >= 0 ? path.slice(0, q) : path;
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

// The mark of a request that the app's own server code makes. Mirrors
// APP_SERVER_HEADER and APP_SERVER_PREFIX in @starkeep/app-client/src/sign.ts.
const APP_SERVER_HEADER = "x-starkeep-app-server";
const APP_SERVER_PREFIX = "app-server:";

/** The one refusal that another secret could turn into a yes. */
const INVALID_SIGNATURE = "Invalid signature";

/**
 * Verify the X-Starkeep-App-{Id,Sig,Ts} headers against the appId + subPath
 * from the URL. Returns ok on success; an error object otherwise. Mirrors
 * `signRequest` in @starkeep/app-client/src/sign.ts: the signature binds
 * method, path, and a timestamp (enforced against a freshness window) so a
 * captured request can be neither replayed against a different endpoint nor
 * replayed indefinitely.
 *
 * Body is the raw request bytes the client signed. GET/HEAD sign over the
 * empty string. For base64-encoded API Gateway events we must decode first
 * so the bytes match what the client transmitted.
 *
 * `appServer` says whether the request carries the mark of the app's own server
 * code: the header, and a signature over the marked text. A header beside an
 * unmarked signature leaves the request as an unmarked one, because an app may
 * forward every header that a page sent.
 */
export function validateAppHmac(
  pathAppId: string,
  method: string,
  subPath: string,
  headers: Record<string, string | undefined>,
  bodyBytes: Buffer,
  hmacSecret: string,
): { ok: true; appServer: boolean } | { ok: false; status: number; message: string } {
  const headerAppId =
    headers["x-starkeep-app-id"] ?? headers["X-Starkeep-App-Id"] ?? headers["X-STARKEEP-APP-ID"];
  const headerSig =
    headers["x-starkeep-app-sig"] ?? headers["X-Starkeep-App-Sig"] ?? headers["X-STARKEEP-APP-SIG"];
  const headerTs =
    headers["x-starkeep-app-ts"] ?? headers["X-Starkeep-App-Ts"] ?? headers["X-STARKEEP-APP-TS"];
  if (!headerAppId || !headerSig || !headerTs) {
    return { ok: false, status: 401, message: "Missing X-Starkeep-App-{Id,Sig,Ts} headers" };
  }
  if (headerAppId !== pathAppId) {
    return { ok: false, status: 401, message: "Header appId does not match path" };
  }
  const tsMs = Number(headerTs);
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > APP_SIG_MAX_SKEW_MS) {
    return { ok: false, status: 401, message: "Stale or invalid signature timestamp" };
  }
  const isEmptyBody = method === "GET" || method === "HEAD";
  const signedBody = isEmptyBody ? Buffer.alloc(0) : bodyBytes;
  const signs = (prefix: string): boolean => {
    const text = `${prefix}${pathAppId}:${method.toUpperCase()}:${canonicalSignedPath(subPath)}:${tsMs}:`;
    const expected = createHmac("sha256", hmacSecret)
      .update(
        Buffer.concat([
          Buffer.from(text, "utf8") as unknown as Uint8Array,
          signedBody as unknown as Uint8Array,
        ]) as unknown as Uint8Array,
      )
      .digest("hex");
    return (
      expected.length === headerSig.length &&
      timingSafeEqual(
        Buffer.from(expected, "utf8") as unknown as Uint8Array,
        Buffer.from(headerSig, "utf8") as unknown as Uint8Array,
      )
    );
  };
  const claimsMark = Object.keys(headers).some(
    (name) => name.toLowerCase() === APP_SERVER_HEADER && headers[name] !== undefined,
  );
  if (claimsMark && signs(APP_SERVER_PREFIX)) return { ok: true, appServer: true };
  if (signs("")) return { ok: true, appServer: false };
  return { ok: false, status: 401, message: INVALID_SIGNATURE };
}

/**
 * {@link validateAppHmac}, with a second check for a secret that changed since
 * the cloud last looked, as after a reinstall. A wrong signature makes the
 * cloud ask once, without decrypting, and only a new secret is decrypted and
 * checked. When Parameter Store does not answer, the refusal stands.
 */
async function checkAppHmac(
  appId: string,
  method: string,
  subPath: string,
  headers: Record<string, string | undefined>,
  bodyBytes: Buffer,
  hmacSecret: string,
): Promise<ReturnType<typeof validateAppHmac>> {
  const check = validateAppHmac(appId, method, subPath, headers, bodyBytes, hmacSecret);
  if (check.ok || check.message !== INVALID_SIGNATURE) return check;
  const current = await storedSecrets
    .readAgain(appCredentialName(appId), appHmacSecretOf)
    .catch(() => null);
  if (!current || current === hmacSecret) return check;
  return validateAppHmac(appId, method, subPath, headers, bodyBytes, current);
}

/**
 * Credentials for one app's role, acting for one user.
 *
 * The session carries the `starkeep:userId` tag, and the per-app boundary and
 * runtime policy scope every common-data and app-file object to it, so S3 itself
 * refuses one user's session another user's objects — the IAM layer under
 * the broker's own key checks. `reached` null is a session that names no user,
 * which reaches no user's objects: the health check and the S3-event path,
 * which write only database rows.
 *
 * The session of a view of another person's library carries the owner's tag and
 * a policy that leaves it reading alone (`view-session.ts`). The sessions of a
 * set carry the set's ID as the tag, one for the rows and one for the files, and
 * the session for the files of a group carries the group's ID. The session for
 * leftovers has no tag.
 */
async function getAppCreds(
  appId: string,
  accountId: string,
  reached: ReachedLibrary | null,
): Promise<CachedCreds> {
  const cacheKey = credentialCacheKey(appId, reached);
  const cached = credentialCache.get(cacheKey);
  const bufferMs =
    reached?.reaches === "set-files" ? SET_FILES_REFRESH_BUFFER_MS : CRED_REFRESH_BUFFER_MS;
  if (cached && cached.expiresAt - Date.now() > bufferMs) {
    return cached;
  }

  const stackPrefix = process.env.STACK_PREFIX;
  const region = process.env.AWS_REGION ?? "us-east-1";
  if (!stackPrefix) {
    throw new Error("STACK_PREFIX env var is required");
  }

  const appRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-app-${appId}-role`;

  // Single-hop AssumeRole: the CDS Lambda exec role's broker-power policy
  // permits sts:AssumeRole on ${prefix}-app-*, and every per-app role's
  // trust policy lists the CDS role as a principal. No Manager involvement.
  const sts = new STSClient({ region });
  const appResult = await sts.send(
    new AssumeRoleCommand({
      RoleArn: appRoleArn,
      RoleSessionName: `lambda-app-${appId}-${Date.now()}`,
      DurationSeconds: 900,
      ...(reached !== null && reached.libraryId !== null
        ? { Tags: [{ Key: SESSION_USER_TAG, Value: reached.libraryId }] }
        : {}),
      ...(reached?.reaches === "set"
        ? {
            Policy: setSessionPolicy({
              region,
              accountId,
              databaseHost: requiredEnv("AURORA_ENDPOINT"),
            }),
          }
        : {}),
      ...(reached?.reaches === "set-files"
        ? {
            Policy: setFilesSessionPolicy({
              bucket: requiredEnv("S3_BUCKET"),
              appId,
              ownerId: reached.libraryId,
            }),
          }
        : {}),
      ...(reached?.reaches === "leftovers"
        ? { Policy: leftoversSessionPolicy({ bucket: requiredEnv("S3_BUCKET"), appId }) }
        : {}),
      ...(reached?.reaches === "view"
        ? {
            Policy: viewSessionPolicy({
              region,
              accountId,
              databaseHost: requiredEnv("AURORA_ENDPOINT"),
              bucket: requiredEnv("S3_BUCKET"),
              owner: reached.libraryId,
            }),
          }
        : {}),
    }),
  );
  const ac = appResult.Credentials;
  if (!ac?.AccessKeyId || !ac.SecretAccessKey || !ac.SessionToken || !ac.Expiration) {
    throw new Error(`Failed to assume app role for ${appId}`);
  }

  const creds: CachedCreds = {
    accessKeyId: ac.AccessKeyId,
    secretAccessKey: ac.SecretAccessKey,
    sessionToken: ac.SessionToken,
    expiresAt: ac.Expiration.getTime(),
    session: { appId, accountId, reached },
  };
  credentialCache.set(cacheKey, creds);
  if (reached?.reaches === "set") {
    // A session for shared files opens no database, so nothing refuses one of a
    // role that a reinstall deleted. Those of the set, of each group and of the
    // leftovers therefore never outlive the session for the entries, which each
    // request about a file opens first. Ended sessions go, too, because every
    // group adds one.
    for (const [key, { session, expiresAt }] of credentialCache) {
      const kind = session.reached?.reaches;
      const ofFiles = kind === "set-files" || kind === "leftovers";
      if ((ofFiles && session.appId === appId) || expiresAt <= Date.now()) {
        credentialCache.delete(key);
      }
    }
  }
  return creds;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}

function credentialCacheKey(appId: string, reached: ReachedLibrary | null): string {
  return JSON.stringify([appId, reached?.libraryId ?? null, reached?.reaches ?? null]);
}

/**
 * Replace a session that a service refused as invalid or expired: drop the
 * cache entry that still holds it, assume the app's role again, and copy the
 * new session into `creds`, so the request's other adapters sign with it too.
 *
 * An uninstall deletes the app's role, and a reinstall creates it again under
 * the same name with a new principal id. The old role's sessions stop working
 * at once, while the cache would keep handing them out for up to 14 minutes
 * (STA-305). A `creds` that no longer holds `refusedToken` was renewed
 * already, by another client of the same request.
 */
async function renewAppCreds(creds: CachedCreds, refusedToken: string): Promise<void> {
  if (creds.sessionToken !== refusedToken) return;
  const { appId, accountId, reached } = creds.session;
  const cacheKey = credentialCacheKey(appId, reached);
  if (credentialCache.get(cacheKey)?.sessionToken === refusedToken) {
    credentialCache.delete(cacheKey);
  }
  const fresh = await getAppCreds(appId, accountId, reached);
  if (creds.sessionToken !== refusedToken) return;
  creds.accessKeyId = fresh.accessKeyId;
  creds.secretAccessKey = fresh.secretAccessKey;
  creds.sessionToken = fresh.sessionToken;
  creds.expiresAt = fresh.expiresAt;
}

/**
 * Whether a connect failed because the database refused the session's token
 * itself, as DSQL does for a session of a deleted role: "unable to accept
 * connection, access denied" with the hint "The security token included in
 * the request is invalid." An expired session reads "is expired".
 */
function isRefusedSessionToken(err: unknown): boolean {
  const e = err as { message?: string; hint?: string; detail?: string };
  const text = [e?.message, e?.hint, e?.detail].filter(Boolean).join(" ").toLowerCase();
  return /security token included in the request is (invalid|expired)/.test(text);
}

/**
 * Whether STS denied an AssumeRole, as it does for a role created a moment ago
 * whose trust policy has not yet propagated. The installer's role chain
 * retries the same signature (`isPropagationError` in
 * `admin-installer/src/session.ts`); the Lambda artifact cannot import the
 * installer, so the two copies stay in step by hand.
 */
function isAssumeRoleDenied(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  const message = (err as { message?: string })?.message ?? "";
  return name === "AccessDenied" || /not authorized to perform: sts:AssumeRole/i.test(message);
}

// Account ID parsed from the Lambda invocation context's ARN. Lambda does not
// expose the function ARN as an env var — only the invocation context does
// (`context.invokedFunctionArn`), so the caller must thread it in.
function getAccountId(invokedFunctionArn: string): string {
  const arnParts = invokedFunctionArn.split(":");
  const accountId = arnParts[4];
  if (!accountId) {
    throw new Error(`Cannot parse account ID from invokedFunctionArn: ${invokedFunctionArn}`);
  }
  return accountId;
}

// ---------------------------------------------------------------------------
// Per-app DSQL client factory
// ---------------------------------------------------------------------------

// DSQL refuses a connection whose IAM→PG role mapping isn't yet authorized with
// SQLSTATE 28000 (invalid_authorization_specification), which the pg driver
// surfaces as `error: unable to accept connection, access denied`; 28P01
// (invalid_password) is the adjacent shape. Detect both by code, falling back
// to the message when the driver doesn't attach a code to the connect error.
function isConnectAuthDenied(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e?.code === "28000" || e?.code === "28P01") return true;
  return (e?.message ?? "").toLowerCase().includes("unable to accept connection");
}

class AppDsqlClientFactory implements DatabaseClientFactory {
  constructor(
    private readonly appId: string,
    private readonly creds: CachedCreds,
    private readonly stackPrefix: string,
  ) {}

  async createClient(options: AuroraDsqlDatabaseAdapterOptions): Promise<DatabaseClient> {
    const { hostname, region } = options;
    const pgUser = `${this.stackPrefix}_app_${this.appId}`.toLowerCase().replace(/-/g, "_");
    const creds = this.creds;

    const connectOnce = async (): Promise<pg.Client> => {
      const signer = new DsqlSigner({
        hostname,
        region,
        credentials: {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          sessionToken: creds.sessionToken,
        },
      });
      const token = await signer.getDbConnectAuthToken();
      const client = new pg.Client({
        host: hostname,
        port: 5432,
        database: options.database ?? "postgres",
        user: pgUser,
        password: token,
        ssl: { rejectUnauthorized: true },
        connectionTimeoutMillis: CONNECT_LIMIT_MS,
      });
      // Without an 'error' listener, an async socket failure (idle timeout,
      // network blip) emits 'error' on the Client with no handler → Node
      // throws uncaughtException → the Lambda worker dies mid-invocation and
      // API Gateway returns its default 500. Attach a no-op-with-log listener
      // so socket errors stay async failures we can surface in CloudWatch
      // instead of process-killers.
      client.on("error", (err) => {
        console.warn("[cds] pg client async error:", (err as Error).message);
      });
      try {
        await client.connect();
      } catch (err) {
        // connect() rejected — the client owns a half-open socket; close it so a
        // failed attempt doesn't leak an fd or a dangling 'error' emitter before
        // the retry mints a fresh client.
        await closeClient(client).catch(() => {});
        throw err;
      }
      return client;
    };

    // Connect-time authorization can transiently fail right after an app is
    // installed: DSQL maps the app's IAM role to its PG role via `AWS IAM GRANT`
    // (admin-installer/src/dsql-ddl.ts), and that mapping takes time to
    // propagate into DSQL's connection authorizer. Until it does, connect()
    // rejects with SQLSTATE 28000 ("unable to accept connection, access
    // denied"). Retry with bounded backoff so a just-installed app becomes
    // usable without a hard 500. Only the connection is retried: a statement
    // that the database refuses fails the request, because a new connection
    // would not know the open transaction (STA-543). The budget stays well under
    // the API Gateway ~30s integration timeout; propagation longer than that is
    // a gate-at-install concern, not something to absorb per request.
    //
    // A connect refused for the session's token itself gets one renewal of
    // the session first, with no wait: the cached session may belong to a
    // role that a reinstall deleted and created again (STA-305). A refusal
    // after the renewal takes the bounded retry with the new session, which
    // covers a recreated role whose mapping DSQL has not yet propagated. A
    // renewal that STS denies, because the recreated role's trust policy has
    // not yet propagated, takes the same bounded retry and renews again.
    //
    // A connection that did not open, because the network failed or the
    // database stayed silent, gets one new attempt at once (STA-492). The
    // attempt counts apart from the refusals above, once per call.
    const createPgClient = async (): Promise<pg.Client> => {
      const maxAttempts = 6;
      const maxDelayMs = 4000;
      let delay = 500;
      let renewed = false;
      let refusedToken: string | undefined;
      const start = Date.now();
      const wait = async () => {
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, maxDelayMs);
      };
      const connect = withNewAttempt(`[cds] dsql connect for ${this.appId}`, connectOnce);
      for (let attempt = 1; ; attempt++) {
        if (refusedToken !== undefined) {
          try {
            await renewAppCreds(creds, refusedToken);
            refusedToken = undefined;
          } catch (err) {
            if (attempt >= maxAttempts || !isAssumeRoleDenied(err)) throw err;
            const elapsed = ((Date.now() - start) / 1000).toFixed(1);
            console.warn(
              `[cds] dsql connect for ${this.appId}: attempt ${attempt} could not assume the ` +
                `app's role (${(err as Error).message}) at ${elapsed}s, retrying in ${(delay / 1000).toFixed(1)}s`,
            );
            await wait();
            continue;
          }
        }
        const sessionToken = creds.sessionToken;
        try {
          const client = await connect();
          if (attempt > 1) {
            const elapsed = ((Date.now() - start) / 1000).toFixed(1);
            console.log(
              `[cds] dsql connect for ${this.appId}: succeeded on attempt ${attempt} after ${elapsed}s`,
            );
          }
          return client;
        } catch (err) {
          if (!renewed && attempt < maxAttempts && isRefusedSessionToken(err)) {
            renewed = true;
            refusedToken = sessionToken;
            console.warn(
              `[cds] dsql connect for ${this.appId}: attempt ${attempt} refused the ` +
                `session's token (${(err as Error).message}), assuming the app's role again`,
            );
            continue;
          }
          if (attempt >= maxAttempts || !isConnectAuthDenied(err)) throw err;
          const elapsed = ((Date.now() - start) / 1000).toFixed(1);
          console.warn(
            `[cds] dsql connect for ${this.appId}: attempt ${attempt} refused ` +
              `(${(err as Error).message}) at ${elapsed}s, retrying in ${(delay / 1000).toFixed(1)}s`,
          );
          await wait();
        }
      }
    };

    const client = await createPgClient();
    // A view sends each statement in a read-only transaction of its own.
    const reading = onlyReads(creds.session.reached?.reaches ?? null);
    const inTurn = oneAfterTheOther();
    return {
      async query(text, values) {
        const { rows } = reading
          ? await inTurn(() => queryReadOnly(client, text, values))
          : await client.query(text, values);
        return { rows };
      },
      end: () => closeClient(client),
    };
  }
}

// ---------------------------------------------------------------------------
// Per-request adapter creation (not cached — creds are cached separately)
// ---------------------------------------------------------------------------

// Test seam: every DB access in the handler flows through one
// DatabaseClientFactory (the records adapter, the grants/clock client, and the
// app-syncable source all call createClient on the factory makeAdapters
// returns), so swapping the factory here is sufficient to fake DSQL entirely.
/**
 * Test seam for the mobile key route: a revocation list in place of Google's.
 * Never set in a Lambda. The proofs of hardware have no seam: tests replace
 * `phone-proofs.ts` as a module.
 */
let revokedSerialsOverride: Set<string> | null = null;
export function __setRevokedSerialsForTests(revoked: Set<string> | null): void {
  revokedSerialsOverride = revoked;
}

/**
 * Every app with a registered Android build, read as Starkeep Drive. A phone's
 * key registration asks before its admission, so the session names no user.
 */
async function loadMobileIdentities(accountId: string): Promise<MobileIdentity[]> {
  const creds = await getAppCreds(DRIVE_APP_ID, accountId, null);
  const { clientFactory, auroraEndpoint, region } = makeConnection(DRIVE_APP_ID, creds);
  const client = await clientFactory.createClient({ hostname: auroraEndpoint, region });
  try {
    const q = postgresCompiler
      .selectFrom(CLOUD_TABLES.appMobileIdentities)
      .select(["app_id", "android_package", "android_cert_digests"])
      .compile();
    const result = await client.query(q.sql, [...q.parameters]);
    return (result.rows as Array<Record<string, string>>).map((r) => ({
      appId: r["app_id"]!,
      androidPackage: r["android_package"]!,
      certDigests: JSON.parse(r["android_cert_digests"]!) as string[],
    }));
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Whether `appId`'s mobile app is installed. The registry writes and deletes
 * the identity row in the same transaction as `platform.app_registry.mobile_app`,
 * so the row exists exactly while the column is true. The broker reads the
 * row because every role may read it, and only the installer may read the
 * registry.
 */
async function mobileAppRegistered(client: DatabaseClient, appId: string): Promise<boolean> {
  const q = postgresCompiler
    .selectFrom(CLOUD_TABLES.appMobileIdentities)
    .select("app_id")
    .where("app_id", "=", appId)
    .compile();
  return (await client.query(q.sql, [...q.parameters])).rows.length > 0;
}

/**
 * Why a mobile app's exchange push on the Drive channel is refused, or null.
 * The push is refused whole: dropping rows from it would leave the phone
 * believing they landed.
 *
 * Every pushed record must be of a type the app may write, and its file must
 * sit in that type's category. A record id that already names a row of a type
 * the app may not write is refused too, because the write would overwrite it.
 * Every pushed label must be the app's own, on a declared key, and on a record
 * the app may read, and must carry that record's type. The type scope narrows
 * labels by their `recordType`, so a forged one would hand the label to a
 * phone whose grants exclude the record. A mobile app has no app-private rows
 * on this channel.
 */
async function mobilePushRefusal(
  body: {
    readonly records?: ReadonlyArray<{
      readonly id: string;
      readonly type: string;
      readonly objectStorageKey?: string | null;
    }>;
    readonly labels?: ReadonlyArray<{
      readonly recordId: string;
      readonly appId: string;
      readonly key: string;
      readonly recordType?: string;
    }>;
    readonly appSyncableRows?: ReadonlyArray<unknown>;
  },
  scope: { appId: string; grants: AccessGrants; declaredKeys: ReadonlySet<string> },
  existingTypes: (ids: string[]) => Promise<Map<string, string>>,
): Promise<string | null> {
  const records = body.records ?? [];
  for (const record of records) {
    if (!canWrite(scope.grants, record.type)) {
      return `${scope.appId} may not write ${record.type} records`;
    }
    const key = record.objectStorageKey;
    if (key && categoryFromCommonDataObjectKey(key) !== typeCategory(record.type)) {
      return `A pushed ${record.type} record names a file in another category`;
    }
  }
  if ((body.appSyncableRows?.length ?? 0) > 0) {
    return "A mobile app pushes its app-private rows on its own channel only";
  }
  const pushedTypes = new Map(records.map((r) => [r.id, r.type]));
  const labels = body.labels ?? [];
  const ids = [...new Set([...records.map((r) => r.id), ...labels.map((l) => l.recordId)])];
  const existing = ids.length > 0 ? await existingTypes(ids) : new Map<string, string>();
  for (const record of records) {
    const current = existing.get(record.id);
    if (current !== undefined && !canWrite(scope.grants, current)) {
      return `A pushed record would overwrite a ${current} record`;
    }
  }
  for (const label of labels) {
    if (label.appId !== scope.appId) return `${scope.appId} may not write ${label.appId}'s labels`;
    if (!scope.declaredKeys.has(label.key)) {
      return `${scope.appId}'s manifest declares no label key ${label.key}`;
    }
    const type = pushedTypes.get(label.recordId) ?? existing.get(label.recordId);
    if (type === undefined || !canRead(scope.grants, type)) {
      return `A pushed label names a record ${scope.appId} may not read`;
    }
    if (label.recordType !== type) {
      return `A pushed label claims type ${String(label.recordType)} for a ${type} record`;
    }
  }
  return null;
}

let databaseClientFactoryOverride: DatabaseClientFactory | null = null;
export function __setDatabaseClientFactoryForTests(factory: DatabaseClientFactory | null): void {
  databaseClientFactoryOverride = factory;
}

/** Overlapping statements the test factory's clients refused, with their stacks. */
const overlapRefusals: string[] = [];
/**
 * The overlaps refused since the last call. Many paths catch and log their
 * errors, so a refusal there fails no assertion by itself; each suite that
 * installs a factory asserts this is empty after every test.
 */
export function __takeOverlapRefusalsForTests(): string[] {
  return overlapRefusals.splice(0);
}

/**
 * A factory whose clients refuse any statement against an owned table that
 * the user-scoped compiler did not compile, and any write the node watermark
 * tables would not see. The scoped compiler is the cut between users; this is
 * the tripwire for code that goes around it. Each client also flags a
 * statement that starts while another is running on it. See
 * storage-aurora-dsql's `owner-scope.ts`, `node-watermarks.ts` and
 * `single-flight.ts`. Each statement also goes into the request's note of its
 * writes (`database-connection.ts`).
 *
 * A test's factory runs under `"throw"` and records each refusal for
 * `__takeOverlapRefusalsForTests`, so a suite fails on an overlap even where a
 * `catch` block swallows it. The deployed broker only warns, because `pg` 8
 * still queues the statement.
 */
function ownerGuardedFactory(
  inner: DatabaseClientFactory,
  singleFlight: SingleFlightOptions,
): DatabaseClientFactory {
  return {
    async createClient(options) {
      const client = await inner.createClient(options);
      return guardSingleFlight(
        guardNodeWatermarks({
          query(text, values) {
            assertOwnerScoped(text);
            noteStatement(text);
            return client.query(text, values);
          },
          end: () => client.end(),
        }),
        singleFlight,
      );
    },
  };
}

/** The bytes of the shared files in one place, through a session that reaches no others. */
const openSharedFiles = async ({ appId, libraryId }: FileScope, accountId: string) =>
  makeStorage(await getAppCreds(appId, accountId, { libraryId, reaches: "set-files" }));

function makeStorage(creds: CachedCreds): S3ObjectStorageAdapter {
  const region = process.env.AWS_REGION ?? "us-east-1";
  const s3Bucket = process.env.S3_BUCKET;
  if (!s3Bucket) throw new Error("S3_BUCKET env var is required");
  // A provider, not a copy: the client reads the session at its first call,
  // after a database connect may have renewed it (`renewAppCreds`).
  return new S3ObjectStorageAdapter({
    bucketName: s3Bucket,
    region,
    credentialProvider: () =>
      Promise.resolve({
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
      }),
  });
}

/** The DSQL connection pieces for one app's role, every client guarded. */
function makeConnection(appId: string, creds: CachedCreds) {
  const region = process.env.AWS_REGION ?? "us-east-1";
  const auroraEndpoint = process.env.AURORA_ENDPOINT;
  const stackPrefix = process.env.STACK_PREFIX ?? "starkeep";
  if (!auroraEndpoint) throw new Error("AURORA_ENDPOINT env var is required");
  const clientFactory = databaseClientFactoryOverride
    ? ownerGuardedFactory(databaseClientFactoryOverride, {
        onOverlap: "throw",
        onRefuse: (error) => overlapRefusals.push(error.stack ?? error.message),
      })
    : ownerGuardedFactory(new AppDsqlClientFactory(appId, creds, stackPrefix), {
        onOverlap: "warn",
      });
  return { clientFactory, auroraEndpoint, region };
}

/**
 * The adapters for one request: one app's role, acting for one user. The
 * database adapter reads and writes only `libraryId`'s rows.
 */
function makeAdapters(appId: string, creds: CachedCreds, libraryId: LibraryId) {
  const { clientFactory, auroraEndpoint, region } = makeConnection(appId, creds);
  const db = new AuroraDsqlDatabaseAdapter(
    { hostname: auroraEndpoint, region },
    clientFactory,
    libraryId,
  );
  const storage = makeStorage(creds);
  return { db, storage, clientFactory, auroraEndpoint, region };
}

/**
 * The app-scoped health check: the database answers and the bucket is
 * reachable. It reads no one's data, so it needs no user.
 */
async function checkAppHealth(appId: string, creds: CachedCreds) {
  const { clientFactory, auroraEndpoint, region } = makeConnection(appId, creds);
  // A connection that cannot open is an error, as it is on every other route;
  // a connection that opens and cannot answer is a degraded database.
  const client = await clientFactory.createClient({ hostname: auroraEndpoint, region });
  let dbHealthy = false;
  try {
    await client.query("SELECT 1");
    dbHealthy = true;
  } catch {
    dbHealthy = false;
  } finally {
    await client.end().catch(() => {});
  }
  const storageHealthy = await makeStorage(creds).healthCheck();
  return {
    status: dbHealthy && storageHealthy ? "ok" : "degraded",
    db: dbHealthy,
    storage: storageHealthy,
    protocolVersion: PROTOCOL_VERSION,
    ...syncHealthFields(),
  };
}

/**
 * How long the read of the platform's state may take in all: the connection,
 * the statements and the close. Every request but a health check waits for it,
 * so a silent database would otherwise hold them all (STA-449).
 */
const PLATFORM_READ_LIMIT_MS = 5_000;

// The maintenance flag and the ledger, read as Drive (the grant is PUBLIC)
// and cached per container; see platform-state.ts.
function platformStateFor(accountId: string): Promise<PlatformState | null> {
  return cachedPlatformState(async () => {
    const startedAt = Date.now();
    const opening = platformClient(accountId, []);
    try {
      const read = opening.then((client) =>
        readPlatformState((text, values) => client.query(text, values)),
      );
      return await within(read, PLATFORM_READ_LIMIT_MS);
    } finally {
      // Runs in the background once the limit passed, and closes a connection
      // that opens later too.
      const closed = opening.then((client) => client.end());
      const left = Math.max(0, startedAt + PLATFORM_READ_LIMIT_MS - Date.now());
      await within(closed, left).catch(() => {});
    }
  });
}

// Per-Lambda-instance nodeId. The HLC clock requires nodeId to be unique
// per replica — using a literal "cloud" let two warm Lambda containers mint
// timestamps with the same (wallTime, counter, nodeId), violating ordering.
// AWS_LAMBDA_LOG_STREAM_NAME is set per execution-environment instance and
// stable across invocations within that env. Outside Lambda (local tests),
// fall back to a process-lifetime UUID so test runs still produce a stable
// id. The `cloud-` prefix lets makeCloudClock filter the records-table for
// any cloud replica's max stamp, regardless of which instance wrote it.
const CLOUD_NODE_ID = `cloud-${process.env.AWS_LAMBDA_LOG_STREAM_NAME ?? randomUUID()}`;

/**
 * How long a warm Lambda reuses the deployment's settings before reading the
 * parameter again. A change made in admin-web reaches every stamp within this
 * window, and a busy library costs one SSM read a minute rather than one per
 * request.
 */
const DEPLOYMENT_SETTINGS_TTL_MS = 60_000;

let deploymentSettingsRead: { value: Promise<unknown>; at: number } | null = null;

/**
 * The deployment's settings document from SSM, or null when none is set.
 *
 * The parameter lives under `/<prefix>/platform/`, which this Lambda's role
 * reads and only Manager writes. A failed read is not cached, so the next
 * caller tries again.
 */
function readDeploymentSettingsParameter(): Promise<unknown> {
  const now = Date.now();
  if (deploymentSettingsRead && now - deploymentSettingsRead.at < DEPLOYMENT_SETTINGS_TTL_MS) {
    return deploymentSettingsRead.value;
  }
  const stackPrefix = process.env.STACK_PREFIX;
  const value = (async () => {
    if (!stackPrefix) throw new Error("STACK_PREFIX env var is required");
    try {
      const result = await getSsmClient().send(
        new GetParameterCommand({ Name: `/${stackPrefix}/platform/deployment-settings` }),
      );
      const raw = result.Parameter?.Value;
      return raw ? (JSON.parse(raw) as unknown) : null;
    } catch (err) {
      if (err instanceof ParameterNotFound) return null;
      throw err;
    }
  })();
  deploymentSettingsRead = { value, at: now };
  value.catch(() => {
    if (deploymentSettingsRead?.value === value) deploymentSettingsRead = null;
  });
  return value;
}

/** Test seam: forget the cached parameter. */
export function _resetDeploymentSettingsCache(): void {
  deploymentSettingsRead = null;
}

/**
 * The deployment's settings as this warm Lambda last read them. The cloud
 * always knows the value: the parameter's document, or the defaults.
 */
const cloudLibrarySettings = createLibrarySettings({
  read: readDeploymentSettingsParameter,
  cloudConfigured: () => false,
});

/**
 * The container's one clock, built on first use and reused for its lifetime.
 *
 * **One instance per node id, and the memo is what makes that true.** An HLC's
 * guarantee — that one author's timestamps are a total order with no duplicates
 * — holds only while a single instance issues them, and `CLOUD_NODE_ID` is
 * stable for the life of an execution environment. Building a clock per request
 * meant every invocation in a warm container minted stamps under that one
 * identity from a fresh instance, which is two clocks under one author however
 * many milliseconds apart they run.
 *
 * The DB seed does not rescue that, because it reads `common_data.records` alone. A
 * request that writes only labels (`common_data.record_labels`) or only app-syncable
 * rows advances no record, so the next request seeds from a timestamp older
 * than what its predecessor already emitted and can re-mint a value already on
 * a row. A duplicated timestamp is the one thing a coverage watermark cannot
 * represent: it names an HLC, so the second row carrying it is unreachable.
 *
 * Seeding once per container is therefore both cheaper and stronger — after the
 * seed the instance maintains monotonicity itself, across every table, with no
 * dependence on which tables the seed query happens to cover.
 *
 * The promise is memoized rather than the resolved clock so that concurrent
 * callers share one instance. Lambda serves one invocation per environment at a
 * time, so this is belt-and-braces, but "two clocks because two callers raced
 * the memo" is precisely the bug being removed and should not be reachable by
 * construction. A failed seed is not cached — the next request retries rather
 * than inheriting a rejected promise forever.
 */
let cloudClockPromise: Promise<HLCClock> | null = null;

/**
 * The clock of each set of shared entries and of each group, one per container
 * as well. It is not the container's clock, which follows the rows that every
 * user's computers send, and which one computer with a wrong clock could push
 * ahead for everybody. The seed is the marks of the set or group alone. The
 * clocks share a node ID and never stamp rows of one owner.
 */
const setClocks = new Map<string, Promise<HLCClock>>();

function makeSetClock(
  client: DatabaseClient,
  { appId, libraryId }: { readonly appId: string; readonly libraryId: string },
): Promise<HLCClock> {
  const key = `${appId} ${libraryId}`;
  const known = setClocks.get(key);
  if (known) return known;
  const marks = [cloudAppTable(appId, NODE_WATERMARKS_TABLE)];
  const seeded = seedCloudClock(client, libraryId, marks).catch((err: unknown) => {
    setClocks.delete(key);
    throw err;
  });
  setClocks.set(key, seeded);
  return seeded;
}

function makeCloudClock(client: DatabaseClient, libraryId: LibraryId): Promise<HLCClock> {
  if (!cloudClockPromise) {
    const marks = [RECORD_WATERMARKS_TABLE, LABEL_WATERMARKS_TABLE];
    cloudClockPromise = seedCloudClock(client, libraryId, marks).catch((err: unknown) => {
      cloudClockPromise = null;
      throw err;
    });
  }
  return cloudClockPromise;
}

// Seed the cloud HLC clock from the highest cloud-stamped timestamp visible
// to the app role of the request that builds it. Serialized HLCs sort lexically
// because the wall-time and counter components are zero-padded hex (see
// serializeHLC). A user with no cloud-stamped row returns ZERO state; the wall
// clock will dominate going forward.
//
// The stamps come from the node watermarks of records and labels
// (storage-aurora-dsql's `node-watermarks.ts`), not from the rows: each entry
// is the highest stamp its author ever landed for one type, so the highest
// cloud-authored entry is the highest cloud stamp the tables ever held, and the
// read touches one row per type and author rather than every row the user has.
// An entry never decreases, so a stamp a later write superseded still counts,
// which only moves the seed up.
//
// The seed runs once per container, not once per request — see the note on
// makeCloudClock for why one instance per node id is the property that matters.
// That narrows what the seed is responsible for. It corrects a cold start whose
// wall clock sits behind stamps already on rows; after it, the single instance
// keeps its own output monotonic across every table without consulting the
// database again.
//
// What remains fragile is which rows that one seed can see. It reads what the
// assumed app role can SELECT: every per-app role reads both tables, but app
// tables stay out of the seed, so an underestimate is possible when the
// highest cloud stamp is on an app's own row. It is bounded: an underestimate
// only bites when the container's wall clock is *also* behind the existing
// stamps, because Date.now() otherwise dominates immediately. Widening the
// seed to every app table would not remove that bound, which is why it is not
// worth the extra queries.
//
// The seed reads the first caller's user's records only, the same bound again:
// the clock is one per container, and every user's rows are stamped by it.
async function seedCloudClock(
  client: DatabaseClient,
  libraryId: string,
  watermarkTables: readonly string[],
): Promise<HLCClock> {
  let highest: string | undefined;
  for (const table of watermarkTables) {
    const seedQuery = ownerScopedCompiler(libraryId)
      .selectFrom(table)
      .select("updated_at")
      .where("node_id", "like", "cloud-%")
      .orderBy("updated_at", "desc")
      .limit(1)
      .compile();
    const result = await client.query(seedQuery.sql, [...seedQuery.parameters]);
    const at = result.rows[0]?.["updated_at"];
    if (typeof at === "string" && (highest === undefined || at > highest)) highest = at;
  }
  let initialState: { wallTime: number; counter: number } | undefined;
  if (highest !== undefined) {
    const parsed = deserializeHLC(highest);
    initialState = { wallTime: parsed.wallTime, counter: parsed.counter };
  }
  return createHLCClock({
    nodeId: CLOUD_NODE_ID,
    wallClockFunction: Date.now,
    ...(initialState ? { initialState } : {}),
  });
}

// ---------------------------------------------------------------------------
// Path parsing
// ---------------------------------------------------------------------------

// Mirrors CLOUD_APP_ID_RE in packages/admin-installer/src/iam.ts. Kept in sync
// by hand because the cloud handler lives in a separately-deployed artifact
// and cannot import from the installer package at runtime.
// The reserved app id of the Starkeep Drive (User-Data-Owner) channel — the
// single channel that carries all common records. Mirrors
// USER_DATA_OWNER_APP_ID in packages/admin-installer/src/iam.ts; kept in sync by
// hand because this handler is a separately-deployed artifact.
const DRIVE_APP_ID = "starkeep-drive";

/**
 * Common-data keys this warm Lambda has seen in S3. Positive only: a key once
 * present stays present, since common-data keys are content-addressed.
 */
const presentKeyCache = createPresentKeyCache();

// The session tag naming the user a per-app session acts for. Mirror of
// SESSION_USER_TAG in packages/admin-installer/src/iam.ts, which the trust and
// broker policies restrict the broker to; kept in sync by hand because this
// handler is a separately-deployed artifact.
const SESSION_USER_TAG = "starkeep:userId";

/**
 * The request's cookies as one header. HTTP API payload v2 moves them out of
 * `headers` into a `cookies` array, so both places are read.
 */
function signInCookieHeader(event: APIGatewayEvent): string | undefined {
  if (event.cookies && event.cookies.length > 0) return event.cookies.join("; ");
  const headers = event.headers ?? {};
  return headers["cookie"] ?? headers["Cookie"];
}

export function parseAppPath(rawPath: string): { appId: string; subPath: string } | null {
  const match = rawPath.match(/^\/apps\/([a-z0-9][a-z0-9._-]*)(\/.*)?$/);
  if (!match) return null;
  return { appId: match[1]!, subPath: match[2] ?? "/" };
}

/**
 * What a request reaches files as: the app of its channel, the library that the
 * admission opened, and whether the request may reach common data. Every key a
 * request builds or names carries the library's segment.
 */
export interface BrokerSubject {
  readonly appId: string;
  readonly libraryId: LibraryId;
  readonly commonData: boolean;
  /**
   * Through a view of another person's library, a request reads common data
   * alone. A request of a set reaches no file.
   */
  readonly reaches: (OwnScope | ViewScope)["reaches"];
}

/** Why a request may not use a file key, as the answer of the request. */
interface KeyRefusal {
  readonly ok: false;
  readonly status: number;
  readonly message: string;
  readonly code?: string;
}

// Authorize an object-storage key against the caller's grants. Keys live in
// two namespaces (see packages/protocol-primitives/src/storage/object-keys.ts):
//   common-data/<userId>/<category>/<shard>/<hash>
//                                    — gated by per-category read/write grants
//   apps/<appId>/<userId>/syncable/<...>
//                                    — owned by the named app; only that app
//                                       may touch it via its own files routes
// In both, the user segment must be the caller's own: no grant reaches
// another user's objects.
//
// This is also where a file route learns that a request asks for common data,
// because only the key says so. A subject without common data is refused here,
// whatever the grants say.
export function parseObjectKey(
  subject: BrokerSubject,
  decodedKey: string,
  grants: AccessGrants,
  mode: "read" | "write",
): { ok: true } | KeyRefusal {
  // Reject path traversal outright in EITHER namespace. Signed URLs (S3 or
  // CloudFront) are fetched by clients/edges that normalize ".." path segments,
  // so a key like common-data/image/../audio/<hash> could resolve to a DIFFERENT
  // category's bytes than the one authorized here. Legit content-addressed and
  // app-syncable keys never contain "..". This is load-bearing, because the
  // common-data read path has no per-app IAM ceiling behind CloudFront signing.
  if (decodedKey.split("/").includes("..")) {
    return { ok: false, status: 400, message: "Invalid key" };
  }
  if (
    subject.reaches !== "own" &&
    (mode !== "read" || !decodedKey.startsWith(COMMON_DATA_KEY_PREFIX))
  ) {
    return { ok: false, status: 403, message: "Forbidden (a view only reads common data)" };
  }
  if (decodedKey.startsWith(COMMON_DATA_KEY_PREFIX)) {
    if (subject.commonData !== true) {
      return { ok: false, status: 403, message: NO_COMMON_DATA_MESSAGE, code: NO_COMMON_DATA };
    }
    // Strict shape: common-data/<userId>/<category>/<shard>/<hash>, every segment
    // drawn from a safe alphabet (no dots, slashes, %-escapes, whitespace, or
    // control chars). The category is the derived category (see
    // object-keys.ts), so authorize at the category level. Anything that isn't
    // a clean content-addressed blob key is rejected before it can be signed.
    const m = decodedKey.match(
      /^common-data\/([A-Za-z0-9_-]+)\/([a-z0-9_-]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/,
    );
    if (!m) return { ok: false, status: 400, message: "Invalid common-data key" };
    if (m[1] !== subject.libraryId)
      return { ok: false, status: 403, message: "Forbidden (another user's key)" };
    const category = m[2]!;
    const allowed =
      mode === "read" ? canReadCategory(grants, category) : canWriteCategory(grants, category);
    if (!allowed) return { ok: false, status: 403, message: "Forbidden" };
    return { ok: true };
  }
  if (decodedKey.startsWith("apps/")) {
    const segments = decodedKey.split("/");
    if (
      segments.length < 5 ||
      !segments[1] ||
      !USER_SEGMENT_PATTERN.test(segments[2] ?? "") ||
      segments[3] !== "syncable" ||
      !segments[4]
    ) {
      return { ok: false, status: 400, message: "Invalid app-syncable key" };
    }
    if (segments[1] !== subject.appId) {
      return { ok: false, status: 403, message: "Forbidden (cross-app syncable key)" };
    }
    if (segments[2] !== subject.libraryId) {
      return { ok: false, status: 403, message: "Forbidden (another user's key)" };
    }
    return { ok: true };
  }
  return { ok: false, status: 400, message: "Unknown key namespace" };
}

// ---------------------------------------------------------------------------
// CloudFront signed URLs for common-data file bytes (Part B)
//
// Common-data blob reads are served through the platform CloudFront distribution's
// `common-data/*` behavior (signed requests, edge-cached) instead of S3 presigned
// GETs. The signing config — { keyPairId, domain, hosts, privateKey } — lives in one
// SSM SecureString (name in CLOUDFRONT_SIGNING_PARAM), read once per warm
// container. The private key never leaves this Lambda; app code cannot reach
// it (only the CDS role has app-creds SSM read).
// ---------------------------------------------------------------------------

interface CloudFrontSigningConfig {
  keyPairId: string;
  /** The canonical host: the custom domain when one is attached. */
  domain: string;
  /** Every host the distribution answers on, `domain` included. */
  hosts?: string[];
  privateKey: string;
}

/**
 * The browser-facing base a request arrived on: the viewer's host when it is
 * one of the deployment's own, and the canonical base otherwise.
 *
 * A deployment with a custom domain answers on two names, and a sign-in's
 * pending cookie is host-only, so a sign-in must return to the name it began
 * on. The header is trusted only as a choice among `hosts`: a forged value can
 * pick nothing but another of the deployment's own names. A request straight to
 * the gateway carries no header and gets the canonical base.
 */
export function viewerBaseUrl(
  headers: Record<string, string | undefined>,
  cfg: Pick<CloudFrontSigningConfig, "domain" | "hosts">,
): string {
  const host = headers[VIEWER_HOST_HEADER]?.toLowerCase();
  const hosts = cfg.hosts ?? [cfg.domain];
  return `https://${host && hosts.includes(host) ? host : cfg.domain}`;
}

/**
 * The app's own address a request arrived on, null on a main address, and
 * `"unknown"` when the edge marked an own address that the signing config's
 * domain does not explain, as before an update writes the custom domain.
 *
 * The edge sets the host-mode and viewer-host headers on every request it
 * forwards, so a browser cannot forge them. A direct caller of the gateway
 * can, so the headers count only beside CloudFront's origin secret: without
 * it, a request is on a main address, and a forged own address cannot draw a
 * sign-in handoff for an app the caller names.
 */
export function ownAddressOfRequest(
  headers: Record<string, string | undefined>,
  cfg: Pick<CloudFrontSigningConfig, "domain">,
): OwnAddress | null | "unknown" {
  if (!cameThroughCloudFront(headers)) return null;
  if (hostModeOf(headers[HOST_MODE_HEADER]) !== "own") return null;
  const host = headers[VIEWER_HOST_HEADER]?.toLowerCase() ?? "";
  const suffix = `.${cfg.domain.toLowerCase()}`;
  if (!host.endsWith(suffix)) return "unknown";
  const appId = host.slice(0, -suffix.length);
  // One DNS label, as the manifest requires of an app id.
  if (!/^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(appId)) return "unknown";
  return { appId, host };
}

let delegationKeyForTests: DelegationSigningKey | null = null;

/**
 * The delegation signing key, from the SecureString the installer writes.
 * Null when the deployment has none yet, which turns delegated access off.
 */
async function loadDelegationSigningKey(): Promise<DelegationSigningKey | null> {
  if (delegationKeyForTests) return delegationKeyForTests;
  const name = process.env.DELEGATION_SIGNING_PARAM;
  if (!name) return null;
  try {
    return await storedSecrets.read(name, (raw) => {
      const { privateKeyPem } = JSON.parse(raw ?? "{}") as { privateKeyPem?: unknown };
      return typeof privateKeyPem === "string" ? delegationSigningKeyFromPem(privateKeyPem) : null;
    });
  } catch (err) {
    if (err instanceof ParameterNotFound) return null;
    throw err;
  }
}

/** Test seam. */
export function __setDelegationSigningKeyForTests(key: DelegationSigningKey | null): void {
  delegationKeyForTests = key;
  delegationRowCache.clear();
  jobRowCache.clear();
}

/**
 * Delegation rows by id, for up to a minute. A revoke on this container
 * drops its entry at once; another container notices within the minute.
 */
const DELEGATION_ROW_TTL_MS = 60_000;
const delegationRowCache = new Map<string, { row: DelegationRow | null; until: number }>();
/** Job enrollments by id, for up to a minute, as delegations are. */
const jobRowCache = new Map<string, { row: JobRow | null; until: number }>();

/**
 * A database client as Starkeep Drive with no user tag: the platform's
 * standing identity, for tables outside the user cut (public shares,
 * delegations, the app registry). Closed with the request.
 */
async function platformClient(
  accountId: string,
  toClose: Array<() => Promise<void>>,
): Promise<DatabaseClient> {
  const creds = await getAppCreds(DRIVE_APP_ID, accountId, null);
  const conn = makeConnection(DRIVE_APP_ID, creds);
  const client = await conn.clientFactory.createClient({
    hostname: conn.auroraEndpoint,
    region: conn.region,
  });
  toClose.push(() => client.end());
  return client;
}

/** Postgres's code for a text that its encoding cannot hold. */
const INVALID_TEXT = "22021";

/** The event of a request that asks for what `plain` names, and for nothing of its own. */
function withPlainRequest(event: APIGatewayEvent, plain: PlainRequest): APIGatewayEvent {
  return {
    ...event,
    queryStringParameters: { ...plain.query },
    body: plain.body,
    isBase64Encoded: false,
  };
}

/** The decision about a request (`request-scope.ts`), on a connection of the platform. */
function deciderFor(accountId: string, toClose: Array<() => Promise<void>>): Decider {
  return {
    decide: (caller, options) =>
      askAsPlatform(accountId, toClose, (openClient) => decide(caller, openClient, options)),
    admit: (caller, options) =>
      askAsPlatform(accountId, toClose, (openClient) => admit(caller, openClient, options)),
  };
}

/** Run a check of an account's apps with at most one platform client, opened when it needs one. */
async function askAsPlatform<T>(
  accountId: string,
  toClose: Array<() => Promise<void>>,
  ask: (openClient: OpenPlatformClient) => Promise<T>,
): Promise<T> {
  const opened: Array<() => Promise<void>> = [];
  let client: Promise<DatabaseClient> | null = null;
  try {
    return await ask(() => (client ??= platformClient(accountId, opened)));
  } finally {
    toClose.push(...opened);
    if (opened.length === 0) closeWhenOpen(client);
  }
}

/**
 * Close a client that is still connecting once its caller stopped waiting. The
 * request's own closing would wait for the connection that the caller gave up.
 */
function closeWhenOpen(client: Promise<DatabaseClient> | null): void {
  client?.then((late) => late.end()).catch(() => {});
}

// ---------------------------------------------------------------------------
// Scheduled jobs: what the dispatcher needs from the data server
// ---------------------------------------------------------------------------

let lambdaClientSingleton: LambdaClient | null = null;

/**
 * One Lambda client for every invoke on this container. A run may last its
 * handler's full timeout, so each invoke sets its own request timeout past it.
 */
function getLambdaClient(): LambdaClient {
  lambdaClientSingleton ??= new LambdaClient({
    region: process.env.AWS_REGION ?? "us-east-1",
    // A throttle is recorded as "deferred" and retried on the next tick, so
    // the SDK must not spend the run's time retrying it.
    maxAttempts: 1,
  });
  return lambdaClientSingleton;
}

/** Test seam. */
export function __setLambdaClientForTests(client: LambdaClient | null): void {
  lambdaClientSingleton = client;
}

/** Invoke a function synchronously and read its answer as a job run's outcome. */
async function invokeForJob(
  functionName: string,
  event: unknown,
  timeoutMs: number,
): Promise<InvokeResult> {
  try {
    const result = await getLambdaClient().send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: "RequestResponse",
        Payload: Buffer.from(JSON.stringify(event)),
      }),
      { requestTimeout: timeoutMs },
    );
    const text = result.Payload ? Buffer.from(result.Payload).toString("utf8") : "";
    if (result.FunctionError) {
      let message = result.FunctionError;
      try {
        const parsed = JSON.parse(text) as { errorMessage?: unknown };
        if (typeof parsed.errorMessage === "string") message = parsed.errorMessage;
      } catch {
        // Keep the error kind alone.
      }
      return { kind: "function-error", message };
    }
    const answer = JSON.parse(text || "null") as { statusCode?: unknown; body?: unknown } | null;
    if (!answer || typeof answer.statusCode !== "number") {
      return { kind: "function-error", message: "the function returned no HTTP response" };
    }
    return {
      kind: "answered",
      statusCode: answer.statusCode,
      body: typeof answer.body === "string" ? answer.body : "",
    };
  } catch (err) {
    if (err instanceof TooManyRequestsException) return { kind: "throttled" };
    return { kind: "invoke-error", message: (err as Error)?.message ?? String(err) };
  }
}

/**
 * The dispatcher's dependencies on this container, for one event. The
 * platform database client closes through `toClose`.
 */
export function dispatcherDeps(
  context: LambdaContext,
  toClose: Array<() => Promise<void>>,
): DispatcherDeps {
  const accountId = getAccountId(context.invokedFunctionArn);
  return {
    platformState: () => platformStateFor(accountId),
    db: () => platformClient(accountId, toClose),
    signingKey: loadDelegationSigningKey,
    async checkUser(enrollmentId, userId, refreshToken) {
      const pool = connectorsPoolConfig();
      const cognitoDomain = process.env.STARKEEP_COGNITO_DOMAIN;
      if (!pool || !cognitoDomain) return { ok: false, reason: "unavailable" };
      return await checkDelegationUser(enrollmentId, userId, refreshToken, {
        pool,
        cognitoDomain,
      });
    },
    invoke: invokeForJob,
    stackPrefix: process.env.STACK_PREFIX ?? "starkeep",
    publicHost: async () => (await loadCloudFrontSigningConfig()).domain,
  };
}

/**
 * Hand a claimed manual run to the dispatcher and return at once. The
 * dispatcher function's own invoke config sets no retries.
 */
async function startManualRun(event: ManualRunEvent): Promise<void> {
  const functionName = process.env.STARKEEP_DISPATCHER_FUNCTION;
  if (!functionName) throw new Error("STARKEEP_DISPATCHER_FUNCTION env var is required");
  await getLambdaClient().send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "Event",
      Payload: Buffer.from(JSON.stringify(event)),
    }),
  );
}

const liveConnectAddress = () =>
  readConnectAddress(getSsmClient(), process.env.CONNECT_ADDRESS_PARAM);

/** The live `auth.<domain>`, or null while sign-ins open AWS's address. */
function signInHost(): Promise<string | null> {
  return readSignInHost(getSsmClient(), process.env.SIGN_IN_ADDRESS_PARAM);
}

/** The sign-in page for a consent page on `host`, on a cloud with its own domain. */
async function signInPageFor(
  host: string,
  awsHost: string | undefined,
): Promise<ConnectDeps["signInPage"]> {
  if (!awsHost || !process.env.SIGN_IN_ADDRESS_PARAM) return undefined;
  const [live, publicHost] = await Promise.all([
    signInHost(),
    loadCloudFrontSigningConfig().then(
      (cfg) => cfg.domain,
      () => null,
    ),
  ]);
  return { host: live ?? awsHost, hosts: signInHosts({ awsHost, live, host, publicHost }) };
}

async function loadCloudFrontSigningConfig(): Promise<CloudFrontSigningConfig> {
  const name = process.env.CLOUDFRONT_SIGNING_PARAM;
  if (!name) throw new Error("CLOUDFRONT_SIGNING_PARAM env var is required");
  return await storedSecrets.read(name, (raw) => {
    if (!raw) throw new Error("CloudFront signing parameter is empty");
    const parsed = JSON.parse(raw) as Partial<CloudFrontSigningConfig>;
    if (!parsed.keyPairId || !parsed.domain || !parsed.privateKey) {
      throw new Error("CloudFront signing parameter is malformed");
    }
    return parsed as CloudFrontSigningConfig;
  });
}

/**
 * The cloud's main address: the custom domain once the cloud answers there,
 * and the cloudfront.net address otherwise. No header of a request takes part,
 * so a caller cannot choose the address.
 */
async function mainBaseUrl(): Promise<string> {
  return `https://${(await loadCloudFrontSigningConfig()).domain}`;
}

/**
 * The main address as a field of an answer that carries public links, for the
 * app to build each link from. The field is missing while the address cannot
 * be read, because the answer matters more than the name in the link.
 */
async function mainBaseUrlField(): Promise<{ mainBaseUrl?: string }> {
  try {
    return { mainBaseUrl: await mainBaseUrl() };
  } catch (err) {
    // The name alone: a parse error's message quotes the config, which holds the signing key.
    const reason = err instanceof Error ? err.name : "unknown";
    console.warn(`Answering public links without the cloud's main address: ${reason}`);
    return {};
  }
}

/**
 * The single pre-sign revalidation chokepoint for common-data file CloudFront URLs.
 *
 * Every common-data file-url route mints its URL through here; no route may reach
 * the CloudFront signer around it. No per-app IAM ceiling limits a common-data
 * read through CloudFront (see docs/data-roles-and-permissions.md), so this
 * in-process re-check is the last per-request line of defense: it re-parses
 * the key against the caller's grants, REQUIRES the `common-data/` namespace (the
 * distribution never serves apps/* or any other prefix), and re-asserts the
 * key's category against the caller's granted categories. Adversarial key
 * handling (traversal, foreign categories, encoding tricks) is the whole point,
 * so it is covered by dedicated tests.
 */
export async function signCommonDataCloudFrontUrl(
  subject: BrokerSubject,
  key: string,
  grants: AccessGrants,
  expiresInSec: number,
): Promise<{ ok: true; url: string } | KeyRefusal> {
  // (1) Re-validate the key against the caller's grants (namespace, segment
  // shape, the caller's own user segment, and — for common-data/ — the category
  // read grant).
  const check = parseObjectKey(subject, key, grants, "read");
  if (!check.ok) return check;
  // (2) Namespace requirement: CloudFront only ever signs common-data/* bytes. Any
  // other namespace (apps/*, unknown) is rejected even though parseObjectKey
  // may have allowed it for an app's own syncable files — those never go
  // through CloudFront.
  if (!key.startsWith(COMMON_DATA_KEY_PREFIX)) {
    return { ok: false, status: 400, message: "CloudFront signing is only for common-data keys" };
  }
  // (3) Redundant user and category re-checks. parseObjectKey already did
  // both for the common-data/ branch, but this is the load-bearing defense line, so
  // assert them explicitly here rather than trusting the call above.
  if (userIdFromObjectKey(key) !== subject.libraryId) {
    return { ok: false, status: 403, message: "Forbidden (another user's key)" };
  }
  const category = categoryFromCommonDataObjectKey(key);
  if (!category || !canReadCategory(grants, category)) {
    return { ok: false, status: 403, message: "Forbidden" };
  }
  return signCommonDataKeyUrl(key, linkLifetime(subject, expiresInSec));
}

/**
 * How long a link to a file lives. Anybody who holds the link opens the file, so
 * a link of a view ends sooner: it can outlive the view by this time.
 */
function linkLifetime({ reaches }: Pick<BrokerSubject, "reaches">, asked: number): number {
  return reaches === "own" || asked <= VIEW_FILE_URL_SECONDS ? asked : VIEW_FILE_URL_SECONDS;
}

/**
 * Signs the shard-less URL of a key every caller above has already approved.
 * The URL leaves out the key's two-character shard, and the `common-data-file-path`
 * CloudFront Function puts it back before the request reaches S3 (STA-118:
 * ad blockers block a `/ad/` segment). CloudFront checks the signature against
 * the URL the viewer sends, so the signature covers exactly this path, and
 * this path names exactly this key.
 *
 * A key that is not content-addressed has no shard-less URL and is refused
 * before the signing config is read. The path holds only URL-safe characters
 * (the user segment pattern, a category id, a hex hash, slashes), so it goes
 * into the URL as it is.
 */
async function signCommonDataKeyUrl(
  key: string,
  expiresInSec: number,
  response?: PublicFileResponse,
): Promise<{ ok: true; url: string } | { ok: false; status: number; message: string }> {
  const path = shardlessUrlPathFromDataRecordObjectKey(key);
  if (path === null) {
    return { ok: false, status: 400, message: "Not a content-addressed common-data key" };
  }
  const cfg = await loadCloudFrontSigningConfig();
  const url = getCloudFrontSignedUrl({
    url: `https://${cfg.domain}/${path}${responseQuery(response)}`,
    keyPairId: cfg.keyPairId,
    privateKey: cfg.privateKey,
    dateLessThan: new Date(Date.now() + Math.max(1, expiresInSec) * 1000).toISOString(),
  });
  return { ok: true, url };
}

/**
 * The public-share counterpart of {@link signCommonDataCloudFrontUrl}: signs a
 * display child for an anonymous visitor of a public share.
 *
 * There is no caller to check grants against, so the check is the page's own
 * {@link PublicDisplaySet}: the key must sit under the share owner's
 * `common-data/<ownerId>/` prefix, must be a display child the fixed query
 * returned, and must not be a member's own key. Nothing here reads a key from
 * the request; every key arrives from the query's results. The direct link
 * passes `response` to pin how the browser treats the stand-in it opens.
 */
export async function signPublicShareCloudFrontUrl(
  display: PublicDisplaySet,
  key: string,
  expiresInSec: number,
  response?: PublicFileResponse,
): Promise<{ ok: true; url: string } | { ok: false; status: number; message: string }> {
  const check = display.check(key);
  if (!check.ok) return check;
  // The same redundant re-checks the common-data signer makes, so neither signer
  // trusts the other's parse.
  if (!key.startsWith(COMMON_DATA_KEY_PREFIX) || userIdFromObjectKey(key) !== display.ownerUserId) {
    return { ok: false, status: 403, message: "Forbidden (another user's key)" };
  }
  return signCommonDataKeyUrl(key, expiresInSec, response);
}

/**
 * The query that pins a direct link's response: `response-content-type` and
 * `response-content-disposition`, or nothing. The files behavior forwards
 * these two parameters to S3, which honours them because CloudFront signs its
 * origin request. The URL's signature covers the query, so a visitor cannot
 * change either one.
 */
function responseQuery(response: PublicFileResponse | undefined): string {
  if (!response) return "";
  const query = new URLSearchParams({
    "response-content-type": response.contentType,
    "response-content-disposition": response.disposition,
  });
  return `?${query.toString()}`;
}

/**
 * The counterpart of {@link signPublicShareCloudFrontUrl} for originals: signs
 * the one original a {@link PublicFileGrant} admits, with the response that
 * {@link publicFileResponse} chose.
 */
export async function signPublicFileCloudFrontUrl(
  grant: PublicFileGrant,
  key: string,
  expiresInSec: number,
  response: PublicFileResponse,
): Promise<{ ok: true; url: string } | { ok: false; status: number; message: string }> {
  const check = grant.check(key);
  if (!check.ok) return check;
  if (!key.startsWith(COMMON_DATA_KEY_PREFIX) || userIdFromObjectKey(key) !== grant.ownerUserId) {
    return { ok: false, status: 403, message: "Forbidden (another user's key)" };
  }
  return signCommonDataKeyUrl(key, expiresInSec, response);
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

// `metadata` is only included when the caller opted into enrichment
// (?include=metadata). `undefined` omits the field entirely; `null` means
// "enrichment requested, but this record has no metadata row" (or its bytes
// were ingested by a path that doesn't extract metadata — e.g. the LDS folder
// watcher — so it may be backfilled later).
function recordToResponse(
  record: DataRecord,
  metadata?: MetadataRow | null,
  labels?: RecordLabel[],
  availability?: RecordAvailability,
  variantCandidates?: SignedCandidate[],
  standIns?: WireStandInSummary,
) {
  return {
    id: record.id,
    type: record.type,
    category: typeCategory(record.type),
    created_at: new Date(record.createdAt.wallTime).toISOString(),
    updated_at: new Date(record.updatedAt.wallTime).toISOString(),
    version: record.version,
    mime_type: record.mimeType,
    size_bytes: record.sizeBytes,
    content_hash: record.contentHash,
    object_storage_key: record.objectStorageKey,
    original_filename: record.originalFilename,
    original_created_at: record.originalCreatedAt,
    original_updated_at: record.originalUpdatedAt,
    origin_app_id: record.originAppId,
    parent_id: record.parentId,
    stand_in_role: record.standInRole,
    fidelity: record.fidelity,
    canonical_threshold: record.canonicalThreshold,
    self_canonical: record.selfCanonical,
    // The original's sizes and where each sits. Present on every original in
    // a stand-in category, because the listing collapses stand-ins into
    // their original and this is the only place a reader learns what exists.
    ...(standIns !== undefined ? { stand_ins: standIns } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    // `[]` rather than null when a record has none: absence of labels is an
    // empty set, not an unknown — the opposite of the metadata case above,
    // where a missing row means "not extracted yet".
    ...(labels !== undefined
      ? {
          labels: labels.map((l) => ({
            app_id: l.appId,
            key: l.key,
            value: l.value,
            // Wire/UI rendering only — storage has no such string.
            label: `${l.appId}/${l.key}`,
          })),
        }
      : {}),
    // Whether *this node* can serve the bytes right now. Always present, so a
    // client never has to discover unreadability by trying and failing —
    // which is what makes archiving safe by construction rather than by every
    // call site remembering not to touch an original.
    ...(availability !== undefined ? { availability } : {}),
    // Every derived child the record carries under the asked-for label,
    // ascending by long edge.
    ...(variantCandidates !== undefined
      ? {
          variant_candidates: variantCandidates.map((v) => ({
            id: v.id,
            type: v.type,
            label_value: v.labelValue,
            object_storage_key: v.objectStorageKey,
            width: v.width,
            height: v.height,
            long_edge: v.longEdge,
            available_here: false,
            ...(v.url ? { url: v.url } : {}),
            ...(v.awaitingUpload ? { awaiting_upload: true } : {}),
            ...(v.url
              ? {
                  url_lifetime: {
                    kind: "expires" as const,
                    expires_at: new Date(Date.now() + v.urlSeconds * 1000).toISOString(),
                  },
                }
              : {}),
          })),
        }
      : {}),
  };
}

/**
 * Batch-load labels for a page of records — one primary-key-prefix seek with
 * an IN-list, the same shape `loadMetadataForPage` uses.
 *
 * Unlike metadata, this does **not** filter by the caller's grants per label.
 * Any app that can read the record's type sees every app's labels on it; the
 * records reaching this function have already passed that gate. Hiding who
 * asserted what would defeat the point of attributed assertions.
 */
async function loadLabelsForPage(
  db: { getLabelsByRecordIds: (ids: StarkeepId[]) => Promise<Map<StarkeepId, RecordLabel[]>> },
  records: DataRecord[],
  labelApps?: string,
): Promise<Map<StarkeepId, RecordLabel[]>> {
  if (records.length === 0) return new Map();
  const wanted = labelApps
    ? new Set(
        labelApps
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;
  const byId = await db.getLabelsByRecordIds(records.map((r) => r.id));
  if (!wanted) return byId;
  const filtered = new Map<StarkeepId, RecordLabel[]>();
  for (const [id, labels] of byId) {
    filtered.set(
      id,
      labels.filter((l) => wanted.has(l.appId)),
    );
  }
  return filtered;
}

/** Why a stand-in takes no metadata row. Both metadata doors answer with it. */
const STAND_IN_METADATA_REFUSAL =
  "a stand-in carries no per-category metadata: its fidelity is its size, and the original's row describes the item, so metadata queries show one row per original";

/**
 * How long a thawed copy stays readable before lapsing back.
 *
 * A week, so a print session or an export does not re-thaw the same object
 * repeatedly — the retrieval charge is per restore, and the second one buys
 * nothing the first did not.
 */
const RESTORED_COPY_RETENTION_DAYS = 7;

/**
 * Per-app restore budget, enforced before anything is issued.
 *
 * Restore is the one endpoint here where a loop costs real money rather than
 * CPU — and the app most likely to loop is one retrying against a failure it
 * does not understand. Both a count and a byte volume are capped, because
 * either alone is trivially evaded: a thousand small objects and one enormous
 * one are different shapes of the same mistake.
 *
 * Counted over live `restoring` rows rather than a separate ledger, so a
 * restart cannot forget what is already in flight and the window closes on its
 * own as restores complete. The trade-off, accepted: an app that restores
 * steadily and lets each complete is never throttled, which is the intended
 * behaviour — the limit is on *concurrent* commitment, not on lifetime use.
 */
const RESTORE_MAX_CONCURRENT_OBJECTS = 100;
const RESTORE_MAX_CONCURRENT_BYTES = 50 * 1024 ** 3;

async function checkRestoreRateLimit(
  db: DatabaseAdapter,
  appId: string,
  incomingBytes: number,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const inFlight = await db.countRestoringObjects();
  if (inFlight.objectCount + 1 > RESTORE_MAX_CONCURRENT_OBJECTS) {
    return {
      ok: false,
      message:
        `Too many restores already in flight (${inFlight.objectCount}). ` +
        `Wait for some to complete before requesting more.`,
    };
  }
  if (inFlight.bytes + incomingBytes > RESTORE_MAX_CONCURRENT_BYTES) {
    return {
      ok: false,
      message:
        `Restore volume already in flight (${inFlight.bytes} bytes) would be exceeded ` +
        `by this request. Wait for some to complete before requesting more.`,
    };
  }
  void appId;
  return { ok: true };
}

/**
 * The availability of a page of records, as this node sees it.
 *
 * One batched read rather than a HeadObject per record: that would be
 * O(library) on every grid scroll, which is why availability is a maintained
 * fact rather than a computed one. Keys with no stored row take the default.
 *
 * With `presence`, a common-data key with no stored row is also checked against
 * Drive's bytes watermark, and one the cloud does not hold yet reads as
 * `awaiting-upload`. A key the check could not answer for reads as `instant`
 * with `unchecked`. Only the lazy reads pass it; see `byte-presence.ts`.
 */
async function loadAvailabilityForPage(
  db: DatabaseAdapter,
  records: DataRecord[],
  presence?: BytePresence,
): Promise<Map<string, RecordAvailability>> {
  const out = new Map<string, RecordAvailability>();
  if (records.length === 0) return out;
  const keys = [...new Set(records.map((r) => r.objectStorageKey).filter(Boolean))];
  const stored = await db.getAvailability(keys);
  const answer = await presence?.check(
    records
      .filter(
        (r) =>
          r.objectStorageKey?.startsWith(COMMON_DATA_KEY_PREFIX) && !stored.has(r.objectStorageKey),
      )
      .map((r) => ({ key: r.objectStorageKey, updatedAt: r.updatedAt })),
  );
  for (const record of records) {
    out.set(
      record.id,
      answer?.missing.has(record.objectStorageKey)
        ? AWAITING_UPLOAD
        : answer?.unchecked.has(record.objectStorageKey)
          ? UNCHECKED
          : toRecordAvailability(stored.get(record.objectStorageKey)),
    );
  }
  return out;
}

const AWAITING_UPLOAD: RecordAvailability = { state: "awaiting-upload" };
const UNCHECKED: RecordAvailability = { state: "instant", unchecked: true };

/**
 * Map a stored row (or its absence) onto the API's availability union. Never
 * `awaiting-upload`: nothing stores that, and only a presence check yields it.
 */
function toRecordAvailability(
  row: StoredAvailability | undefined,
): Exclude<RecordAvailability, { state: "awaiting-upload" }> {
  if (!row) return { state: "instant" };
  switch (row.state) {
    case "archived":
      return {
        state: "archived",
        tier: row.tier ?? "DEEP_ARCHIVE",
        expectedLatencyHours: row.expectedLatencyHours ?? 12,
      };
    case "restoring":
      return {
        state: "restoring",
        readyAt: row.readyAtMs === null ? null : new Date(row.readyAtMs).toISOString(),
      };
    case "absent":
      return { state: "absent" };
    default:
      return { state: "instant" };
  }
}

/**
 * Refuse a read of bytes that are not readable right now.
 *
 * **Never restores implicitly.** A read that quietly triggered a twelve-hour
 * thaw would turn one careless call into a bill and a long wait, and the caller
 * would have no idea it had happened — which is exactly how a future slideshow
 * feature would thaw an entire archive. The 409 carries what a caller needs to
 * decide whether to ask for a thaw; asking is a separate, explicit act.
 */
function archivedReadRefusal(availability: RecordAvailability) {
  if (availability.state === "archived") {
    return {
      status: 409,
      body: {
        error: "ObjectArchived",
        availability,
        detail:
          `These bytes are in ${availability.tier} and cannot be read for about ` +
          `${availability.expectedLatencyHours}h. Request a thaw explicitly with ` +
          `POST /data/records/:id/thaw-archive; reads never trigger one.`,
      },
    };
  }
  if (availability.state === "restoring") {
    return {
      status: 409,
      body: {
        error: "ObjectRestoring",
        availability,
        detail: "A restore is already in flight for these bytes.",
      },
    };
  }
  if (availability.state === "absent") {
    return {
      status: 409,
      body: {
        error: "ObjectAbsent",
        availability,
        detail: "This node does not hold these bytes.",
      },
    };
  }
  if (availability.state === "awaiting-upload") {
    return {
      status: 409,
      body: {
        error: "AwaitingUpload",
        availability,
        detail: "The device that wrote these bytes has not uploaded them yet.",
      },
    };
  }
  return null;
}

/**
 * Attach a signed URL to each resolved variant.
 *
 * The URLs ride the record list rather than costing a round trip each, which is
 * the whole reason resolution lives on the list endpoint: a grid that had to
 * presign every tile separately would have given back the hop this design
 * exists to remove. Common-data bytes go through the CloudFront chokepoint, which
 * re-checks the grant — so a variant the caller may not read simply arrives
 * without a URL rather than being silently omitted, which would read as "this
 * record has no variant that size".
 */
/** A lowercase hex SHA-256, as record content hashes are written. */
function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/**
 * Re-decide archiving for the originals an event touched.
 *
 * The platform decides and performs archiving, so the tags are written as
 * Starkeep Drive — the standing identity for common-record custody, the same
 * one the availability handler writes as — rather than as whichever app's
 * request happened to complete a condition. A read-only app that asks for
 * `do-not-archive` must be able to take an original out of the archive path
 * without holding any power over the bytes itself.
 *
 * Never fails the request that triggered it: the write it follows has
 * committed, and every decision here is re-derived on the next event about the
 * same original. A failure is logged with the original's id.
 */
async function runArchiveTriggers(
  db: DatabaseAdapter,
  platformStorage: () => Promise<ObjectStorageAdapter>,
  triggers: readonly ArchiveTrigger[],
): Promise<void> {
  if (triggers.length === 0) return;
  try {
    triggers = await triggersThatCanAct(db, triggers);
  } catch (err) {
    // The decisions below are complete without this read, and only take longer.
    console.warn(`[archive] could not narrow the originals: ${(err as Error).message}`);
  }
  if (triggers.length === 0) return;
  let storage: ObjectStorageAdapter;
  try {
    storage = await platformStorage();
  } catch (err) {
    console.warn(
      `[archive] no platform storage for ${triggers.length} original(s): ${(err as Error).message}`,
    );
    return;
  }
  const isArchived = async (key: string): Promise<boolean> => {
    const row = (await db.getAvailability([key])).get(key);
    return row?.state === "archived" || row?.state === "restoring";
  };
  for (const trigger of triggers) {
    try {
      const evaluation = await evaluateArchiving(
        db,
        storage,
        trigger.originalId,
        cloudLibrarySettings.standards(),
      );
      const action = await applyArchiveEvaluation(storage, evaluation, {
        mayUntag: trigger.mayUntag,
        isArchived,
      });
      if (action !== "unchanged") console.log(`[archive] ${action} ${trigger.originalId}`);
    } catch (err) {
      console.warn(
        `[archive] could not re-decide ${trigger.originalId}: ${(err as Error).message}`,
      );
    }
  }
}

/**
 * Where a record's bytes sit, as the cloud answers for a size summary. Every
 * record the cloud holds is in the cloud; the cloud has no "here" apart from
 * that, and archived stand-ins do not exist — stand-ins never archive.
 */
async function cloudPlacementOf(): Promise<"cloud"> {
  return "cloud";
}

/**
 * The rendered size summaries of a page, with a signed URL on each entry when
 * the caller asked for `include=stand-in-urls`.
 *
 * Signed through `signCommonDataCloudFrontUrl` like every other common-data read, so
 * the pre-sign revalidation chokepoint sees each key against the caller's
 * grants.
 */
async function standInSummariesForPage(
  db: DatabaseAdapter,
  subject: BrokerSubject,
  grants: AccessGrants,
  records: readonly DataRecord[],
  withUrls: boolean,
  presence?: BytePresence,
): Promise<Map<StarkeepId, WireStandInSummary>> {
  // Every record a size can name passes through placement, the original
  // included, so this is where the versions the presence check needs are
  // collected.
  const sized: DataRecord[] = [];
  const summaries = await loadStandInSummariesForPage(
    db,
    records,
    cloudLibrarySettings.standards(),
    async (record) => {
      sized.push(record);
      return cloudPlacementOf();
    },
  );
  const urls = new Map<string, string>();
  if (withUrls) {
    const keys = new Set<string>();
    for (const summary of summaries.values()) {
      for (const size of summary.sizes) {
        if (size.recordId && size.objectStorageKey) keys.add(size.objectStorageKey);
      }
    }
    await Promise.all(
      [...keys].map(async (key) => {
        const signed = await signCommonDataCloudFrontUrl(
          subject,
          key,
          grants,
          VARIANT_URL_TTL_SECONDS,
        );
        if (signed.ok) urls.set(key, signed.url);
      }),
    );
  }
  // Checked only for keys that signed: a key the caller may not read gets no
  // URL either way, and is not "awaiting upload".
  const missing =
    withUrls && presence
      ? await presence.missing(
          sized
            .filter((r) => urls.has(r.objectStorageKey))
            .map((r) => ({ key: r.objectStorageKey, updatedAt: r.updatedAt })),
        )
      : new Set<string>();
  const out = new Map<StarkeepId, WireStandInSummary>();
  for (const [id, summary] of summaries) {
    out.set(
      id,
      await renderStandInSummary(
        summary,
        withUrls
          ? async (size) => {
              if (!size.objectStorageKey) return undefined;
              if (missing.has(size.objectStorageKey)) return { awaitingUpload: true };
              return urls.get(size.objectStorageKey);
            }
          : undefined,
      ),
    );
  }
  return out;
}

/** A derived child with its dimensions known, and a signed URL when one could be minted. */
interface SignedCandidate {
  readonly id: StarkeepId;
  readonly objectStorageKey: string;
  readonly type: string;
  readonly labelValue: string;
  readonly width: number;
  readonly height: number;
  readonly longEdge: number;
  readonly url?: string;
  /** How long {@link url} works. */
  readonly urlSeconds: number;
  /** Set instead of `url` when the cloud is owed the child's file and lacks it. */
  readonly awaitingUpload?: true;
}

/**
 * Sign every derived child of the page.
 *
 * The hop is in-region, and the signatures are microseconds. If the count ever
 * does matter, the fix needs no new design: return the candidates unsigned and
 * let the app server mint URLs for the one or two it chose, through the
 * existing batch endpoint.
 *
 * Candidates with no stored dimensions are dropped rather than sent with nulls.
 * They cannot be ordered, so there is nothing a caller could do with one.
 */
async function signCandidatesForPage(
  subject: BrokerSubject,
  grants: AccessGrants,
  byRecord: Map<StarkeepId, VariantCandidate[]>,
  presence?: BytePresence,
): Promise<Map<StarkeepId, SignedCandidate[]>> {
  const out = new Map<StarkeepId, SignedCandidate[]>();
  const urlByKey = new Map<string, string>();
  // Dropping a dimensionless candidate is indistinguishable, from the client's
  // side, from the record having no renditions at all — which is what sent
  // Photos into a derivation loop against a ladder that was already complete.
  // Counting the drops does not change the answer, but it makes the next
  // instance of this readable from CloudWatch rather than only from a
  // hand-written data-plane probe.
  let dropped = 0;
  for (const [recordId, candidates] of byRecord) {
    const signed: SignedCandidate[] = [];
    for (const candidate of candidates) {
      if (!candidate.width || !candidate.height) {
        dropped += 1;
        console.warn(
          `[variants] dropping candidate ${candidate.id} of record ${recordId}: no stored dimensions ` +
            `(type=${candidate.type} label=${candidate.labelValue}). ` +
            `The record will report ${candidates.length === 1 ? "no renditions at all" : "an incomplete ladder"}.`,
        );
        continue;
      }
      let url = urlByKey.get(candidate.objectStorageKey);
      if (url === undefined) {
        const result = await signCommonDataCloudFrontUrl(
          subject,
          candidate.objectStorageKey,
          grants,
          VARIANT_URL_TTL_SECONDS,
        );
        if (result.ok) {
          url = result.url;
          urlByKey.set(candidate.objectStorageKey, url);
        }
      }
      signed.push({
        id: candidate.id,
        objectStorageKey: candidate.objectStorageKey,
        type: candidate.type,
        labelValue: candidate.labelValue,
        width: candidate.width,
        height: candidate.height,
        longEdge: Math.max(candidate.width, candidate.height),
        urlSeconds: linkLifetime(subject, VARIANT_URL_TTL_SECONDS),
        ...(url === undefined ? {} : { url }),
      });
    }
    signed.sort((a, b) => a.longEdge - b.longEdge);
    out.set(recordId, signed);
  }
  if (presence) {
    const rows = [...byRecord.values()]
      .flat()
      .filter((c) => urlByKey.has(c.objectStorageKey))
      .map((c) => ({ key: c.objectStorageKey, updatedAt: c.updatedAt }));
    const missing = await presence.missing(rows);
    if (missing.size > 0) {
      for (const [recordId, signed] of out) {
        out.set(
          recordId,
          signed.map((c) => {
            if (!missing.has(c.objectStorageKey)) return c;
            const { url: _unloadable, ...rest } = c;
            return { ...rest, awaitingUpload: true as const };
          }),
        );
      }
    }
  }
  if (dropped > 0) {
    console.warn(
      `[variants] dropped ${dropped} dimensionless candidate(s) across ${byRecord.size} record(s)`,
    );
  }
  return out;
}

/**
 * How long an inline variant URL stays valid.
 *
 * Long, deliberately. Keys are content-addressed and the cache policy already
 * excludes the signature from the cache key, so a longer TTL costs nothing in
 * cache efficiency and saves a client re-listing records just to refresh links
 * while a user scrolls.
 */
const VARIANT_URL_TTL_SECONDS = FILE_URL_MAX_LIFETIME_SECONDS;

/**
 * Run one common-plane query and return its page.
 *
 * The plan — parse, then the caller's grant as a predicate — is built by
 * `common-data-plan.ts` in `@starkeep/common-data-api` and shared with the local
 * handler, so the two servers cannot drift on the one thing that matters here.
 * What stays local is the transport: a status code and a JSON body.
 */
async function runCommonDataQuery(db: DatabaseAdapter, build: () => CommonDataQueryPlan) {
  let plan: CommonDataQueryPlan;
  try {
    plan = build();
  } catch (err) {
    // A parse rejection and a grant denial are both the caller's, and both
    // carry the status they mean. Anything else is the server's and rethrows.
    const status =
      err instanceof ApiError
        ? err.statusCode
        : (err as { status?: number }).status === 400
          ? 400
          : null;
    if (status === null) throw err;
    return clientErr(err instanceof Error ? err.message : String(err), status);
  }
  const result = await db.queryCommonData(plan.target, plan.query, {
    serverWhere: plan.serverWhere,
    softDeleted: plan.softDeleted,
  });
  return ok(
    result.mode === "rows"
      ? { rows: result.rows, truncated: result.truncated, page_token: result.pageToken }
      : { groups: result.groups, truncated: result.truncated },
  );
}

/**
 * Batch-load per-category metadata for a page of records so the list endpoint
 * can embed it (opt-in via ?include=metadata) instead of forcing an N+1
 * per-record metadata fan-out on the client. Records are grouped by category
 * and read one `getMetadataByIds` call per represented category (one call for a
 * homogeneous photo list). Categories the caller can't read, and the
 * metadata-less "other" category, are skipped.
 */
async function loadMetadataForPage(
  db: {
    getMetadataByIds: (
      category: string,
      ids: StarkeepId[],
    ) => Promise<Map<StarkeepId, MetadataRow>>;
  },
  grants: AccessGrants,
  records: DataRecord[],
): Promise<Map<StarkeepId, MetadataRow>> {
  const idsByCategory = new Map<string, StarkeepId[]>();
  for (const r of records) {
    const category = typeCategory(r.type);
    if (!hasMetadataTable(category) || !canReadCategory(grants, category)) continue;
    let ids = idsByCategory.get(category);
    if (!ids) idsByCategory.set(category, (ids = []));
    ids.push(r.id);
  }
  const byId = new Map<StarkeepId, MetadataRow>();
  for (const [category, ids] of idsByCategory) {
    for (const [id, row] of await db.getMetadataByIds(category, ids)) byId.set(id, row);
  }
  return byId;
}

/**
 * Resolve a batch of requested label writes into adapter rows, or an error.
 *
 * The `SELECT id, type` here is the part the single-statement upsert hides,
 * and it is very likely the dominant cost of a bulk labelling job — the thing
 * to measure first if one is slow. The batch size that binds it is the same
 * 3,000 as the write: an IN-list that large is fine, but it is not free.
 */
async function planCloudLabelWrites(
  db: DatabaseAdapter,
  grantClient: DatabaseClient,
  grants: AccessGrants,
  appId: string,
  entries: Array<{ recordId: StarkeepId; key: string; value?: string }>,
) {
  // A request that only clears keys writes no label, and Postgres refuses `id in ()`.
  if (entries.length === 0) return { ok: true as const, writes: [] };
  const ids = [...new Set(entries.map((e) => e.recordId))];
  const found = await db.query({
    filters: [
      { field: "id", operator: "in", value: ids },
      { field: "deletedAt", operator: "isNull" },
    ],
    limit: ids.length,
  });
  return planLabelWrites({
    entries,
    recordTypes: new Map(found.records.map((r) => [r.id as string, r.type])),
    declaredKeys: await loadDeclaredLabelKeys(grantClient, appId),
    // A read grant is enough — see planLabelWrites for why labelling does not
    // require readwrite.
    canReadType: (type) => canRead(grants, type),
    existingValues: await loadAppLabelValueSets(db, appId, ids),
  });
}

// ---------------------------------------------------------------------------
// Cloud exclusion (`starkeep/no-cloud`)
// ---------------------------------------------------------------------------

/**
 * The AWS storage class **every** write lands in, whatever its declared intent.
 *
 * A constant rather than a function, and the reason is now settled rather than
 * pending. An earlier version was a function taking the intent, on the
 * assumption that `archive` would eventually branch. It does not, and it should
 * not: the transition to Deep Archive is gated on the record's ladder being
 * confirmed complete *and* on a hold period, neither of which is known at write
 * time. Freezing on write would freeze originals whose renditions do not exist
 * yet — exactly when the original is the only readable form of the record.
 *
 * So the split lives entirely in the object's tags, and the lifecycle rule
 * (media plan item 18) is what acts on them. A function pretending to branch
 * invited someone to add the branch here, which is the one place it must never
 * be.
 *
 * Intelligent-Tiering rather than Standard because its *automatic* tiers are
 * all millisecond-latency, so cold objects get cheaper on their own without
 * breaking the `instant` promise. That depends on the bucket never enabling
 * I-T's asynchronous archive tiers — an object in DEEP_ARCHIVE_ACCESS exists
 * and cannot be read — which the installer asserts.
 */
const WRITE_STORAGE_CLASS = "INTELLIGENT_TIERING";

/** Label namespace for platform-level record constraints. */
const STARKEEP_LABEL_APP_ID = "starkeep";
/** Record label forbidding these bytes from reaching cloud storage. */
const NO_CLOUD_LABEL_KEY = "no-cloud";

const NO_CLOUD_REFUSAL =
  "This record is marked starkeep/no-cloud; its bytes may not be written to cloud storage.";

/** Label rows per page when listing the `starkeep/no-cloud` records. */
const NO_CLOUD_LABEL_PAGE = 500;

/**
 * The keys among `objectStorageKeys` that a live record marked
 * `starkeep/no-cloud` names.
 *
 * The residency decision on the cloud node elides such a record's blob, but a
 * fetch-time decision cannot stop an inbound *push* — so without this, any node
 * could upload the bytes and the constraint would be advisory. A guarantee that
 * only one side of a transfer enforces is not a guarantee.
 *
 * Keys are content-addressed, so two records can legitimately share one. Any
 * one of them saying no-cloud is enough to refuse: the exclusion is about the
 * *bytes*, and there is no way to store them for one record and not the other.
 *
 * Read from the labels side: the reverse label index finds the no-cloud
 * records with a seek, and there are usually none, so the whole batch costs
 * one statement. `common_data.records` has no index on `object_storage_key`, so a
 * read from the records side scans every row the user owns, once per key.
 *
 * Only a record of common data carries the label, so an app's own key costs no
 * statement, and an upload of an account without common data reads no label.
 */
async function cloudExcludedKeys(
  db: DatabaseAdapter,
  objectStorageKeys: Iterable<string>,
): Promise<Set<string>> {
  const asked = new Set(
    [...objectStorageKeys].filter((key) => key.startsWith(COMMON_DATA_KEY_PREFIX)),
  );
  const excluded = new Set<string>();
  if (asked.size === 0) return excluded;

  const recordIds = new Set<StarkeepId>();
  let cursor: string | undefined;
  do {
    const page = await db.findByLabel({
      appId: STARKEEP_LABEL_APP_ID,
      key: NO_CLOUD_LABEL_KEY,
      limit: NO_CLOUD_LABEL_PAGE,
      ...(cursor ? { cursor } : {}),
    });
    for (const label of page.labels) recordIds.add(label.recordId);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  if (recordIds.size === 0) return excluded;

  const marked = await db.query({
    filters: [
      { field: "id", operator: "in", value: [...recordIds] },
      { field: "deletedAt", operator: "isNull" },
    ],
    limit: recordIds.size,
  });
  for (const record of marked.records) {
    if (asked.has(record.objectStorageKey)) excluded.add(record.objectStorageKey);
  }
  return excluded;
}

/** {@link cloudExcludedKeys} for one key. */
async function keyIsCloudExcluded(db: DatabaseAdapter, objectStorageKey: string): Promise<boolean> {
  return (await cloudExcludedKeys(db, [objectStorageKey])).has(objectStorageKey);
}

/**
 * This app's live values per `(record, key)`, for the value-cardinality cap.
 *
 * A second batched read on the write path, and what makes the cap a cap: counted
 * over the batch alone it is cleared by sending 32 values repeatedly, which is
 * exactly the smuggling channel a per-key value cap exists to close.
 *
 * Tombstoned rows are skipped — a retracted value frees its slot, and counting
 * it would make a key that has been edited enough times permanently unwritable.
 */
async function loadAppLabelValueSets(
  db: DatabaseAdapter,
  appId: string,
  recordIds: StarkeepId[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (recordIds.length === 0) return out;
  for (const labels of (await db.getLabelsByRecordIds(recordIds)).values()) {
    for (const l of labels) {
      if (l.appId !== appId || l.deletedAt) continue;
      const k = labelValueSetKey(l.recordId, l.key);
      let set = out.get(k);
      if (!set) out.set(k, (set = new Set()));
      set.add(l.value);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * One S3 event notification record, in the shape S3 actually delivers.
 *
 * Typed structurally rather than imported from the SDK because this Lambda's
 * bundle is size-sensitive and the fields consumed are four.
 */
interface S3EventRecord {
  eventName?: string;
  eventTime?: string;
  s3?: { object?: { key?: string } };
  // Present on lifecycle-transition and restore events.
  glacierEventData?: { restoreEventData?: { lifecycleRestorationExpiryTime?: string } };
  lifecycleEventData?: { transitionEventData?: { destinationStorageClass?: string } };
}

interface S3EventEnvelope {
  Records?: S3EventRecord[];
}

/**
 * True when this invocation is an S3 notification rather than an HTTP request.
 *
 * The same Lambda serves both because the alternative — a second function — is
 * a second deployment, a second role, and a second place for the availability
 * vocabulary to drift out of step with the endpoint that reads it.
 */
function isS3Event(event: unknown): event is S3EventEnvelope {
  const records = (event as S3EventEnvelope | undefined)?.Records;
  return Array.isArray(records) && records.length > 0 && "s3" in (records[0] ?? {});
}

/**
 * Apply S3 notifications to stored availability.
 *
 * **This is what makes `availability` mean anything.** Without it every record
 * reports whatever it was written as, forever — so an archived original would
 * still claim to be instantly readable and the 409 that protects callers would
 * never fire.
 *
 * Failures are logged and swallowed per record rather than failing the batch: a
 * malformed or unrecognized notification must not cause S3 to redeliver the
 * whole batch indefinitely, and the daily reconcile is the backstop for
 * anything genuinely missed.
 */
export async function handleS3Availability(
  event: S3EventEnvelope,
  /**
   * The adapter for one user's rows. An availability row belongs to the user
   * whose key it describes, so each record is written through its own user's
   * adapter.
   */
  dbFor: (libraryId: LibraryId) => Promise<DatabaseAdapter>,
  // For the inventory reconcile; STA-80 connects it.
  storage?: ObjectStorageAdapter,
  /**
   * Where a created object's bytes notice goes (STA-353). The program
   * subscribes object creation only on a deployment that sends notices.
   */
  notices?: { batch: NoticeBatch; throttle: BytesNoticeThrottle; nowMs: () => number },
): Promise<{ applied: number; skipped: number }> {
  let applied = 0;
  let skipped = 0;
  const inventoryManifests: string[] = [];

  for (const record of event.Records ?? []) {
    try {
      const rawKey = record.s3?.object?.key;
      if (!rawKey) {
        skipped += 1;
        continue;
      }
      // S3 URL-encodes keys in notifications, and ours contain slashes.
      const objectStorageKey = decodeURIComponent(rawKey.replace(/\+/g, " "));
      const observedAtMs = record.eventTime ? Date.parse(record.eventTime) : Date.now();

      // An inventory report landing is an ObjectCreated under the reserved
      // prefix, not an availability event about that object. Keyed on the
      // checksum file specifically: S3 writes data files first and the checksum
      // last, so anything else would read a partial report.
      if (
        objectStorageKey.startsWith(INVENTORY_PREFIX) &&
        objectStorageKey.endsWith("manifest.checksum")
      ) {
        inventoryManifests.push(objectStorageKey);
        continue;
      }

      // An object that landed: a new key is instant, which a key with no
      // stored row already reads as, so no row is written. It sends the
      // channel's bytes notice, held to one per window.
      if ((record.eventName ?? "").startsWith("ObjectCreated")) {
        const target = bytesNoticeTarget(objectStorageKey);
        if (
          target &&
          notices &&
          notices.throttle.admit(target.libraryId, target.channelId, notices.nowMs())
        ) {
          notices.batch.add(target.libraryId, target.channelId, "bytes", null, null);
        }
        skipped += 1;
        continue;
      }

      const kind = eventKindOf(record.eventName ?? "");
      if (!kind) {
        skipped += 1;
        continue;
      }
      // A key outside both namespaces describes nobody's data.
      const libraryId = libraryOfStoredKey(objectStorageKey);
      if (libraryId === null) {
        skipped += 1;
        continue;
      }
      const db = await dbFor(libraryId);

      const expiry = record.glacierEventData?.restoreEventData?.lifecycleRestorationExpiryTime;
      const observation = observationFor({
        kind,
        objectStorageKey,
        observedAtMs,
        ...(record.lifecycleEventData?.transitionEventData?.destinationStorageClass
          ? {
              storageClass: record.lifecycleEventData.transitionEventData.destinationStorageClass,
            }
          : {}),
        ...(expiry ? { restoredUntilMs: Date.parse(expiry) } : {}),
      });
      if (!observation) {
        skipped += 1;
        continue;
      }

      // Out-of-order delivery is normal, so the stored observation time decides
      // rather than arrival order.
      const stored = (await db.getAvailability([objectStorageKey])).get(objectStorageKey);
      if (!shouldReplace(stored ?? null, observation)) {
        skipped += 1;
        continue;
      }
      await db.putAvailability(observation);
      applied += 1;
    } catch (err) {
      // Swallowed deliberately: a poison record must not make S3 redeliver the
      // batch forever, and the reconcile catches anything genuinely lost.
      console.warn(`[availability] skipping event: ${(err as Error).message}`);
      skipped += 1;
    }
  }

  return { applied, skipped };
}

/**
 * Where inventory reports land. Must match the installer's `INVENTORY_PREFIX`.
 *
 * A drift here is silent in the worst way: reports accumulate, nothing ingests
 * them, and availability quietly has no backstop while appearing to have one.
 */
const INVENTORY_PREFIX = "_starkeep/inventory/";

/**
 * Ingest a daily S3 Inventory report and correct availability from it.
 *
 * The backstop for events that were never delivered. Event delivery is
 * at-least-once and a poison record is deliberately swallowed rather than
 * making S3 redeliver a batch forever — both right, and both meaning something
 * can be lost. Without this a record stays wrong indefinitely, and the
 * wrongness is invisible until somebody tries to read it.
 *
 * Only the manifest's *checksum file* triggers this. S3 writes the data files
 * first and `manifest.checksum` last, so keying on it is what guarantees the
 * data files are complete — reacting to a data file directly would read a
 * partial report.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- never called yet; STA-80 connects it
async function ingestInventoryReport(
  manifestKey: string,
  db: DatabaseAdapter,
  storage: ObjectStorageAdapter,
): Promise<{ applied: number; vanished: number; probes: number; unexpected: number }> {
  // manifest.checksum sits beside manifest.json in the same "run" directory.
  const manifestJsonKey = manifestKey.replace(/manifest\.checksum$/, "manifest.json");
  const manifestBytes = await storage.get(manifestJsonKey);
  if (!manifestBytes) {
    console.warn(`[availability] inventory manifest missing at ${manifestJsonKey}`);
    return { applied: 0, vanished: 0, probes: 0, unexpected: 0 };
  }

  const manifest = JSON.parse(Buffer.from(manifestBytes.data).toString("utf8")) as {
    creationTimestamp?: string;
    fileSchema?: string;
    files?: Array<{ key: string }>;
  };
  // The snapshot's own time, not now. A report generated hours ago must not
  // overwrite an event that happened since, and the newer-wins rule can only
  // apply that if the snapshot time travels with the observations.
  const snapshotAtMs = manifest.creationTimestamp ? Number(manifest.creationTimestamp) : Date.now();

  // The column order is declared per-report rather than fixed, so it is read
  // from the manifest instead of assumed. Assuming it is how a schema change
  // silently reinterprets StorageClass as a size.
  const columns = (manifest.fileSchema ?? "").split(",").map((c) => c.trim());
  const keyIndex = columns.indexOf("Key");
  const classIndex = columns.indexOf("StorageClass");
  const tierIndex = columns.indexOf("IntelligentTieringAccessTier");
  if (keyIndex < 0 || classIndex < 0) {
    console.warn(`[availability] inventory schema lacks Key/StorageClass: ${manifest.fileSchema}`);
    return { applied: 0, vanished: 0, probes: 0, unexpected: 0 };
  }

  const rows: InventoryRow[] = [];
  for (const file of manifest.files ?? []) {
    const data = await storage.get(file.key);
    if (!data) continue;
    const text = await gunzipToString(Buffer.from(data.data));
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const cells = parseCsvLine(line);
      const rawKey = cells[keyIndex];
      if (!rawKey) continue;
      rows.push({
        // Inventory URL-encodes keys, and ours contain slashes.
        objectStorageKey: decodeURIComponent(rawKey),
        storageClass: cells[classIndex] ?? "STANDARD",
        ...(tierIndex >= 0 && cells[tierIndex]
          ? { intelligentTieringAccessTier: cells[tierIndex]! }
          : {}),
      });
    }
  }

  const storedRows = await db.getAvailability(rows.map((r) => r.objectStorageKey));
  const result = reconcileAvailability({
    rows,
    stored: new Map(
      [...storedRows.entries()].map(([k, v]) => [
        k,
        {
          objectStorageKey: k,
          state: v.state,
          readyAtMs: v.readyAtMs,
          restoredUntilMs: v.restoredUntilMs,
          observedAtMs: v.observedAtMs,
        },
      ]),
    ),
    snapshotAtMs,
    nowMs: Date.now(),
  });

  for (const observation of result.observations) await db.putAvailability(observation);
  for (const key of result.vanished) {
    await db.putAvailability(vanishedObservation(key, snapshotAtMs));
  }

  // A restore whose completion event was lost stays `restoring` forever unless
  // something probes it. The set is bounded by outstanding restores, not by
  // library size, which is what makes checking every day affordable.
  for (const key of result.needsRestoreProbe) {
    const facts = await storage.stat(key);
    if (!facts) continue;
    await db.putAvailability({
      objectStorageKey: key,
      state: facts.availability.state === "restoring" ? "restoring" : facts.availability.state,
      tier: facts.storageClass,
      expectedLatencyHours:
        facts.availability.state === "archived" ? facts.availability.expectedLatencyHours : null,
      readyAtMs: null,
      restoredUntilMs: null,
      observedAtMs: Date.now(),
    });
  }

  if (result.unexpectedlyArchived.length > 0) {
    // Reported, never silently corrected: nothing here can un-archive an
    // object, and the interesting question is which rule put it there.
    console.error(
      `[availability] ${result.unexpectedlyArchived.length} object(s) archived that should be ` +
        `instantly readable: ${result.unexpectedlyArchived.slice(0, 10).join(", ")}`,
    );
  }

  return {
    applied: result.observations.length,
    vanished: result.vanished.length,
    probes: result.needsRestoreProbe.length,
    unexpected: result.unexpectedlyArchived.length,
  };
}

async function gunzipToString(buf: Buffer): Promise<string> {
  const { gunzip } = await import("node:zlib");
  return new Promise((resolve, reject) => {
    gunzip(buf, (err, out) => (err ? reject(err) : resolve(out.toString("utf8"))));
  });
}

/**
 * Minimal CSV line parser for inventory rows.
 *
 * S3 quotes every field and escapes embedded quotes by doubling them. A split
 * on commas would break on any key containing one — which object keys may,
 * and ours would if a filename did.
 */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else inQuotes = false;
      } else current += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      cells.push(current);
      current = "";
    } else current += ch;
  }
  cells.push(current);
  return cells;
}

function eventKindOf(eventName: string): AvailabilityEventKind | null {
  if (eventName.startsWith("LifecycleTransition")) return "transition";
  if (eventName.startsWith("ObjectRestore:Completed")) return "restore-completed";
  if (eventName.startsWith("ObjectRestore:Delete")) return "restore-expired";
  if (eventName.startsWith("ObjectRemoved")) return "removed";
  return null;
}

/**
 * What a door of `/apps/{appId}` hands to {@link admit}: its caller, and what
 * belongs to the door's own proof.
 */
interface Proven {
  readonly caller: Caller;
  /** The connection of the proof, so the check of the account's apps opens no second one. */
  readonly openClient: OpenPlatformClient;
  /** A write that only an admitted request makes, such as a "last used" time. */
  readonly onAdmitted?: () => Promise<void>;
}

/**
 * Verify a browser's exchange signed with a registered browser key (STA-95),
 * or say why not. The member comes from the app's session cookie, never from
 * a header; the key must belong to that member and to the app whose mount
 * the request names. Returns the channel the exchange runs on: the app's own,
 * or Drive's when `X-Starkeep-Sync-Channel` names it. The key's app is the
 * caller's app on either channel.
 *
 * The cookie's name depends on the host mode the edge set, which the broker
 * trusts only on a request that carries the origin secret, so the branch
 * refuses every request that skipped CloudFront.
 */
async function verifyBrowserKey(req: {
  keyId: string;
  pathAppId: string;
  method: string;
  subPath: string;
  headers: Record<string, string | undefined>;
  cookieHeader: string | undefined;
  body: Buffer;
  accountId: string;
  toClose: Array<() => Promise<void>>;
}): Promise<(Proven & { channel: string; exp: number }) | CallerRefusal> {
  // The exchange, and its notice ticket (STA-353). The signature covers the
  // sub-path, so a signed exchange cannot become a ticket request.
  if (
    req.method !== "POST" ||
    (req.subPath !== "/sync/exchange" && req.subPath !== PUSH_TICKET_ROUTE)
  ) {
    return { status: 403, message: "A browser key signs sync exchanges and notice tickets only" };
  }
  if (!cameThroughCloudFront(req.headers)) {
    return {
      status: 403,
      message: "A browser key is accepted through the cloud's own address only",
    };
  }
  if (fromAnotherSite(req.headers["sec-fetch-site"], req.headers["sec-fetch-mode"], req.method)) {
    return { status: 403, message: "This request came from another site" };
  }
  const channelHeader = req.headers["x-starkeep-sync-channel"];
  // Another app's channel is forbidden, as for a key under another app's
  // mount (ACCESS-242).
  if (channelHeader !== undefined && channelHeader !== DRIVE_APP_ID) {
    return { status: 403, message: "X-Starkeep-Sync-Channel names Drive's channel or nothing" };
  }
  const channel = channelHeader ?? req.pathAppId;

  const pool = userPoolConfig();
  if (!pool) return { status: 503, message: "End-user verification unavailable" };
  const token = readCookie(
    req.cookieHeader,
    tokenCookieName(hostModeOf(req.headers[HOST_MODE_HEADER])),
  );
  const claims = token ? await verifyUserToken(token, pool) : null;
  if (!claims) return { status: 401, message: "Not signed in" };
  let client: Promise<DatabaseClient> | null = null;
  const openClient = () => (client ??= platformClient(req.accountId, req.toClose));
  const nowMs = Date.now();
  let verified: BrowserKeyRecord | null = null;
  /** The rest of the proof, which names the app: the key and its signature. */
  const appOfKey = async (): Promise<string | CallerRefusal> => {
    const key = await loadBrowserKey(await openClient(), req.keyId, nowMs);
    // One answer for "no such key" and "someone else's key", so a caller
    // learns nothing about other members' keys.
    if (!key || key.userId !== claims.sub) {
      return { status: 401, message: "Unknown key for this session" };
    }
    // The member's own key, registered by another app: forbidden (ACCESS-242).
    // The answer tells the member only about the member's own key.
    if (key.appId !== req.pathAppId) {
      return { status: 403, message: "This key belongs to another app" };
    }
    const tsMs = Number(req.headers["x-starkeep-app-ts"]);
    if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > APP_SIG_MAX_SKEW_MS) {
      return { status: 401, message: "Stale or invalid signature timestamp" };
    }
    const signature = req.headers["x-starkeep-key-sig"];
    if (
      !signature ||
      !verifyBrowserSignature(key, {
        channel,
        method: req.method,
        subPath: req.subPath,
        timestampMs: tsMs,
        body: req.body,
        signature,
      })
    ) {
      return { status: 401, message: "Invalid key signature" };
    }
    const writeRefusal = deviceWriteRefusal(req.method, req.subPath, req.body);
    if (writeRefusal) return { status: 403, message: writeRefusal };
    if (channel !== DRIVE_APP_ID) {
      const appChannelRefusal = appChannelPushRefusal(req.method, req.subPath, req.body);
      if (appChannelRefusal) return { status: 403, message: appChannelRefusal };
    }
    verified = key;
    return key.appId;
  };
  return {
    caller: {
      personId: claims.sub,
      commonData: holdsCommonData(claims.groups),
      asks: asksFor(channel, req.subPath),
      app: appOfKey,
      admin: claims.groups.includes(ADMINS_GROUP),
    },
    openClient,
    channel,
    exp: claims.exp,
    async onAdmitted() {
      if (!verified) return;
      try {
        await touchBrowserKey(await openClient(), verified, nowMs);
      } catch (err) {
        // A missed touch only shortens the key's idle clock by an hour.
        console.warn("[browser-key] renewing the key's idle clock failed:", err);
      }
    },
  };
}

/**
 * The proof of the delegated branch:
 *
 * 1. The token verifies, and its `aud` names the path's app.
 * 2. The row exists, is live, and names the same user, app and mode.
 * 3. The app's signature verifies for the same app. Both channels this cloud
 *    serves, `app` and `job`, reach the data server through the app's own
 *    code, which signs every call.
 * 4. The route sits on the mode's allowlist.
 * 5. The stored refresh token mints an ID token, whose groups say whether the
 *    account holds common data.
 *
 * On the `job` channel, the row is a job enrollment in `delegation.jobs`
 * rather than a delegation, and it must also name the token's job and hold a
 * live lease whose id is the token's run. A token copied out of one run
 * therefore stops working when that run ends.
 *
 * Past the admission, the request runs as the app for the delegation's user,
 * and the app's grants apply as on any app call.
 */
async function verifyDelegation(req: {
  token: string;
  appId: string;
  method: string;
  subPath: string;
  headers: Record<string, string | undefined>;
  body: Buffer;
  accountId: string;
  toClose: Array<() => Promise<void>>;
}): Promise<(Proven & { channel: "app" | "job" }) | CallerRefusal> {
  const key = await loadDelegationSigningKey();
  const pool = connectorsPoolConfig();
  const cognitoDomain = process.env.STARKEEP_COGNITO_DOMAIN;
  if (!key || !pool || !cognitoDomain) {
    return { status: 401, message: "Delegated access is not set up on this cloud" };
  }
  const claims = verifyDelegationToken(req.token, key);
  if (!claims) return { status: 401, message: "Invalid or expired delegation token" };
  if (claims.aud !== req.appId) {
    return { status: 403, message: "This delegation is for another app" };
  }
  if (claims.sk_channel !== "app" && claims.sk_channel !== "job") {
    return { status: 403, message: "This cloud serves delegations through an app's endpoint only" };
  }
  // A delegated call acts for the delegation's user alone. A user token
  // beside it would leave two answers to "whose data", so it is refused.
  if (req.headers["x-starkeep-user-token"] !== undefined) {
    return { status: 400, message: "A delegated call carries no user token" };
  }
  const hmacSecret = await loadAppHmacSecret(req.appId);
  if (!hmacSecret) return { status: 401, message: `Unknown app: ${req.appId}` };
  const hmacCheck = await checkAppHmac(
    req.appId,
    req.method,
    req.subPath,
    req.headers,
    req.body,
    hmacSecret,
  );
  if (!hmacCheck.ok) return { status: hmacCheck.status, message: hmacCheck.message };
  const mayCall =
    claims.sk_channel === "job"
      ? jobMayCall(claims.sk_mode, req.method, req.subPath)
      : delegatedMayCall(claims.sk_mode, req.method, req.subPath);
  if (!mayCall) {
    const who = claims.sk_channel === "job" ? "job" : "delegation";
    return {
      status: 403,
      message: `A ${claims.sk_mode} ${who} may not call ${req.method} ${req.subPath}`,
    };
  }

  const now = Date.now();
  let client: DatabaseClient | null = null;
  const db = async () => (client ??= await platformClient(req.accountId, req.toClose));
  const userCheck = (id: string, userId: string, refresh: string) =>
    checkDelegationUser(id, userId, refresh, { pool, cognitoDomain });

  if (claims.sk_channel === "job") {
    let cached = jobRowCache.get(claims.sk_dlg);
    // A token for a run the cached row does not hold reads the row again:
    // the enrollment's next run claims a new lease, often within the
    // cache's minute, and must not be refused for the last run's.
    if (!cached || cached.until <= now || cached.row?.lease_id !== claims.sk_run) {
      cached = {
        row: await findEnrollment(await db(), claims.sk_dlg),
        until: now + DELEGATION_ROW_TTL_MS,
      };
      jobRowCache.set(claims.sk_dlg, cached);
    }
    const row = cached.row;
    if (
      !row ||
      row.user_id !== claims.sub ||
      row.app_id !== req.appId ||
      // A run may hold a narrower mode than the user approved, when the app
      // narrowed the job since; never a wider one.
      (row.mode !== claims.sk_mode && claims.sk_mode !== "read") ||
      row.job !== claims.sk_job ||
      row.revoked_at_ms !== null ||
      row.lease_id !== claims.sk_run ||
      !leaseIsLive(row, now)
    ) {
      return { status: 401, message: "This job run has ended or was turned off" };
    }
    const refresh = openRefreshToken(key.refreshKey, row.id, row.cognito_refresh_ciphertext);
    if (!refresh) return { status: 401, message: "This job run has ended or was turned off" };
    const check = await userCheck(row.id, row.user_id, refresh);
    if (!check.ok) {
      if (check.reason === "refused") {
        // Signed out everywhere, disabled or deleted: the job stops, and the
        // connections page says why, until the user turns it on again.
        jobRowCache.delete(row.id);
        await stopEnrollment(await db(), row.id, "signed-out", SIGNED_OUT_MESSAGE, now).catch(
          (err: unknown) => console.warn("[jobs] stopping a signed-out enrollment failed:", err),
        );
        return { status: 401, message: "This job run has ended or was turned off" };
      }
      return { status: 503, message: "Sign-in is unavailable right now. Try again." };
    }
    // A refusal ends the run. The dispatcher stops the job itself at its next time.
    return {
      caller: {
        personId: row.user_id,
        commonData: check.commonData,
        asks: asksFor(req.appId, req.subPath),
        app: row.app_id,
      },
      openClient: db,
      channel: "job",
    };
  }

  let cached = delegationRowCache.get(claims.sk_dlg);
  if (!cached || cached.until <= now) {
    cached = {
      row: await findDelegation(await db(), claims.sk_dlg),
      until: now + DELEGATION_ROW_TTL_MS,
    };
    delegationRowCache.set(claims.sk_dlg, cached);
  }
  const row = cached.row;
  if (
    !row ||
    row.user_id !== claims.sub ||
    row.app_id !== req.appId ||
    row.mode !== claims.sk_mode ||
    row.channel !== claims.sk_channel ||
    !isLive(row, now)
  ) {
    return { status: 401, message: "This delegation was revoked or has expired" };
  }

  const refresh = openRefreshToken(key.refreshKey, row.id, row.cognito_refresh_ciphertext);
  if (!refresh) return { status: 401, message: "This delegation was revoked or has expired" };
  const check = await userCheck(row.id, row.user_id, refresh);
  if (!check.ok) {
    if (check.reason === "refused") {
      // Signed out everywhere, disabled or deleted: the delegation ends.
      delegationRowCache.delete(row.id);
      await revokeDelegation(await db(), row.user_id, row.id, now).catch((err: unknown) =>
        console.warn("[delegation] marking a refused delegation revoked failed:", err),
      );
      return { status: 401, message: "This delegation was revoked or has expired" };
    }
    return { status: 503, message: "Sign-in is unavailable right now. Try again." };
  }

  const current = cached;
  return {
    // A refused app leaves the row, so the token works again once the cloud
    // operator gives the app back.
    caller: {
      personId: row.user_id,
      commonData: check.commonData,
      asks: asksFor(req.appId, req.subPath),
      app: row.app_id,
    },
    openClient: db,
    channel: "app",
    async onAdmitted() {
      // Bounded to one write an hour per column, and never fatal: a missed
      // "last used" stamp must not refuse a call that passed every check.
      const wrote = isDelegatedWrite(req.method, req.subPath);
      const stale = (at: number | null) => at === null || now - at >= 60 * 60 * 1000;
      if (!stale(row.last_used_at_ms) && !(wrote && stale(row.last_write_at_ms))) return;
      try {
        await touchDelegation(await db(), row, wrote, now);
        current.row = {
          ...row,
          last_used_at_ms: now,
          ...(wrote ? { last_write_at_ms: now } : {}),
        };
      } catch (err) {
        console.warn("[delegation] recording use failed:", err);
      }
    },
  };
}

/** One window per library and channel for this instance's bytes notices. */
const bytesNoticeThrottle = new BytesNoticeThrottle();

export async function handler(
  event: APIGatewayEvent,
  context: LambdaContext,
): Promise<APIGatewayResponse> {
  const extraHeaders: Record<string, string> = {};
  const notices = new NoticeBatch();
  const response = await notingWrites(() => handleEvent(event, context, extraHeaders, notices));
  notices.settle(response.statusCode);
  // The request's change notices go out after the route has its answer, so
  // every write they announce has committed, and before the function returns,
  // because a Lambda freezes after its response. A failed or slow publish logs
  // and leaves the answer as it is.
  const push = notices.size > 0 ? pushConfig() : null;
  if (push) {
    await publishNotices(notices, { prefix: push.prefix, publish: iotPublisher(push.endpoint) });
  }
  if (Object.keys(extraHeaders).length === 0) return response;
  return { ...response, headers: { ...response.headers, ...extraHeaders } };
}

/**
 * A deletion or a restore, or null when it changes more rows or more bytes than
 * Aurora DSQL takes in one transaction. Records and usual metadata stay far below,
 * so the labels are too many. Nothing of the change is stored then.
 */
async function unlessTooManyLabels<T>(change: () => Promise<T>): Promise<T | null> {
  try {
    return await change();
  } catch (error) {
    if (exceedsTransaction(error)) return null;
    throw error;
  }
}

function tooManyLabels(action: "delete" | "restore") {
  const detail = `this item has too many labels for the cloud to ${action} it`;
  return ok({ error: "TooManyLabels", detail }, 409);
}

/**
 * Every event the function receives, answered.
 *
 * `extraHeaders` collects headers that a route deep inside adds to whatever
 * response the event ends with, so no single `return` has to carry them. The
 * deprecation notice for the flat `order` spelling (STA-101) is the one such
 * header.
 *
 * `notices` collects the change notices of the writes the event commits,
 * which `handler` publishes once the answer exists (STA-353, `notices.ts`).
 */
async function handleEvent(
  event: APIGatewayEvent,
  context: LambdaContext,
  extraHeaders: Record<string, string>,
  notices: NoticeBatch,
): Promise<APIGatewayResponse> {
  // S3 notifications arrive at the same function as HTTP requests, so the shape
  // has to be discriminated before anything reads `requestContext` — which an
  // S3 event does not have, and which would throw before any of the routing
  // below ran.
  //
  // Handled first and returned early: an availability event has no subject, no
  // grants, and no app id, so none of the per-app machinery below applies to it.
  if (isS3Event(event as unknown)) {
    // Written as Starkeep Drive — the standing cloud-write identity for common
    // record custody. Availability is a fact about common-data blobs, so Drive is
    // already the role that may write it, and the Lambda's own execution role
    // deliberately has no data-plane access of its own.
    // Untagged: the path writes database rows and touches no object.
    const creds = await getAppCreds(DRIVE_APP_ID, getAccountId(context.invokedFunctionArn), null);
    // One adapter per user the batch names: an availability row belongs to
    // the user whose key it describes.
    const dbs = new Map<string, Promise<AuroraDsqlDatabaseAdapter>>();
    const dbFor = (libraryId: LibraryId): Promise<DatabaseAdapter> => {
      let db = dbs.get(libraryId);
      if (!db) {
        const adapter = makeAdapters(DRIVE_APP_ID, creds, libraryId).db;
        db = adapter.init().then(() => adapter);
        dbs.set(libraryId, db);
      }
      return db;
    };
    try {
      const result = await handleS3Availability(
        event as unknown as S3EventEnvelope,
        dbFor,
        makeStorage(creds),
        { batch: notices, throttle: bytesNoticeThrottle, nowMs: Date.now },
      );
      // One structured line per S3 invocation, as per exchange: the tier-3
      // journey pairs it with Lambda's REPORT line by request id to read the
      // S3 path's warm and cold durations. The qualifier names the alias S3
      // invoked, `notices` for a landed object on a deployment with notices, so
      // the journey sees that those events reach the alias whose invoke config
      // drops a throttled one.
      console.log(
        JSON.stringify({
          event: "s3-availability",
          records: (event as unknown as S3EventEnvelope).Records?.length ?? 0,
          qualifier: context.invokedFunctionArn.split(":")[7] ?? null,
        }),
      );
      // Returned in the HTTP shape even though nothing reads it: an
      // S3-triggered invocation's return value is discarded, and keeping one
      // return type keeps every caller and test from having to narrow a union
      // they will never see the other half of.
      return { statusCode: 200, body: JSON.stringify(result) };
    } finally {
      await Promise.allSettled([...dbs.values()].map(async (db) => (await db).close()));
    }
  }

  // Track every DB client opened during this request so we can close them in
  // the finally below. Leaving clients open across Lambda freeze/thaw causes
  // their underlying TCP socket to fire 'error' on a later invocation, which
  // — combined with pg.Client's emit-or-throw default — can kill a worker
  // mid-handler and make API Gateway return a default 500.
  const toClose: Array<() => Promise<void>> = [];
  let throughView = false;
  try {
    let method = event.requestContext.http.method.toUpperCase();
    const rawPath = event.rawPath;
    const host = event.requestContext.domainName ?? "";

    // connect.<domain> leads here by one route for every path, without an
    // authorizer, so it answers nothing but the consent pages. See
    // connect-address.ts.
    if (arrivedOnConnectAddress(host) && !answersOnConnectAddress(method, rawPath)) {
      return clientErr("Not found", 404);
    }

    if (method === "OPTIONS") {
      return { statusCode: 200, body: "" };
    }

    // Unauthenticated health check — no app role needed
    if (method === "GET" && rawPath === "/health") {
      return ok({
        status: "ok",
        protocolVersion: PROTOCOL_VERSION,
        ...syncHealthFields(),
        ...databaseUpgradeField(),
      });
    }

    // The cloud operator's update holds the cloud upgrading, or the database
    // and this build disagree on migrations: every route but the health
    // checks waits (STA-295, CLOUD-SETUP-214, MIGRATE-021).
    if (!isHealthRoute(method, rawPath)) {
      const refusal = platformRefusal(
        await platformStateFor(getAccountId(context.invokedFunctionArn)),
      );
      if (refusal) return refusal;
    }

    // GET /auth/config — how a desktop or a mobile app signs in, for one that
    // knows only this cloud's address. Public: a region, a pool id and a
    // client id are in every token the pool issues, the sign-in page's host
    // name is in its address bar, and none is a secret.
    if (method === "GET" && rawPath === AUTH_CONFIG_ROUTE) {
      const pool = devicePoolConfig();
      if (!pool) return clientErr("Device sign-in is not set up on this cloud", 503);
      const mobile = mobilePoolConfig();
      const cognitoDomain = process.env.STARKEEP_COGNITO_DOMAIN;
      return ok({
        region: pool.region,
        userPoolId: pool.userPoolId,
        deviceClientId: pool.userPoolClientId,
        ...(cognitoDomain ? { cognitoDomain: (await signInHost()) ?? cognitoDomain } : {}),
        ...(mobile ? { mobileClientId: mobile.userPoolClientId } : {}),
      });
    }

    // OAuth discovery for MCP clients: the protected resource metadata on the
    // CloudFront host, and the authorization server metadata on each issuer's
    // own hostname. See oauth-metadata.ts.
    if (method === "GET" && isOAuthMetadataPath(rawPath)) {
      const accountId = getAccountId(context.invokedFunctionArn);
      return await handleOAuthMetadata(rawPath, {
        throughCloudFront: carriesOriginHeader(event.headers ?? {}),
        host,
        issuerHostFor: (viewerHost) => issuerHostFor(viewerHost, host, liveConnectAddress),
        viewerBase: async () =>
          viewerBaseUrl(event.headers ?? {}, await loadCloudFrontSigningConfig()),
        connectableApps: async () => loadConnectableApps(await platformClient(accountId, toClose)),
      });
    }

    // The consent and connections pages, where a user grants an outside
    // client access and ends it. They issue credentials that leave the
    // deployment, so they answer only on the gateway's execute-api hostname
    // and on connect.<domain>, never on the shared CloudFront origin where app
    // script runs. A request carrying the CloudFront origin header came
    // through CloudFront and is refused, whatever the header's value and the
    // host. See origin-header.ts and connect-address.ts.
    if (isConnectPath(rawPath)) {
      if (carriesOriginHeader(event.headers ?? {})) return clientErr("Not found", 404);
      if (!isConnectRoute(method, rawPath)) return clientErr("Not found", 404);
      const place = await consentPlace(
        { host, method, rawPath, rawQuery: event.rawQueryString ?? "" },
        liveConnectAddress,
      );
      if (place.kind === "not-found") return clientErr("Not found", 404);
      if (place.kind === "forward") return place.answer;
      const cognitoDomain = process.env.STARKEEP_COGNITO_DOMAIN;
      if (place.kind === "unavailable") {
        return message({ cognitoDomain }, 503, "This page is unavailable right now. Try again.");
      }
      const signInPage = await signInPageFor(host, cognitoDomain);
      const accountId = getAccountId(context.invokedFunctionArn);
      return await handleConnectRoute(
        {
          method,
          rawPath,
          query: event.queryStringParameters ?? {},
          headers: Object.fromEntries(
            Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
          ),
          cookieHeader: signInCookieHeader(event),
          body: event.body
            ? event.isBase64Encoded
              ? Buffer.from(event.body, "base64").toString("utf8")
              : event.body
            : "",
        },
        {
          pool: connectorsPoolConfig(),
          cognitoDomain,
          ...(signInPage ? { signInPage } : {}),
          host,
          gatewayHost: place.gatewayHost,
          signingKey: loadDelegationSigningKey,
          db: () => platformClient(accountId, toClose),
          connectableApps: async () =>
            loadConnectableApps(await platformClient(accountId, toClose)),
          viewerHosts: async () => {
            const cfg = await loadCloudFrontSigningConfig();
            return [...(cfg.hosts ?? [cfg.domain])];
          },
          ...deciderFor(accountId, toClose),
          publicHost: async () => (await loadCloudFrontSigningConfig()).domain,
          forgetDelegation: (id) => {
            delegationRowCache.delete(id);
            jobRowCache.delete(id);
          },
        },
      );
    }

    // GET /auth/{start,callback,sign-out,signed-out} — the platform's sign-in
    // pages for cloud apps. Public: each one redirects to the managed login
    // page or back to an app, and sets or clears that app's session cookies.
    if (isSignInRoute(method, rawPath)) {
      return await handleSignInRoute(
        {
          method,
          rawPath,
          query: event.queryStringParameters ?? {},
          cookieHeader: signInCookieHeader(event),
        },
        {
          publicBaseUrl: async () =>
            viewerBaseUrl(event.headers ?? {}, await loadCloudFrontSigningConfig()),
          mainBaseUrl,
          ownAddress: async () =>
            ownAddressOfRequest(event.headers ?? {}, await loadCloudFrontSigningConfig()),
          isInstalled: isAppInstalled,
          admit: deciderFor(getAccountId(context.invokedFunctionArn), toClose).admit,
          signingKey: loadDelegationSigningKey,
          db: () => platformClient(getAccountId(context.invokedFunctionArn), toClose),
          signInHost,
        },
      );
    }

    // What a public link opens answers HEAD as GET, because a chat app may ask so.
    const reads = method === "GET" || method === "HEAD";

    // GET /public-shares/<linkToken>/items — a public share's items, for
    // anyone holding the link. The one anonymous data read; see
    // `public-shares.ts` and handlePublicShareItems below.
    if (reads) {
      const linkToken = publicItemsToken(rawPath);
      if (linkToken !== null) {
        return await handlePublicShareItems(
          linkToken,
          event.queryStringParameters?.["cursor"],
          getAccountId(context.invokedFunctionArn),
          toClose,
        );
      }
    }

    // GET /public-shares/<linkToken>/file/<name> — a record share's direct
    // link: a redirect to one signed file. Anonymous like the items page, and it reads
    // nothing from the request but the token; see handlePublicShareFile below.
    if (reads) {
      const linkToken = publicFileToken(rawPath);
      if (linkToken !== null) {
        return await handlePublicShareFile(
          linkToken,
          getAccountId(context.invokedFunctionArn),
          toClose,
        );
      }
    }

    // GET /public-shares/<linkToken>/preview — the picture that a chat shows
    // for the link. Anonymous like the items page; see `public-share-previews.ts`.
    if (reads) {
      const linkToken = publicPreviewToken(rawPath);
      if (linkToken !== null) {
        return await answerPublicPreview(event.headers ?? {}, async () => {
          const accountId = getAccountId(context.invokedFunctionArn);
          const opened = await openPublicShare(linkToken, accountId, toClose);
          return opened.ok ? opened.opened : null;
        });
      }
    }

    // GET /public-link-pages/apps/<appId>/p/<linkToken> — the page that a
    // public link opens, as CloudFront asks for it. Anonymous like the items
    // page; see `public-link-page.ts`.
    if (reads && isLinkPagePath(rawPath)) {
      const accountId = getAccountId(context.invokedFunctionArn);
      return await answerLinkPage(event.headers ?? {}, rawPath, {
        client: () => platformClient(accountId, toClose),
        open: async (linkToken) => {
          const opened = await openPublicShare(linkToken, accountId, toClose);
          return opened.ok ? opened.opened : null;
        },
        mainBaseUrl,
      });
    }

    // All other routes require /apps/{appId}/...
    const parsed = parseAppPath(rawPath);
    if (!parsed) return clientErr("Not found", 404);
    let { subPath } = parsed;
    // A sync client on another sync version is refused before any read or
    // write (SYNC-082). App routes carry no version and pass.
    const syncHeaders: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(event.headers ?? {})) {
      if (typeof value === "string") syncHeaders[key.toLowerCase()] = value;
    }
    const syncVersion = syncHeaders[SYNC_VERSION_HEADER.toLowerCase()];
    if (isSyncClientRequest(event.requestContext.http.method, subPath, syncVersion)) {
      const refusal = syncVersionRefusalFor(syncHeaders);
      if (refusal) return refusal;
    }
    // The channel the request acts on. Only the browser branch below changes
    // it: a browser's exchange on Drive's channel names the app's own mount,
    // where its session cookie lives, and the branch moves it to Drive's.
    let appId = parsed.appId;

    // /apps/<appId>/_starkeep/... belongs to the platform: the dispatcher
    // runs a job there by invoking the app's function directly. The gateway
    // routes the prefix here only so an app's catch-all never receives it.
    if (subPath === "/_starkeep" || subPath.startsWith("/_starkeep/")) {
      return clientErr("Not found", 404);
    }

    // HMAC verification gate. Every /apps/{appId}/* route (sync exchange,
    // /data/*, /files/*, /app-data/*, /health) is HMAC-signed by the caller;
    // signatures are checked against the per-app SecureString in SSM. Path-
    // trust without a signature would let any cross-app caller use another
    // app's role-power simply by changing the URL.
    const bodyBytes = event.body
      ? event.isBase64Encoded
        ? Buffer.from(event.body, "base64")
        : Buffer.from(event.body, "utf8")
      : Buffer.alloc(0);
    const normalizedHeaders: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(event.headers ?? {})) {
      if (typeof value === "string") normalizedHeaders[key.toLowerCase()] = value;
    }

    // Two callers. A *signed-in device* presents an ID token from the pool's
    // device client and nothing else; a *server* presents the HMAC and the
    // user's token. The device branch is taken on a token without an app
    // signature and never falls back to the HMAC path — a device whose token
    // is refused must be denied, not given a second chance at a shared secret
    // it should not have.
    const userTokenHeader = normalizedHeaders["x-starkeep-user-token"];

    // POST /apps/starkeep-drive/mobile/keys — a mobile app registers the
    // Keystore key it will sign requests with, attested to the app. Answered
    // before the gate, which needs a registered key to admit a mobile app.
    if (method === "POST" && subPath === MOBILE_KEYS_ROUTE) {
      if (appId !== DRIVE_APP_ID) return clientErr("Not found", 404);
      const pool = mobilePoolConfig();
      if (!pool) return clientErr("Mobile sign-in is not set up on this cloud", 503);
      const claims = userTokenHeader ? await verifyUserToken(userTokenHeader, pool) : null;
      if (!claims) return clientErr("Invalid or expired mobile token", 401);
      const accountId = getAccountId(context.invokedFunctionArn);
      const deps = { ssm: getSsmClient(), stackPrefix: process.env.STACK_PREFIX ?? "starkeep" };
      const proof: { key?: AttestedMobileKey } = {};
      const admission = await deciderFor(accountId, toClose).admit({
        personId: claims.sub,
        commonData: holdsCommonData(claims.groups),
        asks: "app",
        // Only the attestation says which app asks.
        app: async () => {
          let parsedBody: unknown;
          try {
            parsedBody = JSON.parse(bodyBytes.toString("utf8"));
          } catch {
            return { status: 400, message: "Body is not valid JSON" };
          }
          const result = await attestMobileKey(userTokenHeader!, parsedBody, {
            loadIdentities: () => loadMobileIdentities(accountId),
            revoked: async () => revokedSerialsOverride ?? (await revokedSerials()),
          });
          if (!result.ok) return result.refusal;
          proof.key = result.key;
          return result.key.appId;
        },
      });
      if (!admission.ok) return clientErr(admission.message, admission.status, admission.code);
      const result = await storeMobileKey(admission.scope, proof.key!, deps);
      return result.ok
        ? ok({ keyId: result.keyId, appId: result.appId })
        : clientErr(result.message, result.status);
    }

    // Three callers. A *mobile app* presents a mobile-apps token and a
    // signature by its attested key; a *signed-in desktop* presents a device
    // token and nothing else; a *server* presents the HMAC and the user's
    // token. A request naming a key takes the mobile branch and never falls
    // back: a mobile app whose key is refused must not get a second chance on
    // another branch.
    const mobileKeyId = normalizedHeaders["x-starkeep-key-id"];
    // A browser's offline copy (STA-95): a browser key, with the member's
    // session cookie. Taken after the mobile branch and never falls back.
    const browserKeyId = normalizedHeaders["x-starkeep-browser-key-id"];
    // An outside client's delegation, carried by the app's own server beside
    // the app's signature. Taken before every other branch and never falls
    // back: a refused delegation must not get a second chance as a device or
    // as the app's own session.
    const delegationToken = normalizedHeaders["x-starkeep-delegation"];
    const signedInDevice =
      !mobileKeyId &&
      browserKeyId === undefined &&
      !!userTokenHeader &&
      !normalizedHeaders["x-starkeep-app-sig"];
    /**
     * The device that signed the request with a key of one app: a phone's app or
     * a browser copy. The grants of the key's app apply, `scope.appId`, also on
     * Drive's channel.
     */
    let keyHolder: "phone" | "browser" | null = null;
    /**
     * When the credential the request presented ends, epoch seconds, on the
     * device, mobile and browser branches. A notice ticket never outlives it.
     */
    let credentialExp: number | null = null;
    /**
     * What the branch proved. Each branch below sets it or answers its own
     * refusal, and leaves common data and the account's apps to the one
     * admission after the chain. Null only for the app-scoped health check,
     * which needs no token.
     */
    let proven: ({ readonly caller: Caller } & Partial<Proven>) | null = null;
    /**
     * True only on the server branch with a verified user: the app's own
     * server, acting for its signed-in user. The job routes answer no other
     * caller, so no device, mobile key or delegation (a job run included)
     * starts or lists a job.
     */
    let serverForUser = false;
    // Whether the app's own server code marked the request (APP_SERVER_HEADER).
    let fromAppServer = false;
    /** The confirmed email address of the person on the server branch. */
    let confirmedEmail: string | null = null;
    /** True on the delegated branch for a scheduled job's run. */
    let jobRun = false;
    if (delegationToken !== undefined) {
      const proof = await verifyDelegation({
        token: delegationToken,
        appId,
        method,
        subPath,
        headers: normalizedHeaders,
        body: bodyBytes,
        accountId: getAccountId(context.invokedFunctionArn),
        toClose,
      });
      if ("status" in proof) return clientErr(proof.message, proof.status, proof.code);
      proven = proof;
      jobRun = proof.channel === "job";
    } else if (mobileKeyId) {
      // A mobile app. The token says who; the attested key says which app,
      // and the app's manifest grants then bound what the request may do.
      //
      // Two channels: Drive's, where the phone syncs common records as a
      // desktop does but scoped to the app's types, and the attested app's
      // own, where it syncs that app's private rows under the app's role.
      // Every other app's channel is refused once the key names its app.
      const pool = mobilePoolConfig();
      if (!pool) return clientErr("Mobile sign-in is not set up on this cloud", 401);
      const claims = userTokenHeader ? await verifyUserToken(userTokenHeader, pool) : null;
      if (!claims) return clientErr("Invalid or expired mobile token", 401);
      const record = await loadMobileKey(mobileKeyId, {
        ssm: getSsmClient(),
        stackPrefix: process.env.STACK_PREFIX ?? "starkeep",
      });
      if (!record || record.userId !== claims.sub) {
        return clientErr("Unknown key for this user", 401);
      }
      if (appId !== DRIVE_APP_ID && appId !== record.appId) {
        return clientErr(
          `A mobile app syncs through the Drive channel and ${record.appId}'s own only`,
          403,
        );
      }
      const tsMs = Number(normalizedHeaders["x-starkeep-app-ts"]);
      if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > APP_SIG_MAX_SKEW_MS) {
        return clientErr("Stale or invalid signature timestamp", 401);
      }
      const signature = normalizedHeaders["x-starkeep-key-sig"];
      if (
        !signature ||
        !verifyMobileSignature(record, {
          appId,
          method,
          subPath,
          timestampMs: tsMs,
          body: bodyBytes,
          signature,
        })
      ) {
        return clientErr("Invalid key signature", 401);
      }
      if (!deviceMayCall(method, subPath)) {
        return clientErr(`A mobile app may not call ${method} ${subPath}`, 403);
      }
      // A key may sync on Drive's channel too, but it publishes only as the
      // app that attested it.
      if (isPublicSharesPath(subPath) && appId !== record.appId) {
        return clientErr(`A mobile app manages ${record.appId}'s public links only`, 403);
      }
      const writeRefusal = deviceWriteRefusal(method, subPath, bodyBytes);
      if (writeRefusal) return clientErr(writeRefusal, 403);
      if (appId !== DRIVE_APP_ID) {
        const appChannelRefusal = appChannelPushRefusal(method, subPath, bodyBytes);
        if (appChannelRefusal) return clientErr(appChannelRefusal, 403);
      }
      // The attested app on either channel: on Drive's channel too, the phone
      // reads and writes common data as that app.
      proven = {
        caller: {
          personId: claims.sub,
          commonData: holdsCommonData(claims.groups),
          asks: asksFor(appId, subPath),
          app: record.appId,
        },
      };
      credentialExp = claims.exp;
      keyHolder = "phone";
    } else if (browserKeyId !== undefined) {
      // A browser's offline copy of an app (STA-95). The session cookie says
      // who; the registered key says which app, and the app's manifest grants
      // then bound what the exchange may do.
      //
      // The request names the app's own mount, because the browser sends the
      // app's cookie only there: on the shared address the cookie lives at
      // `/apps/<appId>`. `X-Starkeep-Sync-Channel: starkeep-drive` moves the
      // exchange to Drive's channel, scoped to the app's types as for a phone;
      // without it the exchange runs on the app's own channel. The signature
      // names the channel, so a signed request cannot be moved to the other.
      const proof = await verifyBrowserKey({
        keyId: browserKeyId,
        pathAppId: appId,
        method,
        subPath,
        headers: normalizedHeaders,
        cookieHeader: signInCookieHeader(event),
        body: bodyBytes,
        accountId: getAccountId(context.invokedFunctionArn),
        toClose,
      });
      if ("status" in proof) return clientErr(proof.message, proof.status, proof.code);
      proven = proof;
      credentialExp = proof.exp;
      keyHolder = "browser";
      appId = proof.channel;
    } else if (signedInDevice) {
      // A signed-in desktop or phone: an ID token alone, with no app signature.
      //
      // What makes a bare token safe here is its `aud`. Only the pool's device
      // client is accepted. Cloud app Lambdas hold users' tokens from the
      // admin client, and app code is untrusted, so a token they forward
      // without their own HMAC must not act as Drive — the verifier below
      // refuses any token another client issued. The identity pool does not
      // trust the device client either, so the same token reaches no AWS role.
      const devicePool = devicePoolConfig();
      if (!devicePool) {
        return clientErr("Device sign-in is not set up on this cloud", 401);
      }
      const claims = await verifyUserToken(userTokenHeader!, devicePool);
      if (!claims) {
        return clientErr("Invalid or expired device token", 401);
      }
      // A device acts only as an installed app, so a typo'd or uninstalled
      // appId is rejected before any role assumption.
      const channelRefusal = await deviceChannelRefusal(claims, appId);
      if (channelRefusal) return clientErr(channelRefusal, 401);
      // One device client serves desktops and phones alike, so a signed-in
      // device holds the desktop's scope: Drive and every cloud-installed app,
      // through the sync routes alone.
      if (!deviceMayCall(method, subPath)) {
        return clientErr(`A signed-in device may not call ${method} ${subPath}`, 403);
      }
      const writeRefusal = deviceWriteRefusal(method, subPath, bodyBytes);
      if (writeRefusal) return clientErr(writeRefusal, 403);
      // The 15-minute ID token carries the groups, so removing a user from the
      // data group stops their devices within one token lifetime, with no
      // lookup here.
      proven = {
        caller: {
          personId: claims.sub,
          commonData: holdsCommonData(claims.groups),
          // A computer keeps a copy of the whole library, so it has no use
          // without common data, whatever the request names.
          asks: "common-data",
          app: appId,
        },
      };
      credentialExp = claims.exp;
    } else {
      const hmacSecret = await loadAppHmacSecret(appId);
      if (!hmacSecret) {
        return clientErr(`Unknown app: ${appId}`, 401);
      }
      const hmacCheck = await checkAppHmac(
        appId,
        method,
        subPath,
        normalizedHeaders,
        bodyBytes,
        hmacSecret,
      );
      if (!hmacCheck.ok) {
        // Say which call was refused, and over what. A bare 401 on the auth
        // path is the same shape whether the secret drifted, the path the
        // client signed differs from the one the gateway delivered, or the
        // body was re-serialized in between — and telling those apart from
        // outside costs an afternoon. Everything here is already known to the
        // caller; the secret and the signature are not logged.
        console.warn(
          `[auth] app HMAC rejected: ${hmacCheck.message} ` +
            `appId=${appId} method=${method} subPath=${subPath} ` +
            `bodyBytes=${bodyBytes.length} ` +
            `tsSkewMs=${Date.now() - Number(normalizedHeaders["x-starkeep-app-ts"])}`,
        );
        return clientErr(hmacCheck.message, hmacCheck.status);
      }

      // The HMAC says which app is calling. This says a real person is behind
      // it.
      //
      // The app alone decides *authorization*: its grants say what the request
      // may touch, and nothing here changes that. The user's token is what
      // verifies that the app conducts the business it was handed. Without it,
      // an unauthenticated browser could drive an app's credential straight
      // through this gate.
      //
      // There is no exemption. Every caller already holds a token: cloud app
      // compute mints an ID token from the session cookie, and a signed-in
      // device presents its own on the branch above. Nothing an app puts in its
      // own manifest opts out.
      //
      // /health is not a data path, so it stays reachable — a liveness check
      // that requires a signed-in user cannot tell "down" from "signed out".
      if (!(method === "GET" && subPath === "/health")) {
        const userToken = normalizedHeaders["x-starkeep-user-token"];
        if (!userToken) {
          return clientErr("Missing X-Starkeep-User-Token", 401);
        }
        const poolCfg = userPoolConfig();
        if (!poolCfg) {
          // Refusing beats admitting: a deployment with no pool configured
          // cannot verify anyone, and treating that as "allow" would turn a
          // misconfiguration into an open data plane.
          console.error("[api-handler] no user pool configured — cannot verify end user");
          return clientErr("End-user verification unavailable", 503);
        }
        const claims = await verifyUserToken(userToken, poolCfg);
        if (!claims) {
          return clientErr("Invalid or expired end-user token", 401);
        }
        // Only this door opens a view of another person's library (STA-461) and
        // the entries that all users of the app, or of a group, keep together
        // (STA-463, STA-625).
        const view = viewAddress(subPath);
        const sharedData = sharedDataOf(subPath);
        proven = {
          caller: {
            personId: claims.sub,
            commonData: holdsCommonData(claims.groups),
            asks: asksFor(appId, subPath),
            app: appId,
            // Only this door knows the groups of the person who acts now.
            admin: claims.groups.includes(ADMINS_GROUP),
            ...(view ? { reaches: { kind: "view", id: view.viewId } } : {}),
            ...(sharedData === null ? {} : { reaches: sharedData }),
          },
        };
        serverForUser = true;
        fromAppServer = hmacCheck.appServer;
        confirmedEmail = claims.confirmedEmail ?? null;
      }
    }

    const accountId = getAccountId(context.invokedFunctionArn);

    // The one decision about the person, for every branch above (STA-460).
    // Below this line, a route reaches a person's data only through `scope`.
    let scope: RequestScope | null = null;
    if (proven) {
      const { caller, openClient, onAdmitted } = proven;
      const admission = openClient
        ? // A refusal ends a browser's copy of shared entries with its waiting changes.
          await admit(caller, openClient, { confirmRefusal: keyHolder === "browser" })
        : await askAsPlatform(accountId, toClose, (open) => admit(caller, open));
      if (!admission.ok) return clientErr(admission.message, admission.status, admission.code);
      scope = admission.scope;
      await onAdmitted?.();
    }

    /** The scope for everything that belongs to the person's own library alone. */
    const own: OwnScope | null = scope?.reaches === "own" ? scope : null;
    const viewed = scope?.reaches === "view" ? scope : null;
    let viewedRows: AppRowsRead | null = null;
    // The one way of a view into the routes below (STA-461). A view knows a closed
    // list of reads. A read of records goes on as a plain request that comes from
    // this list, never from the request.
    if (viewed) {
      throughView = true;
      const address = viewAddress(subPath);
      let read: ReturnType<typeof viewRead> = null;
      try {
        read =
          address &&
          viewRead(
            {
              method,
              path: address.path,
              query: event.queryStringParameters ?? {},
              body: bodyBytes.toString("utf8"),
            },
            viewed,
          );
      } catch (err) {
        if (err instanceof ApiError) return clientErr(err.message, err.statusCode);
        throw err;
      }
      if (!read) return clientErr("Not found", 404);
      if (read.kind === "app-rows") {
        viewedRows = read;
      } else {
        const plain = plainRequestOf(read);
        method = plain.method;
        subPath = plain.subPath;
        event = withPlainRequest(event, plain);
      }
    }

    // The flat `order` spelling still parses on every route that reads
    // `order`, and is answered with a `Deprecation` header (STA-101).
    Object.assign(
      extraHeaders,
      flatOrderDeprecation(event.queryStringParameters?.["order"], appId) ?? {},
    );

    // /apps/{appId}/app-data/sets/... — the entries that all users of the app
    // keep together (STA-463), and those of groups (STA-625). Every such request
    // ends here, before the code for a person's own data opens a connection, a
    // file session or a notice.
    if (scope?.reaches === "set" || scope?.reaches === "group" || scope?.reaches === "groups") {
      const set = scope;
      return await answerSharedDataRequest(
        set,
        {
          method,
          subPath,
          query: event.queryStringParameters ?? {},
          body: bodyBytes.toString("utf8"),
          appServer: fromAppServer,
        },
        {
          openApp: async () => {
            const conn = makeConnection(appId, await getAppCreds(appId, accountId, SHARED_ROWS));
            const client = await conn.clientFactory.createClient({
              hostname: conn.auroraEndpoint,
              region: conn.region,
            });
            toClose.push(() => client.end());
            return client;
          },
          openPlatform: () => platformClient(accountId, toClose),
          clock: makeSetClock,
          openFiles: (files) => openSharedFiles(files, accountId),
          openLeftovers: async () => makeStorage(await getAppCreds(appId, accountId, LEFTOVERS)),
        },
      );
    }

    // GET /apps/starkeep-drive/deployment/settings — the deployment's
    // settings document, for every node and the phone. Answered before any
    // app role is assumed, because the document lives in SSM under this
    // Lambda's own grant and touches no user's data. Drive only: Drive is the
    // channel every node holds.
    if (method === "GET" && subPath === DEPLOYMENT_SETTINGS_ROUTE) {
      if (appId !== DRIVE_APP_ID) return clientErr("Not found", 404);
      try {
        // The notice block comes from the deployed infrastructure, never from
        // the operator's settings document, so a settings save cannot remove
        // it (STA-353). A cloud that cannot send notices offers none.
        const push = pushConfig();
        return ok({
          settings: (await readDeploymentSettingsParameter()) ?? null,
          ...(push ? { push: pushSettings(push) } : {}),
        });
      } catch (err) {
        console.error("[settings] reading the deployment's settings failed:", err);
        return clientErr("The deployment's settings are unreadable", 503);
      }
    }

    // POST /apps/{appId}/push/ticket — a device's notice ticket (STA-353).
    // Answered after the admission, which refuses a ticket exactly as it refuses
    // an exchange, and before any app role is assumed: the route reads only SSM
    // and the environment.
    //
    // - A computer names the channels it syncs; the ticket keeps those the
    //   device branch's per-channel checks admit (ACCESS-275, ACCESS-411).
    // - A phone app's ticket names Drive's channel and the attested app's,
    //   while the cloud still holds the app (ACCESS-412, ACCESS-421).
    // - A browser copy's ticket names Drive's channel and the key's app
    //   (ACCESS-413).
    // - A ticket of an account without common data leaves Drive's channel out,
    //   because its notices tell when common data changed (ACCESS-531).
    //
    // A cloud that sends no notices answers 404, so a device falls back to its
    // timer.
    if (method === "POST" && subPath === PUSH_TICKET_ROUTE) {
      const push = pushConfig();
      if (!push) return clientErr("Not found", 404);
      if (credentialExp === null || own === null || proven === null) {
        return clientErr("Notice tickets are for devices", 403);
      }
      const subject = { sub: own.personId };
      const driveChannel = own.commonData ? [DRIVE_APP_ID] : [];
      let channels: string[];
      try {
        if (keyHolder === "phone") {
          channels = [...driveChannel];
          if (
            own.appId !== DRIVE_APP_ID &&
            (await deviceChannelRefusal(subject, own.appId)) === null
          ) {
            channels.push(own.appId);
          }
        } else if (keyHolder === "browser") {
          channels = [...new Set([...driveChannel, own.appId])];
        } else {
          const requested = requestedChannels(bodyBytes);
          if (requested === null) {
            return clientErr(
              'The body names the channels to listen to as { "channels": [...] }',
              400,
            );
          }
          // The first 49 requested channels by the computer's order, so a
          // body that names thousands of ids costs at most 49 checks.
          channels = [];
          for (const channel of requested.slice(0, MAX_TICKET_CHANNELS)) {
            if ((await deviceChannelRefusal(subject, channel)) !== null) continue;
            // An app that the member may not use is left out, as its exchange
            // is refused.
            const { caller } = proven;
            const decision = await deciderFor(accountId, toClose).decide(
              { ...caller, app: channel, reaches: { kind: "own" } },
              { waitMs: ACCOUNT_APPS_WAIT_MS },
            );
            if (decision.ok) channels.push(channel);
            // The answer that a phone app and a browser copy get above. A device
            // keeps the notice connection it has, and asks again.
            else if (decision.reason === "unavailable") {
              return clientErr(ACCOUNT_APPS_UNAVAILABLE_MESSAGE, 503, ACCOUNT_APPS_UNAVAILABLE);
            }
          }
        }
      } catch (err) {
        if (!isThrottled(err)) throw err;
        console.warn("[push-ticket] the channel check was throttled:", err);
        const busy = clientErr("The cloud is busy; ask again shortly", 503);
        return { ...busy, headers: { ...busy.headers, "Retry-After": "5" } };
      }
      const outcome = issueTicket(push, {
        scope: own,
        channels,
        credentialExp,
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      return outcome.ok ? ok(outcome.answer) : clientErr(outcome.message, outcome.status);
    }

    // GET /apps/{appId}/health — app-scoped health check. It reads no one's
    // data, so it runs before the user is required, on a session that names
    // no user.
    if (method === "GET" && subPath === "/health") {
      return ok(await checkAppHealth(appId, await getAppCreds(appId, accountId, null)));
    }

    // Every route past the health check reads or writes one user's data. Every
    // branch but the health check's proved a caller, so a null here is a gate
    // that let a tokenless request through, and the request is refused.
    if (scope === null) return clientErr("This request names no user", 401);
    // Some routes check no file type, such as the ones that end a label or list
    // the public links, so empty grants alone would not stop them.
    if (!scope.commonData && leadsToCommonData(appId, subPath)) {
      return clientErr(NO_COMMON_DATA_MESSAGE, 403, NO_COMMON_DATA);
    }
    // GET /apps/{appId}/jobs and POST /apps/{appId}/jobs/{name}/run — the
    // app's scheduled jobs for this user. They read and write the platform's
    // enrollment table, not the user's data, so they run before any app role
    // is assumed. See job-routes.ts.
    const jobRoute = own && jobRouteOf(method, subPath);
    if (jobRoute) {
      if (!serverForUser) {
        return clientErr("Only the app's own server, for its signed-in user, reaches jobs", 403);
      }
      const answer = await handleJobRoute(jobRoute, own, {
        db: () => platformClient(accountId, toClose),
        gatewayHost: host,
        startManualRun,
      });
      return answer.status < 400
        ? ok(answer.body, answer.status)
        : {
            statusCode: answer.status,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(answer.body),
          };
    }

    // POST /apps/{appId}/browser/keys — the app's server registers the key a
    // browser's offline copy of the app will sign its exchanges with, for the
    // signed-in member (STA-95). The row lives in the platform's table, so the
    // route runs before any app role is assumed. See browser-keys.ts.
    if (own && method === "POST" && subPath === BROWSER_KEYS_ROUTE) {
      if (!serverForUser) {
        return clientErr("Only the app's own server, for its signed-in user, registers a key", 403);
      }
      if (appId === DRIVE_APP_ID) return clientErr("Not found", 404);
      const platform = await platformClient(accountId, toClose);
      // Only an app whose installed manifest asks for an offline copy gets a
      // browser key, so the consent dialog's offline line holds (ACCESS-258).
      if (!(await keepsOfflineCopy(platform, appId))) {
        return clientErr("This app keeps no offline copy", 403);
      }
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(bodyBytes.toString("utf8"));
      } catch {
        return clientErr("Body is not valid JSON", 400);
      }
      const result = await registerBrowserKey(platform, own, {
        body: parsedBody,
        nowMs: Date.now(),
      });
      return result.ok ? ok({ keyId: result.keyId }) : clientErr(result.message, result.status);
    }

    // /apps/{appId}/vault and /apps/{appId}/vault/{name} — the user's
    // credential vault for this app. The vault lives in SSM under this
    // function's own grant and touches no data-plane table, so it runs before
    // any app role is assumed. See vault-routes.ts for who may call what.
    const vaultRoute = own && vaultRouteOf(method, subPath);
    if (vaultRoute) {
      const answer = await handleVaultRoute(
        vaultRoute,
        serverForUser ? "user" : jobRun ? "job" : "other",
        own,
        { ssm: getSsmClient(), stackPrefix: process.env.STACK_PREFIX ?? "starkeep" },
        bodyBytes,
      );
      if (answer.status === 204) return { statusCode: 204, body: "" };
      return {
        statusCode: answer.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        body: JSON.stringify(answer.body),
      };
    }

    // /apps/{appId}/data/library-views — the views that the person gave and
    // received, for this app. They live in a table of the platform, so the four
    // requests run before any app role is assumed. See library-view-routes.ts.
    const viewsRoute = own && libraryViewRouteOf(method, subPath);
    if (viewsRoute) {
      // No device, program or job acts for the person here.
      if (!serverForUser) return clientErr("Not found", 404);
      const answer = await answerLibraryViewRoute(
        viewsRoute,
        { scope: own, address: confirmedEmail },
        bodyBytes,
        await platformClient(accountId, toClose),
      );
      return {
        statusCode: answer.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        body: JSON.stringify(answer.body),
      };
    }

    const library: OwnScope | ViewScope = scope;
    const subject: BrokerSubject = {
      appId,
      libraryId: scope.libraryId,
      commonData: scope.commonData,
      reaches: scope.reaches,
    };
    const creds = await getAppCreds(appId, accountId, subject);

    // Every database read and write below is this user's alone: the adapter,
    // the app-syncable source and the byte watermark all compile through a
    // compiler scoped to the subject's user.
    const { db, storage, clientFactory, auroraEndpoint, region } = makeAdapters(
      appId,
      creds,
      subject.libraryId,
    );
    // Storage as Starkeep Drive, for the platform's own acts on common-data blobs —
    // archiving. Built only when an event needs it, and reused within the
    // request.
    let platformStoragePromise: Promise<ObjectStorageAdapter> | null = null;
    const platformStorage = (): Promise<ObjectStorageAdapter> =>
      appId === DRIVE_APP_ID
        ? Promise.resolve(storage)
        : (platformStoragePromise ??= getAppCreds(DRIVE_APP_ID, accountId, subject).then(
            makeStorage,
          ));

    await db.init();
    toClose.push(() => db.close());

    // Whether a common-data file has reached S3, for the lazy reads that sign one.
    // Reads Drive's bytes watermark on first use, over this request's own
    // connection; see `byte-presence.ts`.
    const presence = createBytePresence({
      loadWatermarks: () => db.byteCoverageStore(DRIVE_APP_ID).load(),
      has: (key) => storage.has(key),
      cache: presentKeyCache,
    });

    // Per-type read/write enforcement on common_data.records. DSQL has no RLS and
    // the table is shared across every type, so we load the caller app's
    // grants once per request and gate both the records and sync paths below.
    // Also seed the cloud HLC clock from the highest cloud-stamped timestamp
    // visible on this request — same connection, one extra query.
    //
    // The client is request-scoped, not scoped to these two loads: the label
    // paths below (`/data/label-keys`, and `loadDeclaredLabelKeys` on the
    // write path) query it too. Closing it here would leave every one of
    // those querying a closed client — "Client was closed and is not
    // queryable", a 500 on the whole cloud label plane, invisible to suites
    // whose fake client keeps answering after `end()`.
    const grantClient = await clientFactory.createClient({ hostname: auroraEndpoint, region });
    toClose.push(() => grantClient.end());
    // A mobile app acts with its own app's grants, never Drive's: every route
    // below checks types and categories against these, so the app reaches
    // only what its manifest declared. Its mobile app must still be
    // installed; removing it stops its keys at once, on either channel.
    if (keyHolder === "phone" && !(await mobileAppRegistered(grantClient, scope.appId))) {
      return clientErr(`${scope.appId}'s mobile app is no longer registered`, 403);
    }
    // A browser key likewise acts with its own app's grants on either channel.
    const keyAppId = keyHolder ? scope.appId : null;
    const grants: AccessGrants = await loadAccessGrants(grantClient, scope);
    const clock: HLCClock = await makeCloudClock(grantClient, subject.libraryId);
    // A successful write through `/data/*` or `/app-data/*` sends one rows
    // notice for its channel, on every branch, a scheduled job's run on the
    // delegated branch included. `handler` settles it by the answer.
    const writeChannel = own && writeNoticeChannel(method, subPath, appId);
    if (writeChannel) notices.expectWrite(subject.libraryId, writeChannel, () => clock.now());

    // The deployment's settings, read by the request that needs them through
    // the minute-long parameter cache above, so a change made in admin-web
    // reaches a stamp within a minute.
    //
    // Two kinds of request need the value. A request that stamps an original
    // needs it because a stamp is permanent, so a stamp from a stale value stays
    // wrong; it reads for the refresh and ignores the window. The reap route
    // needs the window itself, which no stamp records and nothing corrects
    // afterwards. Every other use judges originals the cloud has already
    // stamped, or names advisory resolutions, which no stamp records either.
    //
    // Memoized, so a request that does both reads once.
    let librarySettingsRead: Promise<RetentionWindow> | null = null;
    const readLibrarySettings = (): Promise<RetentionWindow> =>
      (librarySettingsRead ??= cloudLibrarySettings.acquireRetentionWindow().then((window) => {
        // A stamping path keeps the last value and carries on, so the reason
        // is logged here rather than left to the one caller that acts on it.
        if (!window.known) {
          console.warn(
            "[settings] the library's settings are unreadable:",
            window.problems.join("; "),
          );
        }
        return window;
      }));

    const query = event.queryStringParameters ?? {};
    // Lazy per-request app-syncable source: needed by both /sync/exchange (the
    // per-app channel, not Drive) and /app-data/*. Build at most once; both
    // call sites share the same DSQL connection. The source's pg client gets
    // closed via toClose in the finally below.
    let appSyncableSource: Awaited<ReturnType<typeof buildAppSyncableSource>> | null = null;
    async function getAppSyncableSource() {
      if (!appSyncableSource) {
        appSyncableSource = await buildAppSyncableSource(
          clientFactory,
          auroraEndpoint,
          region,
          library,
          toClose,
        );
      }
      return appSyncableSource;
    }

    // Lazy per-request app-specific view used by /app-data/*. Mirrors the
    // local-data-server's appSpecificFactory wiring (apps/local-data-server/
    // server.ts:429-439) — same common-data-api factory, DSQL applier instead
    // of SQLite, S3 storage instead of local.
    //
    // We deliberately do NOT pass buildFileUrl: the factory's fileUrl() is
    // synchronous, but S3 presigning is async, so the GET /app-data/files
    // route below calls storage.getSignedUrl directly after the manifest gate.
    let appSpecificView: AppSpecificOperations | null | undefined;
    async function getAppSpecificView(): Promise<AppSpecificOperations | null> {
      if (appSpecificView !== undefined) return appSpecificView;
      const source = await getAppSyncableSource();
      const factory = createAppSpecificFactory({
        namespace: source.namespaces,
        applier: source.applier,
        fileStorage: storage,
        clock,
        userId: () => subject.libraryId,
      });
      appSpecificView = factory({ subjectType: "app", subjectId: appId });
      return appSpecificView;
    }

    // GET /apps/{appId}/data/library-views/<id>/app-rows/<table> — the rows of the
    // app that a view shows. The app's own routes under `/app-data/` stay shut.
    if (viewed && viewedRows) {
      const rows = await getAppSpecificView();
      if (!rows) return clientErr("Not found", 404);
      const shows = async (recordId: string) => {
        const record = await db.get(recordId as StarkeepId);
        return (
          record !== null &&
          !record.deletedAt &&
          record.parentId === null &&
          canRead(grants, record.type)
        );
      };
      try {
        return ok(await readViewRows(viewedRows, rows, shows));
      } catch (err) {
        const status = clientErrorStatus(err);
        if (status === null) throw err;
        return clientErr((err as Error).message, status);
      }
    }

    // Clamp a requested presigned-URL TTL (seconds) to the remaining STS
    // session lifetime minus a 30s safety buffer. Presigned URLs signed with
    // session credentials stop working when the session expires — capping
    // expiresIn here ensures the URL never outlives the credentials.
    function clampPresignExpiresIn(requested: number): number {
      const remainingSec = Math.floor((creds.expiresAt - Date.now()) / 1000) - 30;
      return Math.max(1, Math.min(requested, remainingSec));
    }

    // GET /apps/{appId}/data/types
    //
    // One `GROUP BY type` rather than a page counted in JavaScript, whose total
    // could never exceed the page's limit: a larger library would report too
    // few records, and silently so.
    //
    // The grant is a query predicate here: `type IN (…)` rides into the
    // aggregate exactly as it rides into a page of records.
    if (method === "GET" && subPath === "/data/types") {
      if (!grants.allAccess && grants.readableTypes.size === 0) return ok({ types: [], total: 0 });
      const filters: Filter[] = [{ field: "deletedAt", operator: "isNull" }];
      // Drive (allAccess) scans every type; others are constrained to their
      // readable extensions.
      if (!grants.allAccess) {
        filters.unshift({ field: "type", operator: "in", value: [...grants.readableTypes] });
      }
      const counts = await db.countRecordsByType({ filters });
      const types = counts.map((row) => ({ record_type: row.type, count: row.count }));
      return ok({ types, total: counts.reduce((sum, row) => sum + row.count, 0) });
    }

    // GET /apps/{appId}/data/access — the calling app's installed grants and
    // declared label keys, as every route below enforces them (STA-95). The
    // app's session probe passes them to a browser's offline copy, which
    // checks its common-record writes against them before it queues one. Like
    // `/data/label-keys`, the answer is the app's schema, not user data.
    if (method === "GET" && subPath === APP_ACCESS_ROUTE) {
      return ok(appAccessAnswer(grants, await loadDeclaredLabelKeys(grantClient, scope.appId)));
    }

    /** One page of records as the cloud sends them, with what `plan` adds to each. */
    async function renderRecords(records: DataRecord[], plan: RecordHydration) {
      const metadataById = plan.includeMetadata
        ? await loadMetadataForPage(db, grants, records)
        : null;
      const everyLabel = plan.includeLabels
        ? await loadLabelsForPage(db, records, plan.labelApps)
        : null;
      const labelsById = viewed && everyLabel ? labelsOfView(everyLabel, viewed) : everyLabel;
      // Presence is checked only on the lazy renditions batch, which asks for
      // stand-in URLs over the tiles near the viewport. The bulk library list
      // asks for up to 500 records and signs nothing, so it checks nothing.
      const lazy = plan.includeStandInUrls ? presence : undefined;
      const candidatesById = plan.variant
        ? await signCandidatesForPage(
            subject,
            grants,
            await loadVariantCandidatesForPage(db, records, plan.variant.label, (type) =>
              canRead(grants, type),
            ),
            lazy,
          )
        : null;
      const availabilityById = await loadAvailabilityForPage(db, records, lazy);
      const standInsById = await standInSummariesForPage(
        db,
        subject,
        grants,
        records,
        plan.includeStandInUrls,
        lazy,
      );
      return records.map((r) =>
        recordToResponse(
          r,
          metadataById ? (metadataById.get(r.id) ?? null) : undefined,
          labelsById ? (labelsById.get(r.id) ?? []) : undefined,
          availabilityById.get(r.id) ?? DEFAULT_AVAILABILITY,
          candidatesById ? (candidatesById.get(r.id) ?? []) : undefined,
          standInsById.get(r.id),
        ),
      );
    }

    // GET /apps/{appId}/data/records — the query grammar over common_data.records,
    // plus the access paths and the hydration that are not grammar.
    //
    //   where={"type":"image/jpeg"}&order=captured_at.desc&limit=50
    //   &page_token=<token>&include=metadata,labels
    //   &label=<appId>/<key>&labelValue=<v>&notLabel=<appId>/<key>
    //
    // `planRecordQuery` parses all of it, and the local server calls the same
    // function, so the two servers cannot drift on what a parameter means.
    // What stays here is the transport, the hydration and the cloud's own
    // answers — availability read from S3, and signed URLs.
    if (method === "GET" && subPath === "/data/records") {
      let plan: RecordQueryPlan;
      try {
        assertRecordParams(Object.keys(query));
        plan = planRecordQuery(grants, (name) => query[name], {
          // 50 rather than the grammar's 30: callers that send no `limit`
          // rely on this handler's own page size.
          defaultLimit: 50,
        });
      } catch (err) {
        const status =
          err instanceof ApiError
            ? err.statusCode
            : (err as { status?: number }).status === 400
              ? 400
              : null;
        if (status === null) throw err;
        return clientErr(err instanceof Error ? err.message : String(err), status);
      }

      if (plan.mode === "aggregate") {
        // An aggregate over the readable library, compiled by the same builder
        // the metadata and label routes use. `empty` short-circuits it:
        // `type IN ()` is not a predicate either engine will compile.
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

      // The reverse-label query is its own access path, over its own table and
      // in its own order; hydration and rendering below are shared.
      if (plan.labelPath) {
        // The reverse index, read through the query grammar: the plan carries
        // the parsed query and the grant as the server's own predicate, so
        // unreadable rows are never materialized and the page comes back full.
        // Its page token is the grammar's, cut over `(value, record_id)` — the
        // index's residual order.
        const found = labelPageFrom(
          await db.queryCommonData(LABEL_QUERY_TARGET, plan.labelPath.query, {
            serverWhere: plan.labelPath.serverWhere,
          }),
        );

        // Restore the index's order: `query` returns id-ascending, which is
        // not the (value, record_id) order the cursor is keyed on.
        const ids = found.labels.map((l) => l.recordId);
        const byId = new Map<string, DataRecord>();
        if (ids.length > 0) {
          const fetched = await db.query({
            filters: [
              { field: "id", operator: "in", value: ids },
              { field: "deletedAt", operator: "isNull" },
            ],
            // Combinable with the label filter: "which rendition of *this*
            // record" is one query, not a label scan followed by a client-side
            // parent check.
            where: plan.query.where,
            limit: ids.length,
            ...(plan.query.excludeLabel ? { excludeLabel: plan.query.excludeLabel } : {}),
          });
          for (const r of fetched.records) byId.set(r.id, r);
        }
        // A label whose record is gone (a delete that raced sync) drops out
        // here — the one thing that can still short a page, and the reason
        // the contract is "page until nextCursor is null". `parentId` and
        // `notLabel` short a page the same way when combined with `label`,
        // for the same reason and with the same remedy.
        const labelled = ids
          .map((id) => byId.get(id))
          .filter((r): r is DataRecord => r !== undefined);

        return ok({
          records: await renderRecords(labelled, plan),
          hasMore: found.hasMore,
          nextCursor: found.nextCursor,
        });
      }

      // The adapter's own page, cursor and all. A bare-id cursor cut off the
      // last row here would be correct for exactly one ordering — `id asc` —
      // and silently wrong for every other: a page ordered by capture time and
      // continued with `id > <cursor>` is an arbitrary subset rather than a
      // continuation.
      const result = await db.query(plan.query);
      return ok({
        records: await renderRecords(result.records, plan),
        hasMore: result.hasMore,
        nextCursor: result.nextCursor,
      });
    }

    // POST /apps/{appId}/data/records/changes — every change since a value this
    // route handed out. A read: the body only carries the value. Planned and
    // answered by common-data-api, as the local server does.
    if (method === "POST" && subPath === "/data/records/changes") {
      const body =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "");
      let plan: ChangesPlan;
      try {
        // One container stamps the rows of every person with one writer, so a value
        // of one library would skip changes of another. The value of a view
        // therefore names its library, and another library refuses the value.
        plan = viewed
          ? changesOfView(planChanges(grants, body, viewed.libraryId), viewed)
          : planChanges(grants, body);
      } catch (err) {
        const status = clientErrorStatus(err);
        if (status === null) throw err;
        return clientErr((err as Error).message, status);
      }
      const answer = await readChanges(db, plan);
      return ok({ ...answer, records: await renderRecords(answer.records, plan) });
    }

    // GET /apps/{appId}/data/label-keys[?app=<appId>]
    //
    // The manifest-declared label-key registry. Deliberately NOT filtered by
    // the caller's grants: which keys an app declares is public schema, not
    // user data. Cross-app discoverability is the reason keys are declared in
    // a manifest at all rather than counted at runtime.
    if (method === "GET" && subPath === "/data/label-keys") {
      const filterApp = query["app"];
      let q = postgresCompiler
        .selectFrom(CLOUD_TABLES.appLabelKeys)
        .select(["app_id", "key", "description"])
        .orderBy("app_id", "asc")
        .orderBy("key", "asc");
      if (filterApp) q = q.where("app_id", "=", filterApp);
      const compiled = q.compile();
      const result = await grantClient.query(compiled.sql, [...compiled.parameters]);
      const rows = result.rows as Array<{
        app_id: string;
        key: string;
        description: string | null;
      }>;
      return ok({
        labelKeys: rows.map((r) => ({
          app_id: r.app_id,
          key: r.key,
          label: `${r.app_id}/${r.key}`,
          description: r.description,
        })),
      });
    }

    // POST /apps/{appId}/data/labels — add labels (insert-or-update).
    // Body: { labels: [{ recordId, key, value? }, …] }
    //
    // Adds; does not replace. A key is set-valued, so writing `faces=Bob` where
    // `faces=Alice` already sits leaves both — /data/labels/values is the
    // endpoint that makes a key hold exactly a given set.
    //
    // `appId` is never in the body: it is the authenticated subject, which is
    // what makes squatting another app's namespace unrepresentable rather
    // than merely rejected.
    if (method === "POST" && subPath === "/data/labels") {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      const body = JSON.parse(rawBody) as {
        labels?: Array<{ recordId?: string; key?: string; value?: string }>;
      };
      const entries = body.labels;
      if (!Array.isArray(entries) || entries.length === 0) {
        return clientErr("labels must be a non-empty array", 400);
      }
      if (entries.some((e) => !e.recordId || !e.key)) {
        return clientErr("each label needs a recordId and a key", 400);
      }

      const plan = await planCloudLabelWrites(
        db,
        grantClient,
        grants,
        appId,
        entries as Array<{ recordId: StarkeepId; key: string; value?: string }>,
      );
      if (!plan.ok) return clientErr(plan.error, plan.status);

      const hlc = clock.now();
      await db.upsertLabels(plan.writes.map((w) => ({ ...w, appId, hlc })));
      await runArchiveTriggers(
        db,
        platformStorage,
        archiveTriggersFor(
          [],
          plan.writes.map((w) => ({ ...w, deletedAt: null })),
        ),
      );
      return ok({ written: plan.writes.length });
    }

    // POST /apps/{appId}/data/labels/values — make each key hold exactly
    // `values`.
    // Body: { labels: [{ recordId, key, values: [...] }, …] }
    //
    // The set-valued write: upserts the listed values and tombstones the rest of
    // that key's values on that record, in one transaction. An empty `values`
    // clears the key. This is what a **single-valued** key uses to update, since
    // a plain add never overwrites — "set the count to 4" written as an add
    // leaves `count=3` beside it.
    if (method === "POST" && subPath === "/data/labels/values") {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      const body = JSON.parse(rawBody) as {
        labels?: Array<{ recordId?: string; key?: string; values?: unknown }>;
      };
      const entries = body.labels;
      if (!Array.isArray(entries) || entries.length === 0) {
        return clientErr("labels must be a non-empty array", 400);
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
        return clientErr("each entry needs a recordId, a key, and a values array of strings", 400);
      }
      const normalized = entries.map((e) => ({
        recordId: e.recordId as StarkeepId,
        key: e.key as string,
        // Deduped here: the upsert half is one multi-row statement and cannot
        // touch a row twice on DSQL, and a repeat is the same row anyway.
        values: [...new Set(e.values as string[])],
      }));

      // An entry with no values writes nothing — it only tombstones — so it is a
      // retraction of the whole key and is gated as one: no declared-key check
      // (an uninstalled key's rows must stay reachable by their author) and no
      // record-existence check (clearing a key on a deleted record is a no-op).
      const clears = normalized.filter((e) => e.values.length === 0);
      const sets = normalized.filter((e) => e.values.length > 0);

      const clearPlan = planLabelRetractions(clears);
      if (!clearPlan.ok) return clientErr(clearPlan.error, clearPlan.status);

      // The rest is gated exactly like an add — same key shape, same
      // declared-key check, same record-existence check, same read grant, same
      // value-cardinality cap.
      const plan = await planCloudLabelWrites(
        db,
        grantClient,
        grants,
        appId,
        sets.flatMap((e) => e.values.map((value) => ({ recordId: e.recordId, key: e.key, value }))),
      );
      if (!plan.ok) return clientErr(plan.error, plan.status);

      const typeByRecord = new Map(plan.writes.map((w) => [w.recordId, w.recordType]));
      const hlc = await replaceAndClearLabels(
        db,
        sets.map((e) => ({
          recordId: e.recordId,
          appId,
          key: e.key,
          values: e.values,
          recordType: typeByRecord.get(e.recordId)!,
        })),
        // Omitted `value` — retract every value of the key, which is what an
        // empty `values` asked for.
        clearPlan.writes.map((e) => ({ recordId: e.recordId, key: e.key, appId })),
        clock,
      );
      await runArchiveTriggers(
        db,
        platformStorage,
        archiveTriggersFor(
          [],
          [
            ...sets
              .filter((e) => e.values.length > 0)
              .map((e) => ({ recordId: e.recordId, key: e.key, deletedAt: null })),
            ...clearPlan.writes.map((e) => ({ recordId: e.recordId, key: e.key, deletedAt: hlc })),
          ],
        ),
      );
      return ok({ replaced: normalized.length });
    }

    // POST /apps/{appId}/data/labels/retract — tombstone labels.
    // Body: { labels: [{ recordId, key, value? }, …] }
    //
    // An omitted `value` retracts **every** value of that key on that record;
    // `value: ""` retracts the bare flag alone.
    if (method === "POST" && subPath === "/data/labels/retract") {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      const body = JSON.parse(rawBody) as {
        labels?: Array<{ recordId?: string; key?: string; value?: string }>;
      };
      const entries = body.labels;
      if (!Array.isArray(entries) || entries.length === 0) {
        return clientErr("labels must be a non-empty array", 400);
      }
      if (entries.some((e) => !e.recordId || !e.key)) {
        return clientErr("each retraction needs a recordId and a key", 400);
      }

      // Checks far less than the write path — no declared-key check, no
      // record-existence check, no grant check. See planLabelRetractions.
      const plan = planLabelRetractions(
        entries as Array<{ recordId: StarkeepId; key: string; value?: string }>,
      );
      if (!plan.ok) return clientErr(plan.error, plan.status);

      const hlc = clock.now();
      await db.retractLabels(plan.writes.map((r) => ({ ...r, appId, hlc })));
      await runArchiveTriggers(
        db,
        platformStorage,
        archiveTriggersFor(
          [],
          plan.writes.map((r) => ({ ...r, deletedAt: hlc })),
        ),
      );
      return ok({ retracted: plan.writes.length });
    }

    // /apps/{appId}/data/public-shares[/<id>] — the owner's public shares.
    //
    //   GET    [?labelKey=&labelValue= | ?recordId=]   list this app's shares,
    //                                                  or one source's
    //   POST   { source, serves?, title, lifetime,     create
    //            preview? }
    //   PATCH  /<id> { title?, lifetime?, rotateLink?, change
    //            preview?, seenPreviewVersion? }
    //   DELETE /<id>                                    stop sharing
    //
    // `source` is `{ kind: "label", key, value }` or `{ kind: "record",
    // recordId }`. `serves` is `stand-in` (the default) or `original`, and
    // only Starkeep Drive may ask for `original` for an image or video; a
    // file record always serves its original, because it has no stand-in.
    // Every answer that carries a link names the cloud's main address as
    // `mainBaseUrl`.
    //
    // `preview` is the picture that a chat shows for the link (see
    // `public-share-previews.ts`). A refused picture never stops a creation: the
    // answer names the link, and the reason as `previewError`. A change of the
    // picture, `null` to remove it, names the version that the device saw, and
    // answers 409 with the link as it is when another device came first.
    //
    // Any of the owner's callers: a session through the app's server, a
    // signed-in desktop through its local data server, or a mobile app for its
    // own app (the gate refuses one on another app's channel). A stolen device
    // can therefore publish, and the member stops it with "Sign out
    // everywhere", which takes effect within one ID-token lifetime.
    // The device already holds the library it would publish. Creating or
    // changing a share also needs the capability the person approved at
    // install (for Drive, the admin-web switch); listing and deleting do not,
    // so an app that lost it can still be cleaned up after.
    if (own && (subPath === "/data/public-shares" || subPath.startsWith("/data/public-shares/"))) {
      const owner = { appId, userId: own.personId };
      const shareId = subPath.slice("/data/public-shares/".length) || null;
      if (shareId !== null && !/^[0-9a-f-]{36}$/.test(shareId)) {
        return clientErr("Not found", 404);
      }
      const readBody = (): Record<string, unknown> | null => {
        try {
          const parsedBody = JSON.parse(bodyBytes.toString("utf8") || "{}") as unknown;
          return parsedBody && typeof parsedBody === "object"
            ? (parsedBody as Record<string, unknown>)
            : null;
        } catch {
          return null;
        }
      };
      const mayPublish = () => appMayPublish(grantClient, appId);

      if (method === "GET" && shareId === null) {
        const labelKey = query["labelKey"];
        const labelValue = query["labelValue"];
        const recordId = query["recordId"];
        if ((labelKey === undefined) !== (labelValue === undefined)) {
          return clientErr("labelKey and labelValue go together", 400);
        }
        if (recordId !== undefined && labelKey !== undefined) {
          return clientErr("Filter by a label or by a record, not both", 400);
        }
        const source: PublicShareSource | undefined =
          labelKey !== undefined && labelValue !== undefined
            ? { kind: "label", key: labelKey, value: labelValue }
            : recordId !== undefined
              ? { kind: "record", recordId }
              : undefined;
        const shares = await listOwnedShares(grantClient, owner, source);
        const previews = await loadPreviewStates(
          grantClient,
          shares.map((share) => share.id),
        );
        return ok({
          publicShares: shares.map((share) => ownerView(share, previews.get(share.id) ?? null)),
          mayPublish: await mayPublish(),
          ...(await mainBaseUrlField()),
        });
      }

      if (method === "POST" && shareId === null) {
        if (!(await mayPublish())) {
          return clientErr(`${appId} was not approved to publish public links`, 403);
        }
        const body = readBody();
        if (!body) return clientErr("Body is not a JSON object", 400);
        const parsedSource = parseSource(body.source);
        if (!parsedSource.ok) return clientErr(parsedSource.message, 400);
        const { source } = parsedSource;
        const askedServes = body.serves ?? "stand-in";
        if (askedServes !== "stand-in" && askedServes !== "original") {
          return clientErr("serves must be stand-in or original", 400);
        }
        let serves: PublicShareServes = "stand-in";
        if (source.kind === "label") {
          if (askedServes !== "stand-in") {
            return clientErr("A label share serves stand-ins only", 400);
          }
          if (!(await loadDeclaredLabelKeys(grantClient, appId)).has(source.key)) {
            return clientErr(`${appId} declares no label key "${source.key}"`, 400);
          }
        } else {
          // The same read a visit makes, so a share is created only for a
          // record a visitor could reach: the owner's own, parentless, live,
          // and of a type this app may read.
          const record = await loadPublicShareRecord(db, grants, source.recordId);
          if (!record) return clientErr("No such record to share", 404);
          if (isFileType(record.type)) {
            serves = "original";
          } else if (askedServes === "original") {
            // Only a Drive link may be created to serve a photo's or a video's
            // original. Every other app's link is created to serve stand-ins,
            // and a visit may still play a video's original as
            // {@link PublicFileGrant.forPlayback} allows.
            if (appId !== DRIVE_APP_ID) {
              return clientErr(`${appId} may share stand-ins only`, 403);
            }
            serves = "original";
          }
          if (serves === "original") {
            // The stored state only, never an S3 call or a restore. An
            // original that archives later answers the visit check instead.
            const availability = toRecordAvailability(
              (await db.getAvailability([record.objectStorageKey])).get(record.objectStorageKey),
            );
            if (availability.state === "archived" || availability.state === "restoring") {
              return clientErr(
                isFileType(record.type)
                  ? "This file is archived."
                  : "This original is archived. Share the largest stand-in instead.",
                409,
              );
            }
          }
        }
        const title = normalizeTitle(body.title);
        if (title === null) return clientErr("title must be 1 to 200 characters", 400);
        const nowMs = Date.now();
        const expiry = expiresAtFor(body.lifetime ?? DEFAULT_PUBLIC_SHARE_LIFETIME, nowMs);
        if (!expiry.ok) return clientErr("lifetime must be one of 1d, 7d, 30d, 1y, never", 400);
        const share = newShare({
          ownerUserId: own.personId,
          appId,
          source,
          serves,
          title,
          nowMs,
          expiresAtMs: expiry.expiresAtMs,
        });
        const preview = body.preview == null ? null : parsePreview(body.preview);
        const picture = preview?.ok ? preview.picture : null;
        await inTransaction("public-shares", grantClient, async () => {
          await insertShare(grantClient, share);
          if (picture) await changePreview(grantClient, share.id, null, picture);
        });
        return ok(
          {
            publicShare: ownerView(share, picture && previewStateOf(picture)),
            ...(preview && !preview.ok ? { previewError: preview.message } : {}),
            ...(await mainBaseUrlField()),
          },
          201,
        );
      }

      if (shareId === null) return clientErr("Method not allowed", 405);
      const existing = await findOwnedShare(grantClient, owner, shareId);
      // Another person's share answers exactly as a missing one does.
      if (!existing) return clientErr("Not found", 404);

      const previewNow = async () =>
        (await loadPreviewStates(grantClient, [shareId])).get(shareId) ?? null;

      if (method === "GET") {
        return ok({
          publicShare: ownerView(existing, await previewNow()),
          ...(await mainBaseUrlField()),
        });
      }

      if (method === "DELETE") {
        await deleteOwnedShare(grantClient, owner, shareId);
        return ok({ deleted: shareId });
      }

      if (method === "PATCH") {
        if (!(await mayPublish())) {
          return clientErr(`${appId} was not approved to publish public links`, 403);
        }
        const body = readBody();
        if (!body) return clientErr("Body is not a JSON object", 400);
        const set: {
          -readonly [K in "title" | "expires_at_ms" | "link_token"]?: PublicShareRow[K];
        } = {};
        if (body.title !== undefined) {
          const title = normalizeTitle(body.title);
          if (title === null) return clientErr("title must be 1 to 200 characters", 400);
          set.title = title;
        }
        if (body.lifetime !== undefined) {
          // A lifetime counts from now, so "7 days" extends or shortens alike.
          const expiry = expiresAtFor(body.lifetime, Date.now());
          if (!expiry.ok) return clientErr("lifetime must be one of 1d, 7d, 30d, 1y, never", 400);
          set.expires_at_ms = expiry.expiresAtMs;
        }
        // Replacing the link kills the old URL and keeps the share.
        if (body.rotateLink === true) set.link_token = newLinkToken();
        let picture: PreviewPicture | null | undefined;
        const seen = body.seenPreviewVersion;
        if (body.preview !== undefined) {
          if (seen !== null && typeof seen !== "string") {
            return clientErr("preview needs seenPreviewVersion (a version, or null for none)", 400);
          }
          const preview = body.preview === null ? null : parsePreview(body.preview);
          if (preview && !preview.ok) return clientErr(preview.message, 400);
          picture = preview && preview.picture;
        }
        const changesLink = Object.keys(set).length > 0;
        if (!changesLink && picture === undefined) return clientErr("Nothing to change", 400);
        let changed: boolean;
        try {
          changed = await inTransaction("public-shares", grantClient, async () => {
            if (
              picture !== undefined &&
              !(await changePreview(grantClient, shareId, seen as string | null, picture))
            ) {
              return false;
            }
            if (changesLink) await updateOwnedShare(grantClient, owner, shareId, set);
            return true;
          });
        } catch (err) {
          // The member stopped the link after the read above.
          if (isMissingLink(err)) return clientErr("Not found", 404);
          throw err;
        }
        // The link as it is now, because another device may have changed or
        // stopped it since the read above.
        const now = await findOwnedShare(grantClient, owner, shareId);
        if (!now) return clientErr("Not found", 404);
        const publicShare = ownerView(now, await previewNow());
        if (!changed) {
          const error = "Another device changed the preview picture first";
          return ok({ error, code: "PREVIEW_CHANGED", publicShare }, 409);
        }
        return ok({ publicShare, ...(await mainBaseUrlField()) });
      }

      return clientErr("Method not allowed", 405);
    }

    // POST /apps/{appId}/data/records
    //
    // Body (key-ref form):
    //   { type, contentType, contentHash, sizeBytes, fileName?, parentId?,
    //     labels? }
    //
    // The caller PUTs the bytes to S3 via a presigned URL first (see POST
    // /files/presign), then registers the record by content-addressed key.
    if (method === "POST" && subPath === "/data/records") {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      const body = JSON.parse(rawBody) as {
        type?: string;
        fileName?: string;
        contentType?: string;
        contentHash?: string;
        sizeBytes?: number;
        parentId?: string;
        labels?: Array<{ key: string; value?: string }>;
        metadata?: Record<string, unknown>;
        /** `{ role, fidelity }` when this record is a stand-in for `parentId`. */
        standIn?: unknown;
        /** A stand-in write's report of the original's fidelity. */
        parentFidelity?: unknown;
        /** An original's report of its own fidelity. */
        fidelity?: unknown;
      };
      if (!body.type) return clientErr("type is required", 400);
      if (!isKnownType(body.type)) return clientErr(`Unknown type id: ${body.type}`, 400);
      if (!canWrite(grants, body.type)) return clientErr("Forbidden", 403);
      if (!body.contentHash) {
        return clientErr(
          "contentHash is required — PUT the bytes via a presigned URL first, then register the record by content-addressed key",
          400,
        );
      }
      if (!/^[a-f0-9]{64}$/.test(body.contentHash)) {
        return clientErr("contentHash must be a 64-character lowercase hex sha256", 400);
      }
      if (
        typeof body.sizeBytes !== "number" ||
        !Number.isFinite(body.sizeBytes) ||
        body.sizeBytes < 0
      ) {
        return clientErr("sizeBytes is required and must be a non-negative number", 400);
      }
      // Optional inline metadata, checked **before** anything is written so a
      // rejected payload leaves no record behind.
      //
      // Same grant and same column rules as POST /data/records/:id/metadata,
      // deliberately: an app that may not write image metadata through one door
      // may not write it through the other. The field closes the window in
      // which a record is visible to sync without its metadata; it does not
      // widen who may write it.
      //
      // The platform declares *which* columns a category has and validates
      // against that declaration; it does not extract, and must not learn how.
      // Extraction stays with an app holding a `metadataWrite` grant and a
      // decoder for the format.
      const inlineMetadata = body.metadata;
      if (inlineMetadata !== undefined) {
        if (
          typeof inlineMetadata !== "object" ||
          inlineMetadata === null ||
          Array.isArray(inlineMetadata)
        ) {
          return clientErr("metadata must be an object", 400);
        }
        const metadataCategory = typeCategory(body.type);
        if (!canWriteCategory(grants, metadataCategory)) return clientErr("Forbidden", 403);
        if (!hasMetadataTable(metadataCategory)) {
          return clientErr(`Category "${metadataCategory}" has no metadata table`, 400);
        }
        const checked = checkMetadataValues(metadataCategory as Category, inlineMetadata);
        if (!checked.ok) return clientErr(checked.message, 400);
      }

      // Fidelity, checked before anything is written. Same shapes and same
      // messages as the local-data-server, from the same planners.
      const isStandInWrite = body.standIn !== undefined && body.standIn !== null;
      if (isStandInWrite && inlineMetadata !== undefined) {
        return ok({ error: "StandInMetadata", detail: STAND_IN_METADATA_REFUSAL }, 400);
      }
      if (isStandInWrite && body.fidelity !== undefined) {
        return ok(
          {
            error: "InvalidStandIn",
            code: "fidelity-on-stand-in",
            detail:
              "a stand-in reports its own fidelity in standIn.fidelity and the original's in parentFidelity",
          },
          400,
        );
      }
      if (!isStandInWrite && body.parentFidelity !== undefined) {
        return ok(
          {
            error: "InvalidFidelity",
            code: "parent-fidelity-without-stand-in",
            detail:
              "parentFidelity accompanies a stand-in; an original reports its own fidelity in fidelity",
          },
          400,
        );
      }
      const originalFidelity = planOriginalFidelity({
        type: body.type,
        parentId: body.parentId,
        fidelity: body.fidelity,
      });
      if (!originalFidelity.ok) return ok(originalFidelity.body, originalFidelity.status);
      // An original's fidelity, or a stand-in reporting its parent's, stamps.
      if (isStandInWrite || originalFidelity.fidelity !== null) await readLibrarySettings();

      const contentHash = body.contentHash;
      const objectStorageKey = dataRecordObjectKey(subject.libraryId, body.type, contentHash);
      const sizeBytes = body.sizeBytes;
      const exists = await storage.has(objectStorageKey);
      if (!exists) {
        return clientErr(
          "Blob not found at the content-addressed key. PUT it via a presigned URL first.",
          409,
        );
      }

      // The dedup-check + insert is one OCC unit: retry re-reads the dup query
      // so a conflict caused by a concurrent writer re-checks for the duplicate
      // before inserting. A rolled-back attempt commits nothing, so minting a
      // fresh id/timestamp on each attempt cannot leave a duplicate behind.
      // `created` distinguishes a fresh insert (201) from returning an existing
      // duplicate (200).
      type CreateOutcome =
        | {
            record: DataRecord;
            created: boolean;
            touched: DataRecord[];
            refused?: undefined;
            selfCanonical?: undefined;
          }
        | { selfCanonical: DataRecord; touched: DataRecord[]; refused?: undefined }
        | { refused: { status: number; body: StandInWriteError } };
      const outcome = await withOccRetry("POST /data/records", async (): Promise<CreateOutcome> => {
        // Record-level dedup on the uniqueness key,
        // `(parent_id, original_filename, content_hash)` — the columns
        // `uq_records_parent_filename_hash` names and the columns
        // `createDataRecord` hashes into the id. All three state one rule, and
        // a registration check that states a different one is how they drift.
        //
        // Idempotent rather than an error. The second arrival is usually a
        // retry, a re-import, or two concurrent derivations of one original —
        // none of which is a mistake the caller can act on, and all of which
        // want the existing record back. A check keyed on less than the key
        // hands back a record that is not the caller's: keyed without the
        // filename, registering a second copy of one file under a new name
        // answers with the first copy and calls it a duplicate.
        //
        // The check does not enforce **one object key, at most one live
        // record**, which would let "delete the record, delete the object" work
        // without a refcount. That rule cannot hold here. Object keys are
        // `common-data/<category>/<shard>/<hash>`, naming bytes and nothing else, so
        // two copies of one file under two names share an object — which is
        // what allowing file copies means. A reaper needs a real refcount over
        // `content_hash`, and enforcing a fragment of the rule here would only
        // buy the wrong answer above.
        //
        // Null parent and null filename are matched as values rather than
        // skipped, matching how both indexes read a missing value: SQLite
        // through `COALESCE`, DSQL through `NULLS NOT DISTINCT`.
        const dupFilters: Filter[] = [
          { field: "contentHash", operator: "eq", value: contentHash },
          body.parentId
            ? { field: "parentId", operator: "eq", value: body.parentId }
            : { field: "parentId", operator: "isNull" },
          body.fileName
            ? { field: "originalFilename", operator: "eq", value: body.fileName }
            : { field: "originalFilename", operator: "isNull" },
        ];
        const { records: sameFile } = await db.query({ filters: dupFilters });
        const existing = sameFile.find((r) => !r.deletedAt);
        // Adding a deleted file again brings it back in sync only under a later
        // time than the deletion, whose device's clock may run ahead.
        for (const r of sameFile) clock.receive(r.updatedAt);
        if (existing) {
          // An original's reported fidelity lands even when another app
          // registered the bytes first.
          const reconciled = reconcileReportedFidelity(existing, originalFidelity.fidelity);
          if (!reconciled.ok) return { refused: reconciled };
          if (reconciled.write !== null && !isStandInWrite) {
            const updated = await recordOriginalFidelity(
              db,
              existing,
              reconciled.write,
              clock,
              stampFor(existing.type, cloudLibrarySettings.standards(), true),
            );
            // Null means deleted since the query above, so the file registers
            // as a new record below, like any deleted file.
            if (updated) return { record: updated, created: false, touched: [updated] };
          } else {
            return { record: existing, created: false, touched: [] };
          }
        }

        // A stand-in: checked against the standards and its original, with the
        // original's fidelity recorded first when this write is the first to
        // report it. Inside the OCC unit, so a retry re-reads the original and
        // the slot.
        let standInFields: { standInRole: "canonical" | "smaller"; fidelity: number } | null = null;
        const touched: DataRecord[] = [];
        if (isStandInWrite) {
          const plan = await planStandInWrite(
            db,
            grants,
            {
              type: body.type!,
              parentId: body.parentId,
              standIn: body.standIn,
              parentFidelity: body.parentFidelity,
              sizeBytes,
            },
            cloudLibrarySettings.standards(),
            true,
          );
          if (!plan.ok) return { refused: plan };
          if (plan.selfCanonical) {
            const original = await markSelfCanonical(db, plan, clock);
            if (!original) return { refused: ORIGINAL_GONE };
            return { selfCanonical: original, touched: [...touched, original] };
          }
          if (plan.recordParentFidelity !== null) {
            const original = await recordOriginalFidelity(
              db,
              plan.parent,
              plan.recordParentFidelity,
              clock,
              plan.parentStamp,
            );
            if (!original) return { refused: ORIGINAL_GONE };
            touched.push(original);
          }
          standInFields = { standInRole: plan.role, fidelity: plan.fidelity };
        }

        // Built through the shared builder rather than assembled here, because
        // the id is content-addressed and the whole point of that is that this
        // node and every other node agree on it. A second literal minting its
        // own id is exactly how the two would drift.
        const fresh: DataRecord = createDataRecord(
          {
            type: body.type!,
            originAppId: appId,
            contentHash,
            objectStorageKey,
            mimeType: body.contentType ?? null,
            sizeBytes,
            originalFilename: body.fileName ?? null,
            parentId: (body.parentId as DataRecord["parentId"]) ?? null,
            ...(standInFields ?? {
              fidelity: originalFidelity.fidelity,
              canonicalThreshold:
                originalFidelity.fidelity === null
                  ? null
                  : stampFor(body.type!, cloudLibrarySettings.standards(), true),
            }),
          },
          clock,
        );
        try {
          // With its metadata in one transaction, so a sync never sends the
          // record without it. Only on the created path: a dedup hit is somebody
          // else's record and rewriting its derived columns would be a surprise,
          // exactly as re-labelling it would be.
          await db.batch([
            { type: "put", record: fresh },
            ...(inlineMetadata
              ? [
                  {
                    type: "putMetadata" as const,
                    recordType: fresh.type,
                    row: { recordId: fresh.id, ...inlineMetadata },
                  },
                ]
              : []),
          ]);
        } catch (err) {
          if (!standInFields || !isStandInSlotConflict(err)) throw err;
          // Another writer took the slot between the plan and the write.
          const occupant = await liveStandIn(
            db,
            fresh.parentId!,
            standInFields.standInRole,
            standInFields.standInRole === "smaller" ? standInFields.fidelity : undefined,
          );
          return { refused: standInExists(occupant?.id ?? "") };
        }
        return { record: fresh, created: true, touched: [...touched, fresh] };
      });
      if (outcome.refused) return ok(outcome.refused.body, outcome.refused.status);
      if (outcome.selfCanonical) {
        // The canonical encode could not shrink the original, so the original
        // stands in for itself and no stand-in was stored.
        await runArchiveTriggers(db, platformStorage, archiveTriggersFor(outcome.touched, []));
        return ok({ selfCanonical: true, original: recordToResponse(outcome.selfCanonical) });
      }
      const { record, created } = outcome;
      // A canonical stand-in, an original, or an original's fidelity may each
      // complete an archiving condition.
      await runArchiveTriggers(db, platformStorage, archiveTriggersFor(outcome.touched, []));

      // Optional labels, written in the same request as the record but NOT the
      // same transaction — see the local-data-server's equivalent for why a
      // transaction would buy nothing durable here. Only on the created path:
      // a dedup hit is somebody else's record and re-labelling it silently
      // would be a surprise.
      if (created && Array.isArray(body.labels) && body.labels.length > 0) {
        const plan = await planCloudLabelWrites(
          db,
          grantClient,
          grants,
          appId,
          body.labels.map((l) => ({ ...l, recordId: record.id })),
        );
        if (!plan.ok) {
          // The record is already written. Report the label failure rather
          // than pretending the whole call failed — the caller can retry just
          // the labels against POST /data/labels.
          return ok(
            {
              error: "InvalidLabelWrite",
              detail: plan.error,
              record: recordToResponse(record),
              recordCreated: true,
            },
            plan.status,
          );
        }
        const labelHlc = clock.now();
        await db.upsertLabels(plan.writes.map((w) => ({ ...w, appId, hlc: labelHlc })));
      }

      // `deduped` mirrors the local-data-server's field so one client code
      // path can tell the two cases apart against either backend. The 201/200
      // split says the same thing, but only a caller that reads status codes
      // rather than bodies can see it.
      return ok(
        { record: recordToResponse(record), ...(created ? {} : { deduped: true }) },
        created ? 201 : 200,
      );
    }

    // POST /apps/{appId}/data/files?type=<typeId>
    // Writes raw bytes under common-data/<typeId>/<shard>/<hash>. The app's IAM
    // role gates which common-data/<typeId>/ prefixes it can write — the handler
    // does not re-check the manifest here.
    if (method === "POST" && subPath === "/data/files") {
      const typeId = query["type"];
      if (!typeId) return clientErr("type query param is required", 400);
      // The blob lands at common-data/<category>/…, so authorize the derived
      // category. Accept a full Starkeep type id or a bare category id; reject
      // anything else up front rather than letting typeCategory's "other"
      // fallback silently coerce a typo — the caller's "other" grants would then
      // gate a misspelled type, which is a footgun.
      if (!isKnownType(typeId) && !isCategoryId(typeId)) {
        return clientErr(`Unknown type id: ${typeId}`, 400);
      }
      const fileCategory = typeCategory(typeId);
      if (!canWriteCategory(grants, fileCategory)) return clientErr("Forbidden", 403);
      const headers = event.headers ?? {};
      const contentTypeHeader =
        headers["content-type"] ?? headers["Content-Type"] ?? "application/octet-stream";
      const mimeType = contentTypeHeader.split(";")[0]!.trim();
      const fileBuffer =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64")
          : Buffer.from(event.body ?? "", "binary");
      if (fileBuffer.length === 0) return clientErr("Request body must not be empty", 400);
      if (fileBuffer.length > 20_000_000) return clientErr("File too large (20 MB limit)", 413);
      const hex = createHash("sha256").update(fileBuffer).digest("hex");
      const key = dataRecordObjectKey(subject.libraryId, typeId, hex);
      // Same refusal as the presign path. Both are blob-write entry points, and
      // guarding only the one the sync engine happens to use would leave the
      // constraint enforceable by convention rather than by the server.
      if (await keyIsCloudExcluded(db, key)) return clientErr(NO_CLOUD_REFUSAL, 403);
      await storage.put(key, fileBuffer, {
        contentType: mimeType,
        // Single-part path (capped at 20 MB above), so a whole-object SHA-256
        // is the right checksum type and S3 rejects a mismatched body.
        checksumSha256: sha256HexToBase64(hex),
      });
      return ok({ key, contentHash: hex, mimeType, sizeBytes: fileBuffer.length });
    }

    // The body every upload route reads: which key, which bytes, and how they
    // should be stored. Shared by the single PUT presign and the multipart
    // routes, so the three blob-write entry points cannot drift in what they
    // accept.
    interface UploadRequestBody {
      key?: string;
      type?: string;
      contentType?: string;
      intent?: string;
      contentHash?: string;
    }
    const readJsonBody = (): unknown => {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      return JSON.parse(rawBody);
    };

    /**
     * Resolve and authorize the object an upload writes.
     *
     * A common record's key is the caller's user, the type's category and the
     * hash, so a caller may name the type and hash and let the broker build it.
     * An app then never needs to know which user it acts for.
     *
     * Common record keys *are* the SHA-256, so the expected hash derives from
     * the key alone and the caller cannot influence it. App-syncable keys are
     * deliberately not content-addressed, so the uploader declares the hash it
     * already holds. Either way every object is written against a whole-object
     * SHA-256: it is what lets a node prove the cloud holds a file before
     * letting its own copy go.
     */
    type UploadRefusal = {
      ok: false;
      response: ReturnType<typeof clientErr>;
      message: string;
      status: number;
      code?: string;
    };
    type UploadTarget =
      | { ok: true; key: string; contentHash: string; intent: RetrievalIntent }
      | UploadRefusal;
    const refuseUpload = (message: string, status: number, code?: string): UploadRefusal => ({
      ok: false,
      response: clientErr(message, status, code),
      message,
      status,
      ...(code === undefined ? {} : { code }),
    });
    // Every check that needs no database: the key, its grant and the intent.
    const uploadKey = (
      body: UploadRequestBody,
    ): { ok: true; key: string; intent: RetrievalIntent } | UploadRefusal => {
      let key = body.key;
      if (!key && body.type && body.contentHash) {
        if (!isSha256Hex(body.contentHash))
          return refuseUpload("contentHash must be a lowercase hex SHA-256", 400);
        key = dataRecordObjectKey(subject.libraryId, body.type, body.contentHash);
      }
      if (!key) return refuseUpload("key, or type and contentHash, is required", 400);
      const check = parseObjectKey(subject, key, grants, "write");
      if (!check.ok) return refuseUpload(check.message, check.status, check.code);
      // Declared retrieval intent, in the platform's vocabulary — the app says
      // what latency it can tolerate, not which storage class it wants. An
      // unrecognized value is refused rather than defaulted: silently writing
      // `instant` for a typo'd "archve" costs money quietly, and silently
      // writing `archive` would put bytes behind a 48-hour thaw nobody asked
      // for. Neither failure announces itself.
      if (body.intent !== undefined && !isRetrievalIntent(body.intent)) {
        return refuseUpload(
          `intent must be one of ${RETRIEVAL_INTENTS.join(", ")} (got "${body.intent}")`,
          400,
        );
      }
      return { ok: true, key, intent: body.intent ?? DEFAULT_RETRIEVAL_INTENT };
    };
    // The batch's keys go to one no-cloud lookup, after their grants pass.
    const uploadTargets = async (bodies: readonly UploadRequestBody[]): Promise<UploadTarget[]> => {
      const keys = bodies.map(uploadKey);
      const excluded = await cloudExcludedKeys(
        db,
        keys.flatMap((resolved) => (resolved.ok ? [resolved.key] : [])),
      );
      return bodies.map((body, index): UploadTarget => {
        const resolved = keys[index]!;
        if (!resolved.ok) return resolved;
        const { key, intent } = resolved;
        if (excluded.has(key)) return refuseUpload(NO_CLOUD_REFUSAL, 403);

        const keyHash = contentHashFromDataRecordObjectKey(key);
        const declared = body.contentHash;
        if (declared !== undefined && !isSha256Hex(declared)) {
          return refuseUpload("contentHash must be a lowercase hex SHA-256", 400);
        }
        if (keyHash && declared !== undefined && declared !== keyHash) {
          return refuseUpload(`contentHash disagrees with the hash ${key} names`, 400);
        }
        const contentHash = keyHash ?? declared;
        if (!contentHash) {
          return refuseUpload(
            "contentHash is required for a key that does not name its own hash",
            400,
          );
        }
        return { ok: true, key, contentHash, intent };
      });
    };
    const uploadTarget = async (body: UploadRequestBody): Promise<UploadTarget> =>
      (await uploadTargets([body]))[0]!;

    // POST /apps/{appId}/files/presign — issue a presigned S3 PUT URL.
    // Body: { key, contentType? }. The local-data-server's HttpObjectStorageAdapter
    // uploads directly to S3 with the returned URL, bypassing API Gateway size limits.
    if (method === "POST" && subPath === "/files/presign") {
      const body = readJsonBody() as UploadRequestBody;
      const target = await uploadTarget(body);
      if (!target.ok) return target.response;
      // Pin the permitted body into the signature. S3 then rejects a body that
      // hashes to anything else instead of storing it, which is what turns
      // "the upload returned 200" into "S3 confirmed these bytes are the bytes
      // this key names".
      const checksumSha256 = sha256HexToBase64(target.contentHash);
      const tagging = tagsForIntent(target.intent);
      const url = await storage.getSignedPutUrl!(target.key, {
        expiresIn: 3600,
        ...(body.contentType ? { contentType: body.contentType } : {}),
        checksumSha256,
        // Both are bound into the signature, so the uploader cannot choose a
        // different tier or tag its way into a lifecycle rule it wasn't given.
        storageClass: WRITE_STORAGE_CLASS,
        ...(Object.keys(tagging).length > 0 ? { tagging } : {}),
      });
      // Returned so the uploader can send the mandatory headers without
      // re-deriving them (and without needing to know the checksum encoding
      // differs from the hex contentHash it already holds, or what a storage
      // class even is).
      return ok({
        url,
        key: target.key,
        checksumSha256,
        intent: target.intent,
        storageClass: WRITE_STORAGE_CLASS,
        ...(Object.keys(tagging).length > 0 ? { tagging } : {}),
      });
    }

    // POST /apps/{appId}/files/presign-batch — the uploader's one request per
    // batch of up to 32 files. Body: { items: [{ key, contentType?,
    // contentHash?, sizeBytes?, sign? }], report? }.
    //
    // Each item gets the single presign's checks (`uploadTargets`, which
    // includes the no-cloud refusal, one lookup for the batch), then a presence check, then a URL signed
    // exactly as the single route signs one. One request in place of a HEAD
    // and a presign per file, which is the difference that matters under a
    // Lambda concurrency cap shared with the cloud web.
    //
    // The answers come back in the request's order: `present`, `refused` with
    // the reason, `error` for an item the checks reject, `absent` for an item
    // that asked only about presence (`sign: false`: it goes up in parts, and
    // the parts route signs its own URLs), or the signed PUT.
    //
    // Presence asks storage directly, with the warm Lambda's positive cache in
    // front for common-data keys, which are content-addressed and so never change.
    // A failed check signs anyway: a re-upload of bytes the cloud holds costs
    // bandwidth, and refusing would strand the file.
    if (method === "POST" && subPath === "/files/presign-batch") {
      const body = readJsonBody() as { items?: unknown; report?: unknown };
      const items = parsePresignBatchItems(body.items);
      if (typeof items === "string") return clientErr(items, 400);
      const batchStartedAt = Date.now();

      type Answer =
        | { key: string; status: "present" | "absent" }
        | { key: string; status: "refused"; reason: string }
        | { key: string; status: "error"; error: string; code?: string }
        | {
            key: string;
            status: "signed";
            url: string;
            checksumSha256: string;
            storageClass: string;
            tagging?: Record<string, string>;
          };
      const answers: Answer[] = new Array(items.length);
      const targets = await uploadTargets(items);
      const toCheck: Array<{
        index: number;
        key: string;
        contentHash: string;
        intent: RetrievalIntent;
      }> = [];
      for (const [index, target] of targets.entries()) {
        const key = items[index]!.key;
        if (target.ok) {
          // A key the request names is the key answered for, even where the
          // broker resolved it from a type and hash.
          toCheck.push({
            index,
            key: target.key,
            contentHash: target.contentHash,
            intent: target.intent,
          });
        } else if (target.message === NO_CLOUD_REFUSAL) {
          answers[index] = { key, status: "refused", reason: target.message };
        } else {
          answers[index] = {
            key,
            status: "error",
            error: target.message,
            ...(target.code === undefined ? {} : { code: target.code }),
          };
        }
      }

      for (let start = 0; start < toCheck.length; start += PRESENCE_CONCURRENCY) {
        await Promise.all(
          toCheck.slice(start, start + PRESENCE_CONCURRENCY).map(async (entry) => {
            const item = items[entry.index]!;
            const commonData = entry.key.startsWith(COMMON_DATA_KEY_PREFIX);
            let held = commonData && presentKeyCache.has(entry.key);
            if (!held) {
              try {
                held = await storage.has(entry.key);
              } catch (err) {
                console.warn(
                  `[presign-batch] could not check ${entry.key}; signing it: ${(err as Error).message}`,
                );
              }
              if (held && commonData) presentKeyCache.add(entry.key);
            }
            if (held) {
              answers[entry.index] = { key: item.key, status: "present" };
              return;
            }
            if (!item.sign) {
              answers[entry.index] = { key: item.key, status: "absent" };
              return;
            }
            const checksumSha256 = sha256HexToBase64(entry.contentHash);
            const tagging = tagsForIntent(entry.intent);
            const url = await storage.getSignedPutUrl!(entry.key, {
              expiresIn: 3600,
              ...(item.contentType ? { contentType: item.contentType } : {}),
              checksumSha256,
              storageClass: WRITE_STORAGE_CLASS,
              ...(Object.keys(tagging).length > 0 ? { tagging } : {}),
            });
            answers[entry.index] = {
              key: item.key,
              status: "signed",
              url,
              checksumSha256,
              storageClass: WRITE_STORAGE_CLASS,
              ...(Object.keys(tagging).length > 0 ? { tagging } : {}),
            };
          }),
        );
      }

      // One structured line per batch: what the cloud answered, and the
      // uploader's own account of what happened since its previous request.
      // Together with the `sync-exchange` line, a phone's session reads as a
      // timeline from the cloud logs alone.
      const counts = { present: 0, absent: 0, refused: 0, error: 0, signed: 0 };
      for (const answer of answers) counts[answer.status] += 1;
      console.log(
        JSON.stringify({
          event: "upload-batch",
          appId,
          caller:
            keyHolder === "phone"
              ? { mobile: scope.appId, user: scope.personId }
              : signedInDevice
                ? { device: scope.personId }
                : { app: appId },
          items: items.length,
          answered: counts,
          bytesSigned: items.reduce(
            (sum, item, i) => sum + (answers[i]!.status === "signed" ? (item.sizeBytes ?? 0) : 0),
            0,
          ),
          report: boundedUploadReport(body.report),
          durationMs: Date.now() - batchStartedAt,
        }),
      );
      return ok({ answers });
    }

    // POST /apps/{appId}/files/multipart/presign — start a multipart upload if
    // the caller holds none, and presign PUTs for the parts it names.
    // Body: the presign body plus { uploadId?, parts: [{ partNumber, checksumSha256 }] }.
    //
    // The uploader keeps the upload id between attempts. Finding an upload by
    // key would need `s3:ListBucketMultipartUploads`, which supports no prefix
    // condition: granting it would let any app session list every in-progress
    // upload key in the bucket. A stale id costs nothing here, because
    // presigning makes no S3 call: the part's PUT answers 404 NoSuchUpload and
    // the uploader starts over.
    //
    // Each part's SHA-256 is pinned into its URL, so S3 refuses a part whose
    // bytes disagree. Nothing here links the parts to the whole-file hash the
    // key names, because the SHA-256 of a multipart object is a composite over
    // its parts (`adapter.ts` of `packages/storage-adapter/src/object-storage/`).
    if (method === "POST" && subPath === "/files/multipart/presign") {
      const body = readJsonBody() as UploadRequestBody & {
        uploadId?: unknown;
        parts?: unknown;
      };
      const target = await uploadTarget(body);
      if (!target.ok) return target.response;
      const parts = parsePartChecksums(body.parts);
      if (typeof parts === "string") return clientErr(parts, 400);
      if (body.uploadId !== undefined && !isUploadId(body.uploadId)) {
        return clientErr("uploadId must be the id a previous presign returned", 400);
      }
      const tagging = tagsForIntent(target.intent);
      const uploadId =
        body.uploadId ??
        (await storage.createMultipartUpload!(target.key, {
          ...(body.contentType ? { contentType: body.contentType } : {}),
          storageClass: WRITE_STORAGE_CLASS,
          ...(Object.keys(tagging).length > 0 ? { tagging } : {}),
        }));
      console.log(
        `[multipart] presign ${target.key}: upload ${uploadId}` +
          `${body.uploadId === undefined ? " (started)" : " (resumed)"}, ` +
          `parts ${parts.map((p) => p.partNumber).join(",")}`,
      );
      const signed = await Promise.all(
        parts.map(async (part) => ({
          ...part,
          url: await storage.getSignedUploadPartUrl!(target.key, uploadId, part.partNumber, {
            checksumSha256: part.checksumSha256,
            expiresIn: 3600,
          }),
        })),
      );
      return ok({ key: target.key, uploadId, parts: signed });
    }

    // POST /apps/{appId}/files/multipart/complete — assemble the object.
    // Body: { key, uploadId, parts: [{ partNumber, etag, checksumSha256 }] }.
    //
    // S3 refuses a completion whose ETag or checksum disagrees with a stored
    // part, so the uploader cannot assemble bytes S3 did not verify. Its
    // refusal comes back as a 409 carrying S3's error name, which tells the
    // uploader to drop its upload id and start over.
    if (method === "POST" && subPath === "/files/multipart/complete") {
      const body = readJsonBody() as { key?: unknown; uploadId?: unknown; parts?: unknown };
      if (typeof body.key !== "string") return clientErr("key is required", 400);
      const check = parseObjectKey(subject, body.key, grants, "write");
      if (!check.ok) return clientErr(check.message, check.status, check.code);
      if (await keyIsCloudExcluded(db, body.key)) return clientErr(NO_CLOUD_REFUSAL, 403);
      if (!isUploadId(body.uploadId)) return clientErr("uploadId is required", 400);
      const parts = parseCompletedParts(body.parts);
      if (typeof parts === "string") return clientErr(parts, 400);
      try {
        await storage.completeMultipartUpload!(body.key, body.uploadId, parts);
      } catch (err) {
        const name = (err as Error)?.name;
        console.warn(
          `[multipart] complete ${body.key}: upload ${body.uploadId} refused by S3 ` +
            `(${name ?? "unknown"}): ${(err as Error)?.message}`,
        );
        if (name && MULTIPART_RESTART_ERRORS.has(name)) {
          return {
            statusCode: 409,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ error: (err as Error).message, code: name }),
          };
        }
        throw err;
      }
      console.log(
        `[multipart] complete ${body.key}: upload ${body.uploadId} assembled from ${parts.length} parts`,
      );
      return ok({ key: body.key });
    }

    // GET /apps/{appId}/files/{encodedKey}/presign — presigned S3 GET URL.
    // The caller URL-encodes the storage key, but API Gateway HTTP API
    // normalizes %2F back to "/" before forwarding to Lambda, so the captured
    // segment must allow embedded slashes (object keys are multi-segment, e.g.
    // common-data/image/<shard>/<hash>).
    const filePresignGetMatch = subPath.match(/^\/files\/(.+)\/presign$/);
    if (filePresignGetMatch && method === "GET") {
      const key = decodeURIComponent(filePresignGetMatch[1]!);
      const check = parseObjectKey(subject, key, grants, "read");
      if (!check.ok) return clientErr(check.message, check.status, check.code);
      const exists = await storage.has(key);
      if (!exists) return clientErr("Not found", 404);
      // Common-data bytes → CloudFront signed URL (through the chokepoint); app
      // syncable bytes stay on S3 presign (CloudFront never serves apps/*).
      if (key.startsWith(COMMON_DATA_KEY_PREFIX)) {
        const signed = await signCommonDataCloudFrontUrl(subject, key, grants, 3600);
        if (!signed.ok) return clientErr(signed.message, signed.status, signed.code);
        return ok({ url: signed.url });
      }
      const url = await storage.getSignedUrl!(key, { expiresIn: 3600 });
      return ok({ url });
    }

    // GET /apps/{appId}/files/{encodedKey}/stat — the object facts a HEAD
    // already returns: size, stored checksum, storage class, and whether the
    // bytes are readable right now.
    //
    // This exists because a bare existence check is the wrong question for
    // anything that might delete a local copy or promise a caller a successful
    // read: an archived object exists and cannot be read. Same cost as the HEAD
    // below — one HeadObject — so there is no reason to throw the rest away.
    const fileStatMatch = subPath.match(/^\/files\/(.+)\/stat$/);
    if (fileStatMatch && method === "GET") {
      const key = decodeURIComponent(fileStatMatch[1]!);
      const check = parseObjectKey(subject, key, grants, "read");
      if (!check.ok) return clientErr(check.message, check.status, check.code);
      const facts = await storage.stat(key);
      if (!facts) return clientErr("Not found", 404);
      return ok(facts);
    }

    // HEAD|DELETE /apps/{appId}/files/{encodedKey} — same multi-segment key
    // handling as the presign route above.
    const fileObjectMatch = subPath.match(/^\/files\/(.+)$/);
    if (fileObjectMatch && method === "HEAD") {
      const key = decodeURIComponent(fileObjectMatch[1]!);
      const check = parseObjectKey(subject, key, grants, "read");
      if (!check.ok) return { statusCode: check.status, body: "" };
      const exists = await storage.has(key);
      return { statusCode: exists ? 200 : 404, body: "" };
    }
    if (fileObjectMatch && method === "DELETE") {
      const key = decodeURIComponent(fileObjectMatch[1]!);
      const check = parseObjectKey(subject, key, grants, "write");
      if (!check.ok) return clientErr(check.message, check.status, check.code);
      await storage.delete(key);
      return ok({ ok: true });
    }

    // POST /apps/{appId}/data/records/:id/metadata — write metadata.
    // The calling app does the extraction (e.g. EXIF); the server validates keys
    // against the per-category schema and persists via the database adapter.
    //
    // **The record's type decides the grant, the column schema and the table.**
    // The body's `typeId` is read and ignored, the same way the read route below
    // ignores its path segment. A caller-supplied discriminant would let a
    // caller choose which table its grant is checked against: an app holding
    // `metadataWrite` on `image` alone could post `typeId: "image"` at a video
    // record and write every column the two categories share. `other` has no
    // metadata table. See the matching route in the local data server.
    // POST /apps/{appId}/data/records/:id/fidelity — report an existing
    // original's fidelity, gated like a metadata write. The same planner as the
    // local server; an arriving fidelity may complete an archiving condition.
    const fidelityMatch = subPath.match(/^\/data\/records\/([^/]+)\/fidelity$/);
    if (fidelityMatch && method === "POST") {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      const body = JSON.parse(rawBody) as { fidelity?: unknown };
      const plan = await planFidelityReport(
        db,
        decodeURIComponent(fidelityMatch[1]!),
        body.fidelity,
        (type) => canRead(grants, type) && canWriteCategory(grants, typeCategory(type)),
      );
      if (!plan.ok) return ok(plan.body, plan.status);
      if (plan.write !== null && plan.record.canonicalThreshold === null)
        await readLibrarySettings();
      const record =
        plan.write === null
          ? plan.record
          : await recordOriginalFidelity(
              db,
              plan.record,
              plan.write,
              clock,
              stampFor(plan.record.type, cloudLibrarySettings.standards(), true),
            );
      if (!record) return ok(FIDELITY_RECORD_GONE.body, FIDELITY_RECORD_GONE.status);
      if (plan.write !== null) {
        await runArchiveTriggers(db, platformStorage, archiveTriggersFor([record], []));
      }
      return ok({
        id: record.id,
        fidelity: record.fidelity,
        canonical_threshold: record.canonicalThreshold,
        recorded: plan.write !== null,
      });
    }

    const metadataWriteMatch = subPath.match(/^\/data\/records\/([^/]+)\/metadata$/);
    if (metadataWriteMatch && method === "POST") {
      const recordId = decodeURIComponent(metadataWriteMatch[1]!) as StarkeepId;
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      const { typeId, metadata } = JSON.parse(rawBody) as {
        typeId?: string;
        metadata?: Record<string, unknown>;
      };
      if (!typeId) return clientErr("typeId is required", 400);
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        return clientErr("metadata must be an object", 400);
      }
      // Read the record before anything else: it is what the category, the
      // grant check and the table are all derived from. A 404 here is the same
      // answer the write below reaches by returning early, brought forward so
      // the checks have a type to run against.
      const subject = await db.get(recordId);
      if (!subject || subject.deletedAt) return clientErr("Record not found", 404);
      if (subject.standInRole) {
        return ok({ error: "StandInMetadata", detail: STAND_IN_METADATA_REFUSAL }, 400);
      }
      const category = typeCategory(subject.type);
      if (!canWriteCategory(grants, category)) return clientErr("Forbidden", 403);
      if (!hasMetadataTable(category)) {
        return clientErr(`Category "${category}" has no metadata table`, 400);
      }
      const checked = checkMetadataValues(category as Category, metadata);
      if (!checked.ok) return clientErr(checked.message, 400);
      // The write and the record's clock bump are one OCC unit: the bump is a
      // read-modify-write, so a retry has to re-read the row rather than replay
      // a stale one.
      //
      // The bump is what makes this write visible to sync at all. Metadata
      // rides the record row over the wire and the outbound scan is a delta
      // scan over `updated_at`, so without it an app that registers a record
      // and derives its dimensions a moment later ships the record in whatever
      // round falls between the two and no later round ever offers it again.
      //
      // `version` deliberately stays put — it counts revisions of the record,
      // and a derived fact arriving is not a new revision of anything.
      //
      // Both land in one transaction, because a lost bump leaves nothing that
      // knows the record is owed.
      //
      // The sync apply path does **not** come through here. It writes metadata
      // through the adapter directly, because bumping on apply would make every
      // applied row a fresh change to ship back and two nodes would trade the
      // same record forever.
      await withOccRetry("POST /data/records/:id/metadata", async () => {
        // Re-read inside the retry rather than reusing the row the checks above
        // ran against: the bump is a read-modify-write, so a retry that replayed
        // a stale `updatedAt` would lose whatever won the first round. The type
        // is immutable, so the category the checks were made against still
        // holds; only the clock can have moved.
        const existing = await db.get(recordId);
        if (!existing || existing.deletedAt) return;
        const row = { recordId, ...metadata };
        await changeLiveRecord(db, existing, clock, () => ({}), [
          { type: "putMetadata", recordType: existing.type, row },
        ]);
      });
      return ok({ ok: true });
    }

    // GET /apps/{appId}/data/records/:id/metadata/:typeId — read metadata.
    //
    // The path's `typeId` is caller-supplied, so deriving the category from it
    // and checking `canReadCategory` would let any grant in a category read
    // every record in that category, also of the types that the app declined.
    //
    // The record's `type` decides both the grant check and which metadata table
    // answers, which leaves the path segment carrying nothing. It stays in the
    // URL because existing callers send it, and the route ignores it.
    const metadataReadMatch = subPath.match(/^\/data\/records\/([^/]+)\/metadata\/([^/]+)$/);
    if (metadataReadMatch && method === "GET") {
      const recordId = decodeURIComponent(metadataReadMatch[1]!) as StarkeepId;
      const record = await db.get(recordId);
      if (!record || record.deletedAt) return clientErr("Record not found", 404);
      if (!canRead(grants, record.type)) return clientErr("Forbidden", 403);
      const category = typeCategory(record.type);
      if (!hasMetadataTable(category)) return ok({ metadata: null });
      const metadata = await db.getMetadata(category, recordId);
      return ok({ metadata });
    }

    // GET /apps/{appId}/data/metadata/:category — the query grammar over one
    // category's per-category metadata table.
    //
    // A metadata column may appear in predicate position here, because
    // `record_type` sits on every metadata row: the caller's grant compiles to
    // `record_type IN (…)` on a leading index column, so the gate rides inside
    // the access path rather than filtering what a scan returned. Without that
    // column there would be a ceiling and no gate, and no predicate could be
    // answered safely at all.
    const metadataQueryMatch = subPath.match(/^\/data\/metadata\/([^/]+)$/);
    if (metadataQueryMatch && method === "GET") {
      const category = decodeURIComponent(metadataQueryMatch[1]!);
      if (!isCategoryId(category)) return clientErr(`"${category}" is not a category`, 400);
      return await runCommonDataQuery(db, () => planMetadataQuery(category, grants, query));
    }

    // GET /apps/{appId}/data/labels — the query grammar over
    // common_data.record_labels.
    //
    // `where` must pin `app_id` and `key`, which the schema enforces: the
    // reverse index is (app_id, key, deleted_at, value, record_id), so a query
    // pinning neither scans every app's assertions about every record.
    //
    // Labels are cross-app assertions, so the caller's own app id restricts
    // nothing here. What restricts the answer is `record_type IN (…)`, which is
    // the same gate every other read of common data carries.
    if (subPath === "/data/labels" && method === "GET") {
      return await runCommonDataQuery(db, () => planLabelQuery(grants, query));
    }

    // POST /apps/{appId}/data/records/file-urls — batch signed URLs.
    //
    // Collapses the gallery-style per-photo file-url fan-out (each of which
    // costs its own Lambda invocation) into one request: one records query,
    // then presigns in-process. Per-id semantics match the single file-url
    // route below, except that unknown, deleted, unreadable, and file-less
    // ids are silently omitted from the response instead of failing the
    // whole batch.
    if (subPath === "/data/records/file-urls" && method === "POST") {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      const body = JSON.parse(rawBody) as { ids?: unknown; expiresIn?: unknown };
      if (
        !Array.isArray(body.ids) ||
        body.ids.length === 0 ||
        !body.ids.every((id) => typeof id === "string" && id.length > 0)
      ) {
        return clientErr("ids must be a non-empty array of record ids", 400);
      }
      if (body.ids.length > 500) {
        return clientErr("ids must contain at most 500 record ids", 400);
      }
      const ids = [...new Set(body.ids)] as StarkeepId[];
      // Common-data bytes are CloudFront-signed with a flat expiry — CloudFront
      // key-pair signatures don't die with the STS session, so the STS clamp
      // doesn't apply. The (defensive) S3-presign fallback for any
      // non-common-data key still clamps, since those URLs do die with the session.
      // A file link works for anyone who holds it, so its lifetime is clamped
      // to between a minute and six hours (SHARED-443).
      const requestedExpiresIn = fileUrlLifetime(body.expiresIn);
      const result = await db.query({
        filters: [
          { field: "id", operator: "in", value: ids },
          { field: "deletedAt", operator: "isNull" },
        ],
        limit: ids.length,
      });
      const urls: Record<string, { url: string; mimeType?: string; sizeBytes?: number }> = {};
      const shown = viewed
        ? await recordsOfView(result.records, db, viewed, (type) => canRead(grants, type))
        : result.records;
      const readable = shown.filter((r) => canRead(grants, r.type) && r.objectStorageKey);
      // Common-data bytes the cloud does not hold yet are omitted like any other
      // id it cannot answer, and named in `awaitingUpload` so a caller can
      // tell "later" from "never".
      const missing = await presence.missing(
        readable
          .filter((r) => r.objectStorageKey.startsWith(COMMON_DATA_KEY_PREFIX))
          .map((r) => ({ key: r.objectStorageKey, updatedAt: r.updatedAt })),
      );
      const awaitingUpload = readable
        .filter((r) => missing.has(r.objectStorageKey))
        .map((r) => r.id);
      await Promise.all(
        readable
          .filter((r) => !missing.has(r.objectStorageKey))
          .map(async (r) => {
            const key = r.objectStorageKey!;
            let url: string;
            if (key.startsWith(COMMON_DATA_KEY_PREFIX)) {
              // Through the pre-sign revalidation chokepoint. A key whose
              // category the caller can't read (a route/data mismatch) is
              // silently omitted, matching this batch route's per-id semantics.
              const signed = await signCommonDataCloudFrontUrl(
                subject,
                key,
                grants,
                requestedExpiresIn,
              );
              if (!signed.ok) return;
              url = signed.url;
            } else {
              url = await storage.getSignedUrl!(key, {
                expiresIn: clampPresignExpiresIn(requestedExpiresIn),
              });
            }
            urls[r.id] = {
              url,
              mimeType: r.mimeType ?? undefined,
              sizeBytes: r.sizeBytes ?? undefined,
            };
          }),
      );
      return ok({
        urls,
        expiresIn: requestedExpiresIn,
        ...(awaitingUpload.length > 0 ? { awaitingUpload } : {}),
      });
    }

    // POST /apps/{appId}/data/records/:id/restore — take a delete back.
    //
    // The same route and the same planner pair as local-data-server, so an app
    // restores from the Trash the same way on either surface. The cascade it
    // lifts is the cascade the delete wrote: the record, its stand-ins, its
    // derived children, their labels and their metadata rows. Archived bytes
    // are a separate matter, with a route of their own (`/thaw-archive` below).
    const restoreMatch = subPath.match(/^\/data\/records\/([^/]+)\/restore$/);
    if (restoreMatch && method === "POST") {
      const id = decodeURIComponent(restoreMatch[1]!) as StarkeepId;
      // get → plan → apply is one OCC unit; a retry re-reads.
      return await withOccRetry("POST /data/records/:id/restore", async () => {
        // Tombstones included, deliberately: this is the one read whose whole
        // purpose is to find a deleted record.
        const record = await db.get(id);
        if (!record || !canRead(grants, record.type)) return clientErr("Record not found", 404);
        if (!canWrite(grants, record.type)) return clientErr("Forbidden", 403);
        const plan = await planRecordRestore(db, record);
        if (!plan.ok) return ok(plan.body, plan.status);
        const restored = await unlessTooManyLabels(() => applyRecordRestore(db, plan, clock));
        if (restored === null) return tooManyLabels("restore");
        // A sibling took the record's stand-in slot after the plan.
        if (restored.length === 0) return ok(RESTORE_SLOT_TAKEN, 409);
        // The mirror of the delete's trigger: a restored original, or its
        // restored canonical stand-in, may meet the archive conditions again.
        await runArchiveTriggers(db, platformStorage, archiveTriggersFor(restored, []));
        return ok({ restored: true, ids: restored.map((r) => r.id) });
      });
    }

    // POST /apps/{appId}/data/records/:id/thaw-archive
    //
    // Thawing is a real feature, not an error path — and it is the *only* way
    // archived bytes become readable. Reads never trigger one, so this endpoint
    // is where the cost and the wait become someone's decision rather than
    // their discovery.
    //
    // Two-step by design. Without `confirm`, it returns an estimate and does
    // nothing; with it, the thaw is issued. A single-step endpoint would
    // make the numbers something a caller learns *after* committing to them.
    const thawMatch = subPath.match(/^\/data\/records\/([^/]+)\/thaw-archive$/);
    if (thawMatch && method === "POST") {
      const id = decodeURIComponent(thawMatch[1]!) as StarkeepId;
      const record = await db.get(id);
      if (!record || record.deletedAt) return clientErr("Record not found", 404);
      // A read grant is enough to *ask*: restoring does not change the bytes,
      // and requiring write access would mean a read-only app could see that a
      // record is archived and have no way to act on it.
      if (!canRead(grants, record.type)) return clientErr("Forbidden", 403);
      if (!record.objectStorageKey) return clientErr("Record has no attached file", 404);

      const body = event.body
        ? (JSON.parse(
            event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body,
          ) as { confirm?: boolean; tier?: string })
        : {};

      const current = toRecordAvailability(
        (await db.getAvailability([record.objectStorageKey])).get(record.objectStorageKey),
      );
      if (current.state === "instant") {
        // Not an error: the caller asked for something that has already
        // happened, which is the ordinary outcome of two clients racing on one
        // archived record.
        return ok({ alreadyReadable: true, availability: current });
      }
      if (current.state === "restoring") {
        return ok({ alreadyRestoring: true, availability: current });
      }
      if (current.state === "absent") {
        return clientErr("This node does not hold these bytes; there is nothing to restore", 409);
      }

      const tier = body.tier === "Bulk" ? "Bulk" : "Standard";
      const estimate = estimateRestore(record.sizeBytes, 1, tier, RESTORED_COPY_RETENTION_DAYS);
      if (body.confirm !== true) {
        return ok({ estimate, availability: current, confirmRequired: true });
      }

      // Rate limit *before* issuing, and per app. A restore is the one endpoint
      // here where a loop costs real money rather than CPU, and the app most
      // likely to loop is one retrying on a failure it doesn't understand.
      const limited = await checkRestoreRateLimit(db, appId, record.sizeBytes);
      if (!limited.ok) return clientErr(limited.message, 429);

      // Actually ask S3 to thaw it. Recording `restoring` without issuing this
      // would produce an endpoint that reports progress on a restore nobody
      // started — which is worse than not having the endpoint, because it looks
      // like it worked and the object never becomes readable.
      const outcome = await storage.restoreObject(record.objectStorageKey, {
        tier,
        days: RESTORED_COPY_RETENTION_DAYS,
      });

      const readyAtMs = Date.now() + estimate.estimatedHours * 60 * 60 * 1000;
      await db.putAvailability({
        objectStorageKey: record.objectStorageKey,
        state: "restoring",
        tier: current.tier,
        expectedLatencyHours: estimate.estimatedHours,
        readyAtMs,
        restoredUntilMs: null,
        observedAtMs: Date.now(),
      });

      return ok({
        restoring: true,
        // Distinguished so a caller can tell "I started this" from "someone
        // else already had". Both are successes; only one is billable.
        alreadyInProgress: outcome === "already-in-progress",
        estimate,
        availability: {
          state: "restoring",
          readyAt: new Date(readyAtMs).toISOString(),
        } satisfies RecordAvailability,
      });
    }

    // GET /apps/{appId}/data/stand-ins/backlog?kind=missing-canonical|missing-fidelity
    //
    // Originals waiting on an app. On the cloud, "missing a canonical
    // stand-in" means none in the cloud — the question archiving asks. Same
    // planner and same paging contract as the local server.
    if (method === "GET" && subPath === "/data/stand-ins/backlog") {
      const kind = query["kind"] ?? "missing-canonical";
      if (!(BACKLOG_KINDS as readonly string[]).includes(kind)) {
        return clientErr(`kind must be one of ${BACKLOG_KINDS.join(", ")}`, 400);
      }
      const limit = Number(query["limit"] ?? "100");
      const page = await pageBacklog(
        db,
        grants,
        {
          kind: kind as BacklogKind,
          limit: Number.isFinite(limit) ? limit : 100,
          ...(query["page_token"] ? { cursor: query["page_token"] } : {}),
        },
        cloudLibrarySettings.standards(),
      );
      return ok({
        kind,
        records: page.records.map((r) => ({
          id: r.id,
          type: r.type,
          fidelity: r.fidelity,
          canonical_threshold: r.canonicalThreshold,
          self_canonical: r.selfCanonical,
          size_bytes: r.sizeBytes,
          original_filename: r.originalFilename,
        })),
        nextCursor: page.nextCursor,
      });
    }

    // GET /apps/{appId}/data/trash — the retention window, as the deployment's
    // settings state it. The same answer local-data-server gives.
    //
    // Any authenticated caller may read it. Drive's Trash view prints a removal
    // date from it, and an app that mirrors records in its own tables needs it:
    // the completeness promise on `deleted=only&updated_after=` holds only for
    // an app that reconciles at least once per *this* window.
    //
    // `retention_days: null` means the cloud cannot read the deployment's
    // settings. A Trash view then shows no date, and the reaper reaps nothing.
    if (method === "GET" && subPath === "/data/trash") {
      const window = await readLibrarySettings();
      return ok({
        retention_days: window.known ? window.days : null,
        default_retention_days: DEFAULT_TRASH_RETENTION_DAYS,
        knows_library_value: window.known,
      });
    }

    // POST /apps/{appId}/data/reap — reclaim the bytes of items deleted longer ago
    // than the library's retention window.
    //
    // Body: { dryRun? }. Gated on `allAccess`, which is Starkeep Drive, the
    // User-Data-Owner: this is a platform operation over the whole library rather
    // than an app write, and the identity that holds custody of common records is
    // the only one that may ask for it.
    //
    // Manual, so each reap is observable: a dry run says what would go, and the
    // report names every refusal with its reason.
    if (method === "POST" && subPath === "/data/reap") {
      if (!grants.allAccess) return clientErr("Forbidden", 403);
      const body = event.body ? (JSON.parse(event.body) as { dryRun?: unknown }) : {};
      // Acquired here rather than read off the cache. This request may be the
      // first on a cold execution environment, and a reap under a defaulted or
      // stale window destroys bytes the person was promised — a loss nothing
      // records and nothing corrects later.
      const window = await readLibrarySettings();
      const report = await reapDeleted(
        { databaseAdapter: db, objectStorage: storage },
        {
          // Null when the cloud cannot read the deployment's settings, and a
          // reaper in the dark reaps nothing.
          retentionDays: window.known ? window.days : null,
          dryRun: body.dryRun === true,
        },
      );
      // The refusal is as reportable as any other, so it travels with the report
      // rather than only in the log.
      return ok(window.known ? report : { ...report, retentionProblems: window.problems });
    }

    // GET /apps/{appId}/data/records/:id/content-url?size=<n|canonical>
    //
    // The content read at a chosen size, naming the file actually served —
    // usually a stand-in in another format than the listed original. The same
    // resolution as the local server's; only the URL differs, signed here
    // through the common-data read chokepoint.
    const contentUrlMatch = subPath.match(/^\/data\/records\/([^/]+)\/content-url$/);
    if (contentUrlMatch && method === "GET") {
      const outcome = await resolveContentRead(
        db,
        grants,
        decodeURIComponent(contentUrlMatch[1]!),
        query["size"],
        cloudLibrarySettings.standards(),
        cloudPlacementOf,
      );
      if (!outcome.ok) return ok(outcome.body, outcome.status);
      const { size } = outcome;
      const served =
        size.recordId === outcome.original.id
          ? outcome.original
          : await db.get(size.recordId as StarkeepId);
      if (!served || !served.objectStorageKey) {
        return ok(
          { error: "NotFound", detail: "the record that answers this size has no file" },
          404,
        );
      }
      // A self-canonical original can be the answer, and an original can be
      // archived; a stand-in never is. Refused the same way a file-url read
      // of archived bytes is, rather than implicitly thawed. A size whose file
      // has not been uploaded yet is refused too, rather than signed into a
      // URL that answers 403.
      const availability =
        (await loadAvailabilityForPage(db, [served], presence)).get(served.id) ??
        DEFAULT_AVAILABILITY;
      const refusal = archivedReadRefusal(availability);
      if (refusal) return ok(refusal.body, refusal.status);
      const expiresIn = fileUrlLifetime(query["expiresIn"]);
      const signed = await signCommonDataCloudFrontUrl(
        subject,
        served.objectStorageKey,
        grants,
        expiresIn,
      );
      if (!signed.ok) return clientErr(signed.message, signed.status, signed.code);
      return ok({
        record_id: served.id,
        type: served.type,
        mime_type:
          served.mimeType ?? STAND_IN_MIME_TYPES[served.type] ?? "application/octet-stream",
        fidelity: size.fidelity,
        role: size.role,
        size_bytes: served.sizeBytes,
        available_here: true,
        url: signed.url,
        expires_in: expiresIn,
      });
    }

    const fileUrlMatch = subPath.match(/^\/data\/records\/([^/]+)\/file-url$/);
    if (fileUrlMatch && method === "GET") {
      const id = decodeURIComponent(fileUrlMatch[1]!) as StarkeepId;
      const record = await db.get(id);
      if (!record || record.deletedAt) return clientErr("Record not found", 404);
      if (!canRead(grants, record.type)) return clientErr("Forbidden", 403);
      if (!record.objectStorageKey) return clientErr("Record has no attached file", 404);
      // Refuse rather than hand out a URL that will fail — or worse, one whose
      // use would trigger a thaw. A read never restores implicitly. Common-data
      // bytes not yet uploaded are refused the same way.
      const readAvailability =
        (await loadAvailabilityForPage(db, [record], presence)).get(record.id) ??
        DEFAULT_AVAILABILITY;
      const refusal = archivedReadRefusal(readAvailability);
      if (refusal) return { statusCode: refusal.status, body: JSON.stringify(refusal.body) };
      // Clamped to between a minute and six hours (SHARED-443).
      const expiresIn = fileUrlLifetime(query["expiresIn"]);
      const key = record.objectStorageKey;
      // Common-data bytes → CloudFront signed URL (through the chokepoint); any
      // non-common-data key stays on S3 presign.
      if (key.startsWith(COMMON_DATA_KEY_PREFIX)) {
        const signed = await signCommonDataCloudFrontUrl(subject, key, grants, expiresIn);
        if (!signed.ok) return clientErr(signed.message, signed.status, signed.code);
        return ok({
          url: signed.url,
          source: "remote",
          mimeType: record.mimeType,
          sizeBytes: record.sizeBytes,
          expiresIn,
        });
      }
      const url = await storage.getSignedUrl!(key, { expiresIn });
      return ok({
        url,
        source: "remote",
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        expiresIn,
      });
    }

    // GET|DELETE /apps/{appId}/data/records/:id
    //
    // No PUT. A record's id is a hash of its parent, filename and content, so
    // a rename or reparent would leave an id that no longer matches its own
    // fields — and the watcher recomputes that id to find a file's record.
    const recordIdMatch = subPath.match(/^\/data\/records\/([^/]+)$/);
    if (recordIdMatch) {
      const id = decodeURIComponent(recordIdMatch[1]!) as StarkeepId;

      if (method === "GET") {
        const record = await db.get(id);
        if (!record || record.deletedAt) return clientErr("Record not found", 404);
        if (!canRead(grants, record.type)) return clientErr("Forbidden", 403);
        // Same `include` vocabulary as the list route. Asking about one record
        // is the cheapest possible form of "is this record a rendition", and
        // without it the only way to answer that would be to list the library
        // and look — which is O(library) to learn one bit.
        const detailInclude = (query["include"] ?? "").split(",").map((s) => s.trim());
        const detailLabels = detailInclude.includes("labels")
          ? await loadLabelsForPage(db, [record], query["labelApps"])
          : null;
        const detailMeta = detailInclude.includes("metadata")
          ? await loadMetadataForPage(db, grants, [record])
          : null;
        const detailAvailability = await loadAvailabilityForPage(db, [record], presence);
        const detailStandIns = await standInSummariesForPage(db, subject, grants, [record], false);
        return ok({
          record: recordToResponse(
            record,
            detailMeta ? (detailMeta.get(record.id) ?? null) : undefined,
            detailLabels ? (detailLabels.get(record.id) ?? []) : undefined,
            detailAvailability.get(record.id) ?? DEFAULT_AVAILABILITY,
            undefined,
            detailStandIns.get(record.id),
          ),
        });
      }

      if (method === "DELETE") {
        // get (existence + auth) → delete is one OCC unit; retry re-reads.
        // `await` so the handler's finally (DB close) runs after it settles.
        return await withOccRetry("DELETE /data/records/:id", async () => {
          const existing = await db.get(id);
          if (!existing || existing.deletedAt) return clientErr("Record not found", 404);
          if (!canWrite(grants, existing.type)) return clientErr("Forbidden", 403);
          // The record, its stand-ins and derived records, and every label on
          // any of them, by hand: DSQL has no foreign keys, so nothing does
          // this for us. Crosses app namespaces and types on purpose — the
          // item is going away, so everything describing it goes with it. A
          // platform operation riding on the delete, not an app write, which
          // is why it isn't gated on the caller's grants over the children.
          // The same planner the local server and the SDK use.
          const plan = await planRecordDelete(db, existing);
          if (!plan.ok) return ok(plan.body, plan.status);
          const deleted = await unlessTooManyLabels(() => applyRecordDelete(db, plan, clock));
          if (deleted === null) return tooManyLabels("delete");
          // The archive tags have to come off. The transition is performed by a
          // bucket lifecycle rule whose clock runs on object age with no view of
          // any record, so a tag left behind fires on schedule and lands bytes
          // nothing references in Deep Archive, owing a 180-day minimum. Delete
          // time is the only moment the platform still holds that decision. Only
          // the cloud holds the tags, which is why this is here and not in the
          // planner. Never fails the request — see `runArchiveTriggers`.
          await runArchiveTriggers(db, platformStorage, archiveTriggersFor(deleted, []));
          return ok({ deleted: true, ids: deleted.map((r) => r.id) });
        });
      }
    }

    // ---- App-specific syncable data (mirrors local-data-server) ----
    // All /app-data/... routes are scoped to the caller's appId (resolved
    // from the path prefix above). The factory's view refuses ops on tables/
    // files the app didn't declare; absence of the namespace means the app
    // didn't declare appSpecificSyncable in its manifest.
    if (own && subPath.startsWith("/app-data/")) {
      const view = await getAppSpecificView();
      if (!view) {
        return clientErr("App did not declare appSpecificSyncable in its manifest", 404);
      }

      const dbMatch = subPath.match(/^\/app-data\/db\/([^/]+)$/);
      if (dbMatch) {
        const table = decodeURIComponent(dbMatch[1]!);
        try {
          const body =
            event.isBase64Encoded && event.body
              ? Buffer.from(event.body, "base64").toString("utf8")
              : (event.body ?? "{}");
          const answer = await answerRowRequest(view, table, { method, query, body });
          if (answer) return ok(answer.body, answer.status);
        } catch (err) {
          const refusal = rowRequestRefusal(err);
          return ok(refusal.body, refusal.status);
        }
        return clientErr("Method not allowed", 405);
      }

      // POST /app-data/files/presign — issue a presigned S3 PUT URL for an
      // app-private file. Body: { subKey, contentType? }. The client uploads
      // bytes directly to S3 (bypassing the APIGW body cap), then calls the
      // /record route below to write the index row. The key is constructed
      // server-side from appId + subKey so the client never sees the scheme.
      if (subPath === "/app-data/files/presign" && method === "POST") {
        try {
          const raw =
            event.isBase64Encoded && event.body
              ? Buffer.from(event.body, "base64").toString("utf8")
              : (event.body ?? "{}");
          const body = JSON.parse(raw) as {
            subKey?: string;
            contentType?: string;
            contentHash?: string;
          };
          if (!body.subKey) return clientErr("subKey is required", 400);
          // statFile enforces filesEnabled + the per-app key prefix; we only
          // use it here to surface a clear manifest error before signing.
          await view.statFile(body.subKey);
          // The hash the upload must carry, pinned into the signature so S3
          // rejects any other body and stores a whole-object SHA-256. The app
          // holds the hash already: it registers the file by it next.
          if (!body.contentHash || !isSha256Hex(body.contentHash)) {
            return clientErr("contentHash (a lowercase hex SHA-256 of the bytes) is required", 400);
          }
          const key = appSyncableObjectKey(appId, subject.libraryId, body.subKey);
          const checksumSha256 = sha256HexToBase64(body.contentHash);
          const url = await storage.getSignedPutUrl!(key, {
            expiresIn: clampPresignExpiresIn(3600),
            ...(body.contentType ? { contentType: body.contentType } : {}),
            checksumSha256,
          });
          // Returned so the uploader sends the header the signature binds.
          return ok({ url, key, checksumSha256 });
        } catch (err) {
          return clientErr(err instanceof Error ? err.message : String(err), 400);
        }
      }

      // POST /app-data/files/<subKey>/record — register a file uploaded
      // out-of-band via the presign flow. Body:
      // { contentHash, mimeType, sizeBytes, originalFilename? }. Writes the
      // index row so the file becomes visible to statFile and cross-channel
      // sync without the broker ever holding the bytes.
      const fileRecordMatch = subPath.match(/^\/app-data\/files\/(.+)\/record$/);
      if (fileRecordMatch && method === "POST") {
        const subKey = decodeURIComponent(fileRecordMatch[1]!);
        try {
          const raw =
            event.isBase64Encoded && event.body
              ? Buffer.from(event.body, "base64").toString("utf8")
              : (event.body ?? "{}");
          const body = JSON.parse(raw) as {
            contentHash?: string;
            mimeType?: string;
            sizeBytes?: number;
            originalFilename?: string | null;
          };
          if (!body.contentHash || !body.mimeType || typeof body.sizeBytes !== "number") {
            return clientErr("contentHash, mimeType, and sizeBytes are required", 400);
          }
          const result = await view.registerFile(subKey, {
            contentHash: body.contentHash,
            mimeType: body.mimeType,
            sizeBytes: body.sizeBytes,
            originalFilename: body.originalFilename ?? null,
          });
          return ok(result);
        } catch (err) {
          return clientErr(err instanceof Error ? err.message : String(err), 400);
        }
      }

      // POST /app-data/file-urls — batch of playback URLs for app-private
      // files. Body: { subKeys: string[], expiresIn? }. Per-subKey semantics
      // match GET /app-data/files/<subKey>, except that a subKey with no live
      // index row is omitted from the response instead of failing the batch,
      // which mirrors /data/records/file-urls on the common plane.
      //
      // Exists because the per-file shape costs one request per file, and an
      // account's Lambda concurrency ceiling can be small enough that a client
      // prefetching a handful of files saturates it: each browser request holds
      // a slot on the app's own proxy function while it waits on a slot here,
      // so a six-file prefetch demands twelve. Throttles and multi-second
      // queueing follow, and some files fail to play with every layer of the
      // data intact.
      //
      // A subKey the app may not address (files not enabled, wrong prefix)
      // still fails the whole request: "this file does not exist" is a per-item
      // outcome, but "you may not ask that" is a caller error and hiding it
      // inside a partial result would make it unfindable.
      if (subPath === "/app-data/file-urls" && method === "POST") {
        try {
          const raw =
            event.isBase64Encoded && event.body
              ? Buffer.from(event.body, "base64").toString("utf8")
              : (event.body ?? "{}");
          const body = JSON.parse(raw) as { subKeys?: unknown; expiresIn?: unknown };
          if (
            !Array.isArray(body.subKeys) ||
            body.subKeys.length === 0 ||
            !body.subKeys.every((k) => typeof k === "string" && k.length > 0)
          ) {
            return clientErr("subKeys must be a non-empty array of strings", 400);
          }
          if (body.subKeys.length > 200) {
            return clientErr("subKeys must contain at most 200 entries", 400);
          }
          const requested =
            typeof body.expiresIn === "number" &&
            Number.isFinite(body.expiresIn) &&
            body.expiresIn > 0
              ? body.expiresIn
              : 3600;
          const expiresIn = clampPresignExpiresIn(requested);
          const urls: Record<string, string> = {};
          for (const subKey of new Set(body.subKeys as string[])) {
            const stat = await view.statFile(subKey);
            if (!stat) continue;
            urls[subKey] = await storage.getSignedUrl(
              appSyncableObjectKey(appId, subject.libraryId, subKey),
              {
                expiresIn,
              },
            );
          }
          return ok({ urls, expiresIn });
        } catch (err) {
          return clientErr(err instanceof Error ? err.message : String(err), 400);
        }
      }

      // GET /app-data/files — list the app's own files from the file index.
      // Query: prefix (a sub-key prefix), limit, page_token. The same route
      // and shape as local-data-server's.
      if (subPath === "/app-data/files" && method === "GET") {
        try {
          const listing = await view.listFiles({
            ...(query["prefix"] !== undefined ? { prefix: query["prefix"] } : {}),
            ...(query["limit"] !== undefined ? { limit: query["limit"] } : {}),
            ...(query["page_token"] !== undefined ? { pageToken: query["page_token"] } : {}),
          });
          return ok(appFileListingJson(listing));
        } catch (err) {
          // A row the index cannot read is the server's fault, not the
          // request's.
          const status = err instanceof CorruptFileIndexRowError ? 500 : 400;
          return clientErr(err instanceof Error ? err.message : String(err), status);
        }
      }

      const fileMatch = subPath.match(/^\/app-data\/files\/(.+)$/);
      if (fileMatch) {
        const subKey = decodeURIComponent(fileMatch[1]!);
        try {
          // Writes go through the presign + /record flow above — there is no
          // body-through PUT on the app-data file plane (the broker never holds
          // app-private bytes).
          if (method === "GET") {
            // Manifest gate + key construction live in the factory; we use
            // statFile (which enforces filesEnabled and the per-app key prefix)
            // to verify existence from the index row — no byte download — then
            // presign directly because the factory's fileUrl is sync and S3
            // presigning is async.
            const stat = await view.statFile(subKey);
            if (!stat) return clientErr("File not found", 404);
            const requested = parseInt(query["expiresIn"] ?? "3600", 10);
            const expiresIn = clampPresignExpiresIn(Number.isFinite(requested) ? requested : 3600);
            const objectKey = appSyncableObjectKey(appId, subject.libraryId, subKey);
            const url = await storage.getSignedUrl(objectKey, { expiresIn });
            return ok({ url, expiresIn });
          }
          if (method === "DELETE") {
            await view.deleteFile(subKey);
            return ok({ ok: true });
          }
        } catch (err) {
          return clientErr(err instanceof Error ? err.message : String(err), 400);
        }
        return clientErr("Method not allowed", 405);
      }

      return clientErr("Not found", 404);
    }

    // POST /apps/{appId}/sync/exchange — version-vector exchange.
    // Body: SyncExchangeRequest. Writes go under the calling channel's
    // identity; PG GRANTs gate which types this channel can write. The
    // exchange protocol groups nothing by originAppId.
    if (own && method === "POST" && subPath === "/sync/exchange") {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : (event.body ?? "{}");
      // Signed, but not therefore well-formed. The budgets in this body reach
      // a `LIMIT ?` and the digest width reaches `substr(updated_at, 1, N)`,
      // so a peer on an older build or a field that drifted type would
      // otherwise come back as a 500 out of the query layer. Clamped where the
      // caller is asking for too much, refused where it cannot be read at all.
      let body;
      let sharedRequest: unknown;
      try {
        const request = JSON.parse(rawBody) as { shared?: unknown } | null;
        body = sanitizeExchangeRequest(request);
        sharedRequest = request?.shared;
      } catch (err) {
        if (err instanceof InvalidExchangeRequest) return clientErr(err.message, 400);
        if (err instanceof SyntaxError) return clientErr("Body is not valid JSON", 400);
        throw err;
      }
      const keyRefusal = exchangeKeyRefusal(body, subject.libraryId);
      if (keyRefusal) return clientErr(keyRefusal, 403);
      if (!subject.commonData && namesCommonDataBlob(body.appSyncableRows)) {
        return clientErr(NO_COMMON_DATA_MESSAGE, 403, NO_COMMON_DATA);
      }

      // A mobile app's exchange on Drive's channel sees only its app's
      // readable types: the rows it is sent, the watermarks and the digest
      // are all computed over the same narrowed library, so the phone and the
      // cloud agree. Its pushes are checked first and refused whole.
      // On the app's own channel, the gate has already refused any push
      // carrying common-data rows (`appChannelPushRefusal`).
      //
      // A browser key's exchange gets the same narrowing and checks: its app's
      // types on Drive's channel, its app's rows on its own.
      let exchangeDb: DatabaseAdapter = db;
      if (keyAppId !== null && appId === DRIVE_APP_ID) {
        const refusal = await mobilePushRefusal(
          body,
          {
            appId: keyAppId,
            grants,
            declaredKeys: await loadDeclaredLabelKeys(grantClient, keyAppId),
          },
          async (ids) => {
            const q = ownerScopedCompiler(subject.libraryId)
              .selectFrom(CLOUD_TABLES.records)
              .select(["id", "type"])
              .where("id", "in", ids)
              .compile();
            const rows = (await grantClient.query(q.sql, [...q.parameters])).rows as Array<{
              id: string;
              type: string;
            }>;
            return new Map(rows.map((r) => [r.id, r.type]));
          },
        );
        if (refusal) return clientErr(refusal, 403);
        const scoped = new AuroraDsqlDatabaseAdapter(
          { hostname: auroraEndpoint, region },
          clientFactory,
          subject.libraryId,
          [...grants.readableTypes],
        );
        await scoped.init();
        toClose.push(() => scoped.close());
        exchangeDb = scoped;
      }

      // Channel split. The Starkeep Drive channel carries *all* common
      // records (and nothing app-specific); every per-app channel carries only
      // that app's app-specific rows (and no common records). This makes
      // common-record sync identical regardless of which apps are cloud-
      // installed: the Drive channel always exists, so common data always has
      // an authorized cloud writer.
      const isDriveChannel = appId === DRIVE_APP_ID;
      // What this exchange's walk over the bytes watermark found, for the log
      // line below.
      let walk: ByteWalkReport | null = null;
      const onWalk = (report: ByteWalkReport) => {
        walk = report;
      };
      let transport;
      if (isDriveChannel) {
        // An original arriving without a stamp is judged by the deployment's
        // value during the apply and stamped with it after.
        if (body.records?.some(awaitsStamp)) await readLibrarySettings();
        transport = createInProcessSyncTransport({
          databaseAdapter: exchangeDb,
          // The bytes watermark is the channel's, shared with every desktop,
          // so the walk reads the whole library even for a narrowed exchange.
          ...(exchangeDb !== db ? { fileRecords: db } : {}),
          clock,
          objectStorage: storage,
          syncCommonRecords: true,
          keepLiveOnTombstone: (current, _incoming, exchange) =>
            keepCanonicalOfArchivedOriginal(db, current, exchange),
          // The cloud's own bytes watermark for the Drive channel, in Drive's
          // schema under Drive's role. A `no-cloud` file is one the cloud will
          // never hold — the upload route refuses it — so the walk counts it
          // as held rather than stopping there forever.
          byteCoverage: db.byteCoverageStore(DRIVE_APP_ID),
          onWalk,
          declinesBlobs: (keys) => cloudExcludedKeys(db, keys),
          // A canonical stand-in's row lands before its bytes, so the archive
          // decision `onApplied` takes for it finds no bytes and declines.
          // Bytes reach S3 through presigned PUTs this handler never sees, and
          // the walk is where the cloud first learns they are there, so the
          // decision is taken again then. The same holds for an original whose
          // own bytes were still uploading.
          onFilesHeld: async (recordIds) => {
            // One read for the batch: the connection runs one statement at a
            // time. Tombstones included, as `db.get` returns them.
            const { records } = await db.query({
              filters: [{ field: "id", operator: "in", value: [...recordIds] }],
              limit: recordIds.length,
            });
            await runArchiveTriggers(db, async () => storage, archiveTriggersFor(records, []));
          },
          // The Drive channel is where most stand-ins, originals and labels
          // reach the cloud, and its storage is already Drive's. Every
          // original a node recorded without knowing the deployment's value is
          // stamped under a fresh cloud clock, so this exchange's reply
          // carries the stamp back.
          onApplied: async ({ records, labels }) => {
            // The rows this exchange applied, for Drive's rows notice.
            for (const row of [...records, ...labels]) {
              notices.rowApplied(subject.libraryId, DRIVE_APP_ID, row.updatedAt);
            }
            const stamped = await stampUnstampedOriginals(
              db,
              records,
              cloudLibrarySettings.standards(),
              clock,
            );
            await runArchiveTriggers(
              db,
              async () => storage,
              archiveTriggersFor([...records, ...stamped], labels),
            );
          },
        });
      } else {
        const source = await getAppSyncableSource();
        // Scope the namespace store to the calling channel's app. The loaded
        // store spans every installed app; without this filter the exchange
        // scan — and worse, the coverage watermark — would cover foreign
        // apps' tables, and a readable foreign row with a higher HLC on the
        // same nodeId would mask this channel's own unshipped rows. PG
        // grants usually deny cross-app reads, but scoping must not depend
        // on permission failures.
        const scopedNamespaces = {
          get: (id: string) => (id === appId ? source.namespaces.get(id) : null),
          list: () => source.namespaces.list().filter((ns) => ns.appId === appId),
        };
        transport = createInProcessSyncTransport({
          databaseAdapter: db,
          clock,
          appSyncableSource: {
            namespaces: scopedNamespaces,
            // The transport reports no app rows to `onApplied`, so the
            // applier itself counts the rows that changed for the app's
            // rows notice.
            applier: countingApplier(source.applier, (stamp) =>
              notices.rowApplied(subject.libraryId, appId, stamp),
            ),
          },
          objectStorage: storage,
          syncCommonRecords: false,
          // In this app's own table, under this app's role, over the same
          // connection the applier uses.
          byteCoverage: createDsqlByteCoverageStore(source.client, appId, subject.libraryId),
          onWalk,
          // The cloud takes no common file from an account without common data.
          // Such a file counts as held, so the answer never tells whether the
          // cloud holds it (ACCESS-1225).
          ...(subject.commonData
            ? {}
            : {
                declinesBlobs: async (keys: readonly string[]) =>
                  new Set(keys.filter((key) => key.startsWith(COMMON_DATA_KEY_PREFIX))),
              }),
        });
      }
      const exchangeStartedAt = Date.now();
      const response = await transport.exchange(body);
      // The entries that the users of the app keep together (STA-675). The door of a
      // browser's copy alone opens them here, after the personal part, so no failure
      // of theirs touches it. The right to use the app decides, and common data does not.
      let shared: SharedExchangeAnswer | undefined;
      if (sharedRequest !== undefined && keyHolder === "browser" && proven && !isDriveChannel) {
        const caller: Caller = {
          ...proven.caller,
          asks: "app",
          // The key has named the app, and its signature holds.
          app: scope.appId,
          reaches: { kind: "set", id: EVERYONE_SET_ID },
        };
        const { client } = await getAppSyncableSource();
        let platform: Promise<DatabaseClient> | undefined;
        shared = await answerSharedPart(sharedRequest, roomBeside(response.appSyncableRows ?? []), {
          decide: () => askAsPlatform(accountId, toClose, (open) => decide(caller, open)),
          clock: (set) => makeSetClock(client, set),
          client,
          openPlatform: () => (platform ??= platformClient(accountId, toClose)),
          openFiles: (files) => openSharedFiles(files, accountId),
        });
      }
      // One structured line per exchange. Without it the cloud leg of a sync
      // would be invisible: S3 `LastModified` dates a blob, but nothing else
      // dates a row's arrival or says which node sent it. CloudWatch stamps the
      // time.
      console.log(
        JSON.stringify({
          event: "sync-exchange",
          appId,
          caller:
            keyHolder === "phone"
              ? { mobile: scope.appId, user: scope.personId }
              : keyHolder === "browser"
                ? { browser: scope.appId, user: scope.personId }
                : signedInDevice
                  ? { device: scope.personId }
                  : { app: appId },
          in: {
            records: body.records?.length ?? 0,
            labels: body.labels?.length ?? 0,
            appRows: body.appSyncableRows?.length ?? 0,
          },
          out: {
            records: response.records.length,
            labels: response.labels?.length ?? 0,
            appRows: response.appSyncableRows?.length ?? 0,
          },
          maxBytes: body.maxBytes ?? null,
          hasMore: response.hasMore,
          // False means requesters stop pushing; see `walkByteCoverage`.
          bytesReported: response.responderByteWatermarks !== undefined,
          // The walk, per author: where the bytes watermark started and ended,
          // and the first missing file, where a requester's uploads are waited
          // on. Absent when the walk did not run.
          bytes: walkSummary(walk),
          haltedAuthors: response.haltedAuthors ?? [],
          ...(shared ? { shared: sharedPartCounts(shared) } : {}),
          durationMs: Date.now() - exchangeStartedAt,
        }),
      );
      return ok(shared ? { ...response, shared } : response);
    }

    return clientErr("Not found", 404);
  } catch (e) {
    // S3 AccessDenied surfaces when an app touches a key its per-app IAM role
    // can't reach — typically a write to common-data/<typeId>/* for a type the
    // manifest only granted read access to. Map to 403 so callers can
    // distinguish a permission problem from an unexpected server fault.
    if (isAccessDenied(e)) {
      console.warn("Handler access denied:", (e as Error).message);
      return clientErr("AccessDenied", 403);
    }
    // Postgres refuses a text with a NUL character. A view writes nothing, so the
    // text came with the request, as an ID or inside a page token.
    if (throughView && (e as { code?: unknown } | null)?.code === INVALID_TEXT) {
      return clientErr("The request holds a character that no value can hold", 400);
    }
    console.error("Handler error:", e);
    const notReached = databaseNotReachedAnswer(e);
    if (notReached) return notReached;
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Internal server error" }),
    };
  } finally {
    // Close every pg client we opened. Without this, sockets outlive the
    // handler, DSQL eventually closes them, and the resulting async 'error'
    // event arrives on a future invocation. Errors during close are
    // intentionally swallowed — at this point the handler has already
    // returned a response, and a failed .end() should not corrupt that.
    await Promise.allSettled(toClose.map((close) => close()));
  }
}

/** A response a visitor's browser and CloudFront may cache for a minute. */
function publicOk(body: unknown) {
  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${PUBLIC_SHARE_CACHE_SECONDS}`,
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
    },
    body: JSON.stringify(body),
  };
}

/**
 * A direct link's answer when there is no file to send: a small page a
 * browser shows, cached at the edge like a redirect, never indexed.
 */
function publicFilePage(status: number, message: string) {
  const escaped = message.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return {
    statusCode: status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": `public, max-age=${PUBLIC_SHARE_CACHE_SECONDS}`,
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
    },
    body:
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<meta name="robots" content="noindex"><title>${escaped}</title></head>` +
      `<body style="font-family:system-ui,sans-serif;margin:4rem 1rem;text-align:center">` +
      `<p>${escaped}</p></body></html>`,
  };
}

/**
 * A direct link's redirect to a signed URL. The edge caches it for a minute,
 * well inside the URL's hour, so a cached answer never hands out a dead URL.
 */
function publicRedirect(url: string) {
  return {
    statusCode: 302,
    headers: {
      Location: url,
      "Cache-Control": `public, max-age=${PUBLIC_SHARE_CACHE_SECONDS}`,
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
    },
    body: "",
  };
}

/** A public share opened for a visitor, as the creating app scoped to the owner. */
interface OpenedPublicShare {
  readonly share: PublicShareRow;
  readonly db: DatabaseAdapter;
  readonly grants: AccessGrants;
  readonly presence: BytePresence;
  /** A connection as the creating app. */
  readonly client: DatabaseClient;
}

/**
 * Look a link token up and open its share for a visitor.
 *
 * The token is looked up as Starkeep Drive on an untagged session (the table
 * sits outside the user cut, and Drive is the platform's standing identity).
 * The share is then read as the creating app, on a session tagged with the
 * owner, through the owner-scoped adapter and the app's own grants: the
 * visitor reaches at most what the app could read for the owner, and
 * `public-shares.ts` narrows that further.
 */
async function openPublicShare(
  linkToken: string,
  accountId: string,
  toClose: Array<() => Promise<void>>,
): Promise<
  { ok: true; opened: OpenedPublicShare } | { ok: false; status: number; message: string }
> {
  const driveCreds = await getAppCreds(DRIVE_APP_ID, accountId, null);
  const lookup = makeConnection(DRIVE_APP_ID, driveCreds);
  const lookupClient = await lookup.clientFactory.createClient({
    hostname: lookup.auroraEndpoint,
    region: lookup.region,
  });
  toClose.push(() => lookupClient.end());

  const share: PublicShareRow | null = await findShareByToken(lookupClient, linkToken);
  // One answer for a token that never existed, a revoked share, an app that
  // lost the capability, and an owner who may not use the app (STA-351): a
  // visitor learns nothing about which. The row stays, so the link opens again
  // when the cloud operator gives the app back.
  const gone = {
    ok: false,
    status: 404,
    message: "This link does not exist or was turned off",
  } as const;
  if (!share || !(await appMayPublish(lookupClient, share.app_id))) return gone;
  const decision = await decide(
    // No token names the owner's groups, so the link opens without this check.
    {
      personId: share.owner_user_id,
      commonData: "unchecked",
      asks: "common-data",
      app: share.app_id,
    },
    async () => lookupClient,
  );
  if (!decision.ok) {
    if (decision.reason !== "unavailable") return gone;
    // The check's own message speaks of an account, which is the owner's.
    return {
      ok: false,
      status: 503,
      message: "This link is unavailable right now. Try again",
    };
  }
  if (isExpired(share, Date.now())) {
    return { ok: false, status: 410, message: "This link has expired" };
  }

  const { scope } = decision;
  const { libraryId } = scope;
  const creds = await getAppCreds(share.app_id, accountId, scope);
  const { db, storage, clientFactory, auroraEndpoint, region } = makeAdapters(
    share.app_id,
    creds,
    libraryId,
  );
  await db.init();
  toClose.push(() => db.close());
  const grantClient = await clientFactory.createClient({ hostname: auroraEndpoint, region });
  toClose.push(() => grantClient.end());
  const grants = await loadAccessGrants(grantClient, scope);
  const presence = createBytePresence({
    loadWatermarks: () => db.byteCoverageStore(DRIVE_APP_ID).load(),
    has: (key) => storage.has(key),
    cache: presentKeyCache,
  });
  return { ok: true, opened: { share, db, grants, presence, client: grantClient } };
}

/** One page of an opened share's items, signed for a visitor. */
async function publicItemsFor(
  { share, db, grants, presence }: OpenedPublicShare,
  cursor: string | undefined,
) {
  const page = await loadPublicSharePage(
    db,
    grants,
    share,
    cloudLibrarySettings.standards(),
    cursor,
  );
  const missing = await presence.missing(page.displayFiles);
  const metadata = await loadMetadataForPage(db, grants, [...page.members]);
  // The videos whose originals this share may play, and whether the cloud can
  // read them now. Only these members cost the availability read.
  const originals = new Map<string, PublicFileGrant>();
  for (const member of page.members) {
    const grant = PublicFileGrant.forPlayback(
      share,
      member,
      hasDisplayStandIn(page, member, missing),
    );
    if (grant) originals.set(member.id, grant);
  }
  const availability = await loadAvailabilityForPage(
    db,
    page.members.filter((m) => originals.has(m.id)),
    presence,
  );
  const items = await projectPublicSharePage(
    share,
    page,
    (id) => {
      const row = metadata.get(id) as { width?: unknown; height?: unknown } | undefined;
      const width = Number(row?.width);
      const height = Number(row?.height);
      return Number.isFinite(width) && Number.isFinite(height) ? { width, height } : null;
    },
    missing,
    async (display, key) => {
      const signed = await signPublicShareCloudFrontUrl(display, key, PUBLIC_SHARE_URL_TTL_SECONDS);
      return signed.ok ? signed.url : null;
    },
    async (member) => {
      const grant = originals.get(member.id);
      if (!grant || availability.get(member.id)?.state !== "instant") return null;
      const signed = await signPublicFileCloudFrontUrl(
        grant,
        member.objectStorageKey,
        PUBLIC_SHARE_URL_TTL_SECONDS,
        publicFileResponse(share.title, member.originalFilename, {
          type: member.type,
          isOriginal: true,
        }),
      );
      return signed.ok ? signed.url : null;
    },
  );
  return { page, items };
}

/**
 * The anonymous read path: one page of a public share.
 *
 * The request carries a link token and a cursor, and nothing else is read
 * from it. See {@link openPublicShare} for whose rows the page reads.
 *
 * Read-only by construction: nothing below writes, and the only shared code
 * is the page loaders the records route also uses.
 */
async function handlePublicShareItems(
  linkToken: string,
  cursor: string | undefined,
  accountId: string,
  toClose: Array<() => Promise<void>>,
) {
  const opened = await openPublicShare(linkToken, accountId, toClose);
  if (!opened.ok) return clientErr(opened.message, opened.status);
  const { share } = opened.opened;

  let result;
  try {
    result = await publicItemsFor(opened.opened, cursor);
  } catch (err) {
    // A cursor the grammar cannot decode is the visitor's mistake.
    if (err instanceof ApiError || (err as { status?: number }).status === 400) {
      return clientErr("Invalid cursor", 400);
    }
    throw err;
  }
  return publicOk({
    title: share.title,
    source: share.source_kind,
    items: result.items,
    // Members on this page with nothing to show yet, because their stand-ins
    // have not reached the cloud. A visitor's page can say "still uploading"
    // rather than "gone".
    pending: result.page.members.length - result.items.length,
    nextCursor: result.page.nextCursor,
    truncated: result.page.truncated,
    expiresAtMs: share.expires_at_ms,
  });
}

/**
 * The anonymous direct link: a record share's one file, as a redirect.
 *
 * The request carries a link token and nothing else. A file member, or an
 * image or video whose share says `original`, redirects to its original,
 * signed through the share's {@link PublicFileGrant} after the stored
 * availability says the bytes are readable now. The route never restores an
 * archived original. Any other image or video redirects to the largest
 * display file the items page would show: an image's largest stand-in, or a
 * video's best playable stand-in, or its original as
 * {@link PublicFileGrant.forPlayback} allows.
 *
 * Read-only by construction, like the items page.
 */
async function handlePublicShareFile(
  linkToken: string,
  accountId: string,
  toClose: Array<() => Promise<void>>,
) {
  const opened = await openPublicShare(linkToken, accountId, toClose);
  if (!opened.ok) return publicFilePage(opened.status, `${opened.message}.`);
  const { share, db, grants, presence } = opened.opened;
  if (share.source_kind !== "record") {
    return publicFilePage(404, "This link does not exist or was turned off.");
  }
  const record = await loadPublicShareRecord(db, grants, share.record_id!);
  if (!record) return publicFilePage(404, "This link no longer shows anything.");

  let grant = PublicFileGrant.forRecord(share, record);
  if (grant === null) {
    const page = await loadPublicSharePage(
      db,
      grants,
      share,
      cloudLibrarySettings.standards(),
      undefined,
    );
    const missing = await presence.missing(page.displayFiles);
    const url = await signLargestStandIn(share, page, missing, async (display, key, type) => {
      const signed = await signPublicShareCloudFrontUrl(
        display,
        key,
        PUBLIC_SHARE_URL_TTL_SECONDS,
        publicFileResponse(share.title, record.originalFilename, {
          type: type ?? OTHER_TYPE_ID,
          isOriginal: false,
        }),
      );
      return signed.ok ? signed.url : null;
    });
    if (url !== null) return publicRedirect(url);
    grant = PublicFileGrant.forPlayback(share, record, hasDisplayStandIn(page, record, missing));
    if (grant === null) return publicFilePage(409, "This file has not finished uploading.");
  }

  const availability =
    (await loadAvailabilityForPage(db, [record], presence)).get(record.id) ??
    ({ state: "instant" } as const);
  switch (availability.state) {
    case "instant":
      break;
    case "archived":
    case "restoring":
      return publicFilePage(409, "This file is archived.");
    case "awaiting-upload":
      return publicFilePage(409, "This file has not finished uploading.");
    default:
      return publicFilePage(404, "This file is not in the cloud.");
  }
  const signed = await signPublicFileCloudFrontUrl(
    grant,
    record.objectStorageKey,
    PUBLIC_SHARE_URL_TTL_SECONDS,
    publicFileResponse(share.title, record.originalFilename, {
      type: record.type,
      isOriginal: true,
    }),
  );
  if (!signed.ok) return publicFilePage(404, "This link no longer shows anything.");
  return publicRedirect(signed.url);
}

/** An app's personal tables, for the library of the scope. A set has its own applier. */
async function buildAppSyncableSource(
  clientFactory: DatabaseClientFactory,
  hostname: string,
  region: string,
  { libraryId }: OwnScope | ViewScope,
  toClose: Array<() => Promise<void>>,
): Promise<{
  namespaces: DsqlAppSyncableNamespaceStore;
  applier: DsqlAppSyncableApplier;
  client: DatabaseClient;
}> {
  const client = await clientFactory.createClient({ hostname, region });
  toClose.push(() => client.end());
  const namespaces = new DsqlAppSyncableNamespaceStore(client);
  await namespaces.load();
  const applier = new DsqlAppSyncableApplier(client, namespaces, libraryId);
  return { namespaces, applier, client };
}

function isAccessDenied(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const name = err.name;
  if (name === "AccessDenied" || name === "Forbidden") return true;
  const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return status === 403;
}
