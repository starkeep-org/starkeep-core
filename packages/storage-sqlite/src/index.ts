// `nodeSqliteDriver` is deliberately *not* re-exported here — it lives at
// `@starkeep/storage-sqlite/node`. Pulling it into this barrel would put a
// static `node:sqlite` import back in the graph and make the package
// unbundleable on React Native again. See `./node-driver.ts`.
export { SqliteDatabaseAdapter, type SqliteDriver } from "./adapter.js";
export { compiler as sqliteCompiler } from "./query-builder.js";
export type { SqliteDatabaseAdapterOptions } from "./adapter.js";
export { initializeLocalSchema, applyConnectionPragmas } from "./schema/bootstrap.js";
export {
  migrateLocalStore,
  readLocalLedger,
  LEDGER_TABLE,
  type LocalMigrateOptions,
  type LocalMigrateResult,
  type LocalMigrationEvent,
  type StoreCopies,
} from "./migrations/runner.js";
export { LOCAL_MIGRATIONS } from "./migrations/local.js";
export {
  appSyncableTableName,
  getAppSyncableNamespace,
  getSharedNamespace,
  sharedTablesJson,
  upsertAppSyncableNamespace,
  deleteAppSyncableNamespace,
  listAppSyncableNamespaces,
  SqliteAppSyncableNamespaceStore,
} from "./app-syncable/namespace.js";
export type { AppSyncableNamespace, AppSyncableTableInfo } from "./app-syncable/namespace.js";
export { registerAppSyncableNamespace } from "./app-syncable/register.js";
export { SqliteAppSyncableApplier } from "./app-syncable/apply.js";
export {
  countSharedCopies,
  countSharedRefusals,
  createSharedCopyTables,
  dropSharedCopies,
  emptyLog,
  endClosedCopies,
  listSharedRefusals,
  groupsInCopy,
  loadedGroups,
  newestSharedTime,
  removeSharedCopies,
  removeSharedRefusal,
  sharedCopyTableName,
  copiedTables,
  copyFor,
  sharedCopyAccess,
  type SharedCopy,
  type SharedCopyAccess,
  type SharedCopyCounts,
  type SharedCopyOwner,
  type SharedRefusal,
} from "./app-syncable/shared-copy.js";
export { listSharedPeople } from "./app-syncable/shared-people.js";
export {
  SharedCopyClosedError,
  SqliteSharedEntryApplier,
  readGroupsInCopy,
} from "./app-syncable/apply-shared.js";
export {
  buildSharedRequest,
  takeSharedAnswer,
  takeSharedRefusal,
  type SentSharedRequest,
  type SentSharedSets,
  type SharedAnswerOutcome,
  type SharedCopyPerson,
} from "./app-syncable/shared-sync.js";
export {
  createAppSyncableTables,
  createReservedFileRecordsTable,
  appSyncableNamespaceTables,
  type AppSyncableDeclaration,
  type SyncableTableDeclaration,
} from "./app-syncable/tables.js";
export {
  boundUserId,
  libraryUserSegment,
  checkLibraryBindable,
  commitLibraryBinding,
  libraryKeyColumns,
  LibraryBoundElsewhereError,
  type LibraryKeyColumn,
} from "./library-owner.js";
