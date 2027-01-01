export type {
  AppSyncableRowEntry,
  AppSyncableApplier,
  AppSyncableApplyOutcome,
  AppSyncableMerge,
  AppSyncableSkipReason,
  AppSyncableWriteConditions,
  ScanCapableApplier,
  ScanSincePage,
  SyncTransport,
  FileSyncManifest,
  FileSyncEngine,
  TransferOutcome,
  ByteCoverageStore,
  ChangeEventType,
  ChangeEvent,
  ChangeListener,
  ChangeNotifier,
  SyncEngine,
  SyncEngineOptions,
  SelfCheckOptions,
  SyncStateStore,
  AppSyncableColumnInfo,
  AppSyncableTableInfo,
  EntryLink,
  AppSyncableNamespace,
  AppSyncableNamespaceStore,
  FileRecordRow,
  Watermarks,
  SyncExchangeRequest,
  SyncRecordItem,
  SyncExchangeResponse,
  ExchangeResult,
  ExchangeOptions,
  SyncOptions,
  SyncResult,
  CheckNowResult,
  UnstoredCause,
  UnstoredChange,
  VerifyResult,
  ResidencyDecider,
  ResidencyHooks,
  AcquireResult,
} from "./types.js";
export { COMMON_DATA_DIGEST_SCOPE, parseAppSyncableTables } from "./types.js";
export {
  computeCeilings,
  cutRound,
  scanBound,
  type RoundBudget,
  type RoundItem,
  type CutResult,
  type StreamTruncation,
} from "./round-cut.js";

export { exceedsTransaction } from "./store-change.js";

export {
  decideResidency,
  type RecordConstraints,
  type BlobCandidate,
  type ResidencyDecision,
  type ResidencyVerdict,
  type DecideResidencyInputs,
} from "./residency-policy.js";

export {
  createSqliteResidentSetIndex,
  type ReconcileReport,
  type ResidentArrival,
  type ResidentEntry,
  type ResidentSetIndex,
} from "./resident-set.js";

export {
  assessDurability,
  type ReplicaProbe,
  type ReplicaState,
  type ReplicaReport,
  type DurabilityVerdict,
  type DurabilityQuery,
} from "./durability.js";

export {
  scanForAcquirable,
  SCAN_PAGE_ROWS,
  type AcquisitionScanRequest,
  type AcquisitionScanResult,
  type AcquisitionCandidateSink,
  type AcquisitionConsideration,
} from "./acquisition-scan.js";

export {
  runAcquisition,
  ACQUISITION_PAGE_ROWS,
  type AcquisitionRequest,
  type AcquisitionOutcome,
} from "./acquisition.js";

export { createSqliteSyncStateStore } from "./sync-state-sqlite.js";
export { createChannelSyncStateStore } from "./sync-state-channel.js";
export { createCheckRecordStore } from "./check-record-store.js";
export { createChangeNotifier } from "./change-notifier.js";
export { advanceWatermark, mergeWatermarks, watermarkFor, selectUnseen } from "./watermarks.js";
export { createFileSyncEngine } from "./file-sync-engine.js";
export { createSyncEngine, blobCandidateForRecord } from "./sync-engine.js";
export { residencyOf, type RecordResidency, type RecordResidencyState } from "./residency.js";
export {
  createInProcessSyncTransport,
  createMemoryByteCoverageStore,
  type ByteWalkReport,
} from "./transports/in-process-transport.js";
export {
  createHttpSyncTransport,
  type HttpSyncTransportOptions,
} from "./transports/http-transport.js";
export { bytesInReply, roomBeside } from "./answer-size.js";
export {
  createSharedEntriesTransport,
  type SharedEntriesPart,
  type SharedEntriesTransport,
} from "./transports/shared-entries-transport.js";
/**
 * The remote side of blob transfer, over the same signed HTTP the transport
 * uses. Exported because a node that syncs metadata but cannot move bytes is
 * not syncing — and because the phone needs exactly this and lives outside
 * this workspace, which is why it moved here from `apps/local-data-server`.
 */
export {
  HttpObjectStorageAdapter,
  type HttpObjectStorageAdapterOptions,
  type UploadFile,
  type HashFileParts,
  type UploadFileRange,
  type MultipartUploadSession,
  type MultipartSessionStore,
  inMemoryMultipartSessions,
} from "./transports/http-object-storage.js";
export { localPartDigestsFor, type LocalPartDigests } from "./local-part-digests.js";
export { createHttpSyncHandler, type HttpSyncServerOptions } from "./transports/http-server.js";
export {
  SyncError,
  SyncRefusedError,
  SyncVersionMismatchError,
  syncVersionHeader,
  type SyncVersionUpdate,
} from "./errors.js";
export {
  createSyncVersionGate,
  type SyncVersionGate,
  type SyncVersionGateOptions,
  type SyncVersionGateState,
} from "./sync-version-gate.js";
export {
  sanitizeExchangeRequest,
  sanitizeWatermarkMap,
  InvalidExchangeRequest,
  DEFAULT_RESPONDER_MAX_ITEMS,
  DEFAULT_RESPONDER_MAX_BYTES,
  type SanitizeExchangeRequestOptions,
} from "./exchange-request.js";

export {
  createResidencyManager,
  residencyHooks,
  KEPT_GROUP,
  STARKEEP_LABEL_APP_ID,
  NO_CLOUD_LABEL_KEY,
  type ResidencyManager,
  type ResidencyManagerOptions,
  type FreeUpSpaceRequest,
  type FreeUpSpaceReport,
  type FreeUpSpaceItem,
  type FreeUpSpaceRefusal,
} from "./residency-manager.js";
export {
  reapDeleted,
  type ReapRequest,
  type ReapReport,
  type ReapedKey,
  type ReapRefusal,
  type ReaperDeps,
} from "./reaper.js";
export {
  proveCloudCopies,
  type DurabilityProof,
  type ProveCloudCopiesDeps,
} from "./free-up-space.js";
export {
  slotOccupant,
  tombstoneOf,
  admitIncomingStandIn,
  yieldSlotToIncoming,
} from "./stand-in-slots.js";
export {
  createLibrarySettings,
  type DeploymentSettingsCache,
  type LibrarySettings,
  type LibrarySettingsOptions,
  type LibrarySettingsStatus,
  type RetentionWindow,
} from "./library-settings.js";
export { createSqliteDeploymentSettingsCache } from "./deployment-settings-cache-sqlite.js";
export { advanceBytesWatermark, clampToRows } from "./file-rows.js";
export { planByteWindow, type ByteWindowPlan, type ByteWindowItem } from "./byte-window.js";
export {
  createUploader,
  createUploadTarget,
  uploadTierOf,
  shortKey,
  FAST_TIER_MAX_BYTES,
  UPLOAD_BATCH_SIZE,
  type Uploader,
  type UploaderStats,
  type UploaderTierStats,
  type UploaderTimers,
  type UploadTarget,
  type UploadItem,
  type UploadAnswer,
  type UploadBatchReport,
  type PresignedPut,
  type PresignUploadItem,
  type PresignUploadAnswer,
} from "./uploader.js";
export {
  createMemoryUploadQueueStore,
  createSqliteUploadQueueStore,
  deleteSqliteUploadQueueChannel,
  type UploadQueueStore,
  type UploadQueueEntry,
  type QueuedFile,
  type UploadTier,
} from "./upload-queue-store.js";
