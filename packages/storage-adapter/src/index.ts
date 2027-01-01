export type { DatabaseAdapter } from "./database/adapter.js";
export {
  changeLiveRecord,
  putRecordMetadata,
  GUARDED_WRITE_ATTEMPTS,
  type RecordFacts,
} from "./database/live-record.js";
export type {
  Query,
  QueryResult,
  Filter,
  SortField,
  SortDirection,
  BatchOperation,
  BatchOptions,
  BatchResult,
  Transaction,
  LabelUpsert,
  LabelRetraction,
  LabelValueReplacement,
  FindByLabelQuery,
  FindByLabelResult,
  StoredAvailability,
  RecordTypeCount,
} from "./database/types.js";

export {
  encodeLabelScanCursor,
  decodeLabelScanCursor,
  compareLabelScanOrder,
  isAfterLabelScanCursor,
  type LabelScanCursor,
} from "./database/label-cursor.js";

export {
  encodeQueryCursor,
  decodeQueryCursor,
  orderSignature,
  compareOrderKey,
  type QueryCursor,
  type QueryCursorKey,
  type QueryCursorValue,
  type OrderKey,
} from "./database/query-cursor.js";

export {
  QueryParseError,
  type AppColumnInfo,
  type AggregateFn,
  type AggregateQuery,
  type AggregateQueryResult,
  type AggregateTerm,
  type OrderTerm,
  type PageToken,
  type ParsedQuery,
  type ParsedQueryResult,
  type Predicate,
  type QueryParams,
  type QueryTableSchema,
  type QueryValue,
  type RowQuery,
  type RowQueryResult,
  type WhereClause,
  type WhereTerm,
  type ColumnRef,
  type CompareOp,
  type CompareTerm,
  type ExistsTerm,
  type InSubqueryTerm,
  type JoinSpec,
  type Subquery,
  isWhereClause,
  literalWhere,
  LIKE_ESCAPE_CHAR,
  type SoftDeletedScope,
} from "./database/app-query-types.js";

export {
  appOrderSignature,
  encodePageToken,
  decodePageToken,
  pageTokenFrom,
} from "./database/app-page-token.js";

export {
  buildAppRowQuery,
  buildAppAggregateQuery,
  collectRowPage,
  collectAggregatePage,
  orderKeyAlias,
  isOrderKeyAlias,
  stripOrderKeys,
  outputColumns,
  RESPONSE_BUDGET_BYTES,
  SQLITE_APP_QUERY_DIALECT,
  POSTGRES_APP_QUERY_DIALECT,
  type AppQueryDialect,
  type AppQueryDb,
  type BuildOptions,
} from "./database/app-query.js";

export {
  commonDataQuerySchema,
  commonDataQueryTableName,
  commonDataQueryExcludesSoftDeleted,
  commonDataQueryDiscriminant,
  withDeclaredProjection,
  type CommonDataQueryTarget,
  type CommonDataQueryDialect,
} from "./database/common-data-query-schemas.js";

export { runInMemoryQuery } from "./database/app-query-memory.js";

export {
  buildRecordSelect,
  buildRecordCount,
  buildRecordTypeCounts,
  cursorKeysFrom,
  nextCursorFrom,
  orderingFor,
  orderValueAlias,
  isVirtualOrderField,
  type RecordDb,
  type RecordDialect,
} from "./database/record-queries.js";

export { rowToLabel, labelToRow, type LabelRow } from "./database/label-row.js";

export {
  planFindByLabel,
  labelPageFrom,
  emptyLabelPage,
  DEFAULT_FIND_LIMIT,
  LABEL_QUERY_TARGET,
  type LabelFindPlan,
} from "./database/label-find.js";

export { loadVariantCandidatesForPage } from "./database/variant-queries.js";
export { loadStandInsForPage, loadStandInSummariesForPage } from "./database/stand-in-queries.js";

export {
  loadMetadataForRecords,
  applyRecordMetadata,
  deleteRecordMetadata,
  restoreRecordMetadata,
  type MetadataSubject,
} from "./database/metadata-sync.js";

export {
  buildLabelUpsert,
  buildLabelSnapshotUpsert,
  buildLabelSnapshotUpserts,
  buildLabelUpserts,
  buildLabelRetraction,
  buildLabelValueReplacementTombstone,
  buildTombstoneLabelsForRecord,
  buildRestoreLabelsForRecord,
  buildLabelsByRecordIds,
  buildGetLabel,
  buildLabelsByKeys,
  type LabelKey,
  buildQueryLabels,
  paginateLabelScan,
  groupLabelsByRecordId,
  DEFAULT_SCAN_LIMIT,
  type LabelDb,
  type LabelDialect,
} from "./database/label-queries.js";

