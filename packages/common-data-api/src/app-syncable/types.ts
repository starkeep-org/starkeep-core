// Re-export the engine-agnostic app-syncable interfaces from sync-engine so
// callers can import them from @starkeep/common-data-api without knowing the
// internal layering.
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
} from "@starkeep/sync-engine";
