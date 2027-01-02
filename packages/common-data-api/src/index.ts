export type {
  ApiEndpointDefinition,
  ApiRequest,
  ApiResponse,
  ApiSubject,
  ApiHandler,
  ApiContext,
  ApiRouter,
  AppSpecificOperations,
  RowWriteResult,
  AppFileEntry,
  AppFileListing,
  CommonDataApi,
  CommonDataApiOptions,
  WebSocketConnection,
  ChangeEvent,
  ChangeNotifier,
} from "./types.js";

export { answerRowRequest } from "./app-syncable/row-requests.js";
export { createApiRouter } from "./api-router.js";
export { createCommonDataApi } from "./common-data-api.js";
export { parseQueryParams, type ParsedQueryParams } from "./helpers/query-params.js";
export { formatPaginatedResponse, type PaginatedApiResponse } from "./helpers/pagination.js";
export { ApiError, RouteNotFoundError, MethodNotAllowedError } from "./errors.js";

export { parseAppSyncableTables } from "@starkeep/sync-engine";

export type {
  AppSyncableColumnInfo,
  AppSyncableTableInfo,
  EntryLink,
  AppSyncableNamespace,
  AppSyncableNamespaceStore,
  AppSyncableApplier,
  AppSyncableApplyOutcome,
  AppSyncableMerge,
  AppSyncableSkipReason,
  AppSyncableWriteConditions,
  ScanCapableApplier,
  ScanSincePage,
  StreamTruncation,
  AppSyncableRowEntry,
  FileRecordRow,
} from "./app-syncable/types.js";
export {
  createAppSpecificFactory,
  CorruptFileIndexRowError,
  type AppSpecificFactoryOptions,
} from "./app-syncable/factory.js";
export { appFileListingJson } from "./app-syncable/file-listing.js";
export {
  refuseMisplacedConditions,
  rowRequestRefusal,
  rowWriteResponse,
  type RowWriteResponse,
} from "./app-syncable/row-write-response.js";
export { quoteIdent, validateTableName, RESERVED_COLUMN_NAMES } from "./app-syncable/validation.js";
export {
  FILE_RECORDS_TABLE,
  BYTE_COVERAGE_TABLE,
  NODE_WATERMARKS_TABLE,
  SHARED_FILES_TABLE,
  FILE_RECORDS_TABLE_INFO,
  FILE_RECORDS_COLUMNS,
  RESERVED_TABLE_NAMES,
  withFileRecordsTable,
  requireWellFormedFileIndexRow,
  type FileRecordsTableColumn,
} from "./app-syncable/reserved.js";
export {
  SYSTEM_COLUMNS,
  SYSTEM_COLUMN_NAMES,
  SOFT_DELETE_COLUMN,
  appSyncableTableInfo,
  laterFields,
  syncableIndexName,
  type DeclaredColumn,
} from "./app-syncable/columns.js";
export {
  sharedTableInfo,
  sharedTableToCreate,
  type DeclaredSharedTable,
} from "./app-syncable/shared-tables.js";
export * from "./query/index.js";
export {
  planStandInWrite,
  planOriginalFidelity,
  planFidelityReport,
  reconcileReportedFidelity,
  recordOriginalFidelity,
  markSelfCanonical,
  ORIGINAL_GONE,
  FIDELITY_RECORD_GONE,
  stampUnstampedOriginals,
  awaitsStamp,
  standInExists,
  liveStandIn,
  type StandInWritePlan,
  type StandInWriteRequest,
  type StandInWriteError,
} from "./stand-ins/write.js";
export {
  renderStandInSummary,
  resolveContentRead,
  parseSizeParam,
  type WireStandInSummary,
  type WireStandInSize,
  type SizeUrl,
  type ContentReadOutcome,
} from "./stand-ins/read.js";
export { replaceAndClearLabels } from "./common-records/label-changes.js";
export {
  planRecordDelete,
  applyRecordDelete,
  planRecordRestore,
  applyRecordRestore,
  RESTORE_SLOT_TAKEN,
  keepCanonicalOfArchivedOriginal,
  type DeletePlan,
  type RestorePlan,
} from "./stand-ins/delete.js";
export {
  evaluateArchiving,
  applyArchiveEvaluation,
  archiveTriggersFor,
  triggersThatCanAct,
  ARCHIVE_TAGS,
  type ArchiveEvaluation,
  type ArchiveAction,
  type ArchiveTrigger,
} from "./stand-ins/archiving.js";
export {
  pageBacklog,
  countBacklog,
  readableStandInTypes,
  BACKLOG_KINDS,
  type BacklogKind,
  type BacklogPage,
  type BacklogCount,
} from "./stand-ins/backlog.js";
export {
  adapterRecordStore,
  answerCommonRecordRoute,
  clientErrorStatus,
  labelOnWire,
  planLabelWriteBatch,
  STAND_IN_METADATA_REFUSAL,
  type CommonRecordAnswer,
  type CommonRecordFiles,
  type CommonRecordRequest,
  type CommonRecordRouteContext,
  type CommonRecordStore,
} from "./common-records/routes.js";