export {
  applyRepairFloors,
  armRepairFloors,
  bucketsPeerIsMissing,
  buildBucketDigest,
  digestIsScoped,
  foldDigestScopes,
  mergeDigestBuckets,
  repairFloorsFor,
  scopeDigestBuckets,
  toDigestBuckets,
  totalRows,
  DEFAULT_BUCKET_PREFIX_LENGTH,
  type DigestBucket,
  type RepairFloor,
  type RepairFloors,
  type DigestDb,
} from "./database/digest-queries.js";

export {
  buildMeasureSinceForNode,
  buildNodeWatermarks,
  buildReadThroughForNode,
  buildScanSinceForNode,
  collectSince,
  measureSince,
  planNodeScans,
  type MeasuredPage,
  type MeasuredRow,
  type NodeScan,
  type SinceDb,
  type SincePage,
} from "./database/since-queries.js";

export {
  buildChangeMarks,
  buildChangeScan,
  changeScopeClauses,
  collectChanges,
  type ChangeMarks,
  type ChangeScope,
  type ChangesPage,
} from "./database/change-queries.js";

export {
  MissingFieldError,
  withoutUnknownFields,
  arrivingRowOf,
  buildRowProbe,
  buildStoredRowRead,
  buildStoredRowsRead,
  KEYS_WITH_EVERY_CONDITION,
  ROW_BYTES,
  classifySkippedWrite,
  fieldHlcsToStore,
  keyedWhereFor,
  probeKeyFor,
  requireInsertKey,
  requireKeyedWhere,
  rowToWireEntry,
  storedRowKey,
  storedRowOf,
  storedVersionOf,
  type ArrivingRow,
  type KeyedRowEntry,
  type StoredAppRows,
  type StoredRow,
  type RowSkipReason,
  withoutHiddenColumn,
  type RowWriteConditions,
} from "./database/app-syncable-rows.js";

export {
  appRowFields,
  arrivedFieldHlcs,
  mergeAppRows,
  recordFieldHlcs,
  fieldHlcsOf,
  fieldHlcsWith,
  hlcOfEachField,
  travellingVersion,
  validFieldHlcs,
  type AppRowMerge,
  type AppRowTable,
  type AppRowVersion,
} from "./database/app-row-merge.js";
export { bytesInReply } from "./database/reply-bytes.js";
export {
  OWN_ENTRY_MAX_BYTES,
  OWN_ENTRY_MAX_REQUEST_BYTES,
  OWN_TEXT_MAX_BYTES,
  OwnEntryTooLarge,
  requireOwnEntryFits,
} from "./database/own-entry-size.js";
export {
  EntryTooLarge,
  NotTheAuthor,
  ParentDeleted,
  ReadOnly,
  UnknownChangeRule,
  judgeSharedWrite,
  mayWriteAnyEntry,
  requireEntryFits,
  sharedEntryKey,
  sharedEntryValues,
  type SharedEntryWrite,
  writerInGroup,
  type SharedEntryWriter,
} from "./database/shared-entry-rules.js";

export type { RawDatabase, RawStatement } from "./database/raw-database.js";
export type { ObjectStorageAdapter } from "./object-storage/adapter.js";
export type {
  ByteRange,
  PutOptions,
  PutStreamOptions,
  GetResult,
  ListOptions,
  ListResult,
  SignedUrlOptions,
  SignedPutUrlOptions,
  MultipartUploadOptions,
  CompletedPart,
  ObjectFacts,
  ObjectAvailability,
} from "./object-storage/types.js";

export { sha256HexToBase64, sha256Base64ToHex } from "./object-storage/checksum.js";
export {
  MULTIPART_PART_BYTES,
  MULTIPART_THRESHOLD_BYTES,
  MULTIPART_MAX_PARTS,
  multipartPartCount,
  multipartPartSpan,
  partChecksumBase64,
  compositeSha256Checksum,
  compositePartCount,
  type FilePartDigests,
} from "./object-storage/multipart.js";
export {
  setHashFactory,
  hashFactory,
  type HashFactory,
  type IncrementalHash,
} from "./object-storage/stream-verify.js";

export {
  verifyingStream,
  collectStream,
  streamFromBytes,
  ChecksumMismatchError,
} from "./object-storage/stream-verify.js";

export {
  StorageError,
  ConnectionError,
  TransactionError,
  ObjectNotFoundError,
  FileUriTransferRefused,
  isStandInSlotConflict,
} from "./errors.js";

export { MockDatabaseAdapter } from "./mock/mock-database-adapter.js";
export { MockObjectStorageAdapter } from "./mock/mock-object-storage-adapter.js";

export * from "./migrations/index.js";
