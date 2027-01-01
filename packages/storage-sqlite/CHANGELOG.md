# @starkeep/storage-sqlite

## 0.15.0

### Minor Changes

- 7ba2a46: An app gets an error when it saves an entry of its own data that is too large for the cloud. One text holds at most 1 MB, and one entry at most 2 MB. A larger save answers 400 with the code `entry-too-large` on a computer, in a browser's offline copy and in the cloud, and stores nothing. Before, a computer or a browser stored the entry, and the app's later entries never reached the cloud. An app shows the sentence in `error` and keeps the typed text. An entry that is too large already can still get shorter, and the app can delete it. `requireOwnEntryFits` holds the rule for both stores, and `rowRequestRefusal` makes the answer.
- 948a89b: The functions for shared entries answer the new `reason` `not-allowed` for an account that may not use the app. Before, such an account got `other`. `SyncRefusedError` names the code of the cloud's answer as `cloudCode`, and `answerRowRequest` of `@starkeep/common-data-api` answers a request for an app's rows alike in the cloud and on a computer.

  The packages hold the parts of a later copy of shared entries in the browser. No part of Starkeep uses them yet, and their functions may still change. The migration `0005_app_shared_copies` adds two empty tables for the copies. A manifest with `"offline": true` on a shared table does not install.

### Patch Changes

- 9f5f8c3: `SharedEntryWriter` has the new required field `mayWrite`, and a write of a person who may only read throws `ReadOnly`. `loadGroupNamespace` answers the tables of an app whose entries belong to groups, and `readGroups` reads one of them over several groups.
- Updated dependencies [4a58345]
- Updated dependencies [9f5f8c3]
- Updated dependencies [9f5f8c3]
- Updated dependencies [7ba2a46]
- Updated dependencies [948a89b]
- Updated dependencies [568309a]
- Updated dependencies [6255e02]
- Updated dependencies [c960c13]
- Updated dependencies [89079e0]
- Updated dependencies [0b18f9f]
- Updated dependencies [8f85778]
- Updated dependencies [934cd4b]
- Updated dependencies [ff93e65]
- Updated dependencies [54e3f08]
  - @starkeep/protocol-primitives@0.20.0
  - @starkeep/common-data-api@0.15.0
  - @starkeep/storage-adapter@0.16.0

## 0.14.0

### Minor Changes

- 5312365: The cloud answers a push with the version that won. A device that changed a row itself and missed a newer edit of the row offers its older version in every sync. The cloud now returns the newer record, label or app row with the answer, in the scope of the caller, and the device stores it and fetches its file. Before, the older version stayed on the device until a `verify()`. The cloud adds versions until the rows of the answer take 4,000,000 bytes, and `hasMore` asks for another round.

  `SyncExchangeRequest` has the new optional field `takesWinningVersions`. The sync engine sets it, and the cloud adds versions only to the answer of such a request. An older device or phone gets the same answers as before, and receives a missed edit after its update.

  A missed edit also arrives beside newer rows. When a version finds no place in an answer, `responderWatermarks` stops below its row, and the engine sends the rows from there on once more. The engine starts no push below the reported watermark, so own new rows go out and each sync ends, also when answers have no room or get lost. A `verify()` brings an edit when two answers in a row had no room for the first missing version, when an answer got lost beside a newer row, or when the cloud stored the older version before the edit. A sync that throws no longer affects a later `exchange()`.

  Rows that the cloud does not keep no longer stop a device's new rows. After three syncs in vain, only those rows wait, and they go out again together with a newer row of their writer. Before, every row of the writer stayed on the device until a `verify()` or a restart. `SyncResult.refusedAuthors` names the writers of the waiting rows, now also beside a file that does not download.

  `DatabaseAdapter` has the new method `getLabels`, which reads many labels by key. `ScanCapableApplier` has the new method `readRows`, optional for an applier, which returns each stored row of a push together with the pushed one. Its argument `room` answers how many bytes the caller still takes, and the store reads no more rows at once than fit there. Without `readRows`, the answer holds no app row beyond the scan. `buildStoredRowsRead` takes the table with the types of its columns instead of the names of its key columns, runs on Postgres only, and takes the columns to read as an optional argument. Another one asks for the size of each row as JSON, under `ROW_BYTES`. `ExchangeResult` no longer has the field `shippedHighWater`, which nothing reads.

- a0b258e: An app's table can gain fields after it was made. `AppSyncableTableInfo.added` lists such fields, and an empty one that nobody has set never wins over a value. Under one change time, a value wins over an empty field in every table. A row leaves such a field out when it travels. A value for a field that the table lacks is refused with `MissingFieldError`, which names the app, the table and the field, and sync offers the row again.

  An update of an app adds each new optional field to the tables on a computer. A browser's offline copy and a phone add the fields when the new version opens. The rows, the changes that wait for sync and the credentials stay. An update in the cloud adds the fields too, also to the tables of shared entries. An exchange that runs meanwhile reads the app's registry entry again, through the optional `AppSyncableNamespaceStore.load`.

  An update that a table cannot follow now stops before it changes anything: another type, another key, another required mark, a new required field, a new field with the name `user_id` or `node_id`, a table that turns from personal to shared or back, or a later version that leaves out a field. A step back to an older version may leave out an optional field. The new entry point `@starkeep/admin-manifest/table-changes` holds the check, `installLocal` throws `TableChangeError`, and `starkeep update` and Admin name the problem before they pull or install. `starkeep update` goes on with the other apps and ends with exit code 1. Before, an update with a changed type went through and the stored type stayed.

  `PG_RAW_PARSERS` and `applyPgTypeParsers` return a stored timestamp in canonical form.

  `PROTOCOL_VERSION` is 1.5.0. An app whose update adds a field declares `protocolMinVersion` 1.5.0.

### Patch Changes

- Updated dependencies [2b9d78a]
- Updated dependencies [c3344db]
- Updated dependencies [e3d88ac]
- Updated dependencies [5312365]
- Updated dependencies [a0b258e]
  - @starkeep/protocol-primitives@0.19.0
  - @starkeep/common-data-api@0.14.0
  - @starkeep/storage-adapter@0.15.0

## 0.13.0

### Minor Changes

- 4ff32a3: An app can ask a data server for every change since a value that the server gave it: `POST /data/records/changes` answers changed records, the ids of deleted ones and the next value. The answer includes changes that a slow device sends late, which `updated_after` skips. The cloud, a computer and a browser's offline copy answer the same question. A class that implements `DatabaseAdapter` must add `queryChanges`.
- 9091512: The stores record when each field of an app's row changed, in the platform's new column `_starkeep_field_hlcs`. Sync does not use the times yet: the later change to a row still replaces the whole row.

  Migration `0003_field_hlcs` adds the column to every table that an app declared in a SQLite store, and an app's install creates it. `AppSyncableTableInfo.fieldHlcs` says that a table has the column, and `AppSyncableRowEntry.fieldHlcs` carries the value beside the row. No read returns the column, no query or write can name it, and an app's manifest cannot declare it.

  An upgrade that reaches a store behind a later one now prints "added upgrade <id>" instead of the same upgrade twice.

  In the cloud, an app's read runs again when an upgrade changed a table in between, instead of failing.

- e1ee939: Sync merges two versions of an app's row field by field. Changes to different fields of one row on two devices both survive, and the later change of one field wins. A deletion holds against an edit that had not heard of it, also when the edit is later.

  `AppSyncableApplier.apply` takes a third argument with the node's clock and then merges a peer's row where the table has the mark `fieldHlcs`. Its outcome names the HLC of a merged row. The new method `readStored`, optional for an applier, reads the stored rows of an exchange at once. The exchange's answer names in `mergedTables` the tables that the responder merges, and a device merges only those. `mergeAppRows` answers `changes` instead of a whole `row`.

  `SYNC_PROTOCOL_VERSION` stays 2. While the cloud or a device runs an older version, the later change to a row can still replace the whole row.

- f7ef29a: `DatabaseAdapter.batch` stores a whole change in one transaction. Besides `put` and `delete`, a batch takes metadata (`putMetadata`, `tombstoneMetadata`, `restoreMetadata`), labels (`putLabels`, `upsertLabels`, `retractLabels`, `replaceLabelValues`, `tombstoneLabels`, `restoreLabels`) and the guarded record write `putSnapshot`. When the guard finds another version of the record, the store undoes the whole batch.

  `batch` now answers `{ stored, labels }`: whether the batch is stored, and which labels of `putLabels` won against the stored ones. The Aurora DSQL adapter refuses a batch that names more than 3,000 rows, its marks included, before the first statement. The error has the code `54000` and the words of the database's own refusal.

  **Breaking for a store of your own.** A class that implements `DatabaseAdapter` no longer compiles until its `batch` returns a `BatchResult` and handles the new operations. The suite `@starkeep/storage-adapter/conformance/batch` checks such a store. Callers of `batch` need no change.

- ed3d8e2: A photo is in the library or in the Trash by the member's last action, whichever devices had heard of it. An app's automatic write, such as recording measurements or a photo's size, no longer brings a deleted photo back. Only a restore, or adding the photo again after the deletion, does.

  `DataRecord` has a new optional field `liveSince`, the time at which a member last added or restored the record. The stores keep it in the new column `live_since`, and the row's change time at that write in `live_since_as_of`. Migration `0004_record_live_since` adds both columns to a SQLite store. The field stays absent on a row that an older version wrote last, also when a newer version wrote the row before.

  The final removal of a deleted photo's files waits for the retention window after the last change of the deleted record, not after the deletion.

  `putSnapshot(record, { replaces })` requires `replaces`, and no longer writes over a row because the new row is later. It writes only while the stored row still has the given change time, or, for `null`, while no row is stored, and `changeLiveRecord` reads, changes and writes a live record that way. `markSelfCanonical` and `recordOriginalFidelity` answer `null` when the record was deleted meanwhile; `ORIGINAL_GONE` and `FIDELITY_RECORD_GONE` are the refusals for that case.

### Patch Changes

- Updated dependencies [35d5bc5]
- Updated dependencies [35d5bc5]
- Updated dependencies [e462e1e]
- Updated dependencies [5e2c8db]
- Updated dependencies [e0b2e65]
- Updated dependencies [4ff32a3]
- Updated dependencies [12da6be]
- Updated dependencies [967976e]
- Updated dependencies [30919ab]
- Updated dependencies [9091512]
- Updated dependencies [e1ee939]
- Updated dependencies [392d787]
- Updated dependencies [f7ef29a]
- Updated dependencies [974d6ca]
- Updated dependencies [17f0317]
- Updated dependencies [ed3d8e2]
- Updated dependencies [95fe1f0]
- Updated dependencies [d2703ca]
  - @starkeep/protocol-primitives@0.18.0
  - @starkeep/storage-adapter@0.14.0
  - @starkeep/common-data-api@0.13.0

## 0.12.1

### Patch Changes

- Updated dependencies [e3ddae4]
- Updated dependencies [7aceb38]
- Updated dependencies [c0fefcb]
  - @starkeep/protocol-primitives@0.17.0
  - @starkeep/common-data-api@0.12.1
  - @starkeep/storage-adapter@0.13.1

## 0.12.0

### Minor Changes

- d584494: Names for the records every granted app reads say "common data" instead of "shared", without aliases. The stored names change with them: the object prefix, the database schema and tables, and the digest scope's wire value.
  - `@starkeep/protocol-primitives`: `sharedObjectPrefix` is now `commonDataObjectPrefix`, which returns `common-data/<userId>/`, and `categoryFromSharedObjectKey` is `categoryFromCommonDataObjectKey`.
  - `@starkeep/storage-adapter`: `DatabaseAdapter.queryShared` is now `queryCommonData`, `SharedQueryTarget` is `CommonDataQueryTarget`, `SharedQueryDialect` is `CommonDataQueryDialect`, `sharedQuerySchema`, `sharedQueryTableName`, `sharedQueryExcludesSoftDeleted` and `sharedQueryDiscriminant` are `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryExcludesSoftDeleted` and `commonDataQueryDiscriminant`.
  - `@starkeep/sync-engine`: the `syncSharedRecords` option is now `syncCommonRecords`, and `SHARED_DIGEST_SCOPE` is `COMMON_DATA_DIGEST_SCOPE`, whose value is `"common-data"`.
  - `@starkeep/storage-aurora-dsql` and `@starkeep/storage-sqlite`: the adapters implement `queryCommonData`.

- 613acfe: Migration `0002_common_data` moves every SQLite store to the common data layout: common data under `common_data_` tables, the platform's own tables under `platform_`, and files under `common-data/`. A program that opens an existing store passes `migrate.objects`. `libraryKeyColumns` covers the upload queue. A store that a run creates takes no copy before its breaking migrations.
- 84204f1: A migration can rename a schema or an index and move stored files. A program that opens an existing SQLite store passes `migrate.objects`, which moves the store's files, or `"none"` for a store without files. Without either, a migration that moves files refuses before any change.
- efc32a7: The copy before a migration that changes stored data is whole or absent. `migrate.copies`, a `StoreCopies`, replaces `migrate.backupPath`: it names the copy's path, begins a copy in a file of this run's own after it deletes what stopped runs left, and deletes and renames a file. On Node, `nodeStoreCopies` from `@starkeep/storage-sqlite/node` gives one. The runner renames the finished copy, replaces the copy that a stopped run left, and keeps the copy of another process that finished the upgrade meanwhile. A copy that fails stops the upgrade before any change. An upgrade that a full disk stops says to free some space and start again.

  A migration that moves stored files holds the store's write lock from the move to its end.

### Patch Changes

- ebd4dd9: `@starkeep/shared-space-api` is renamed to `@starkeep/common-data-api`, and continues its version line. Its exports are renamed without aliases: `createSharedSpaceApi` is now `createCommonDataApi`, `SharedSpaceApi` is `CommonDataApi`, `SharedSpaceApiOptions` is `CommonDataApiOptions`, `SharedQueryPlan` is `CommonDataQueryPlan`, `answerSharedRecordRoute` is `answerCommonRecordRoute`, and `SharedRecordRouteContext`, `SharedRecordAnswer`, `SharedRecordFiles`, `SharedRecordRequest` and `SharedRecordStore` are `CommonRecordRouteContext`, `CommonRecordAnswer`, `CommonRecordFiles`, `CommonRecordRequest` and `CommonRecordStore`. Its re-exports from `@starkeep/storage-adapter` take that package's new names: `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryDiscriminant`, `commonDataQueryExcludesSoftDeleted` and `CommonDataQueryTarget`. The other packages depend on, or mention, the new package name.
- d8d06fe: Every app's own cloud tables live in the schema `app_data`, and a table `notes` of the app `planner` is `planner__notes`. `@starkeep/protocol-primitives` exports `APP_DATA_SCHEMA`, `cloudAppTableName` and `cloudAppTable`, and `@starkeep/storage-aurora-dsql` no longer exports `appSchemaName`. Cloud migration `0003_app_data` moves the tables of an existing cloud. `@starkeep/storage-adapter` gains the migration step `gatherAppTables` and the error code `CANNOT_RUN`, for a migration that refuses before any change. SQLite stores refuse the step.
- Updated dependencies [ebd4dd9]
- Updated dependencies [d584494]
- Updated dependencies [d8d06fe]
- Updated dependencies [1df3c60]
- Updated dependencies [11aa210]
- Updated dependencies [613acfe]
- Updated dependencies [84204f1]
- Updated dependencies [803d9f1]
- Updated dependencies [b144161]
  - @starkeep/common-data-api@0.12.0
  - @starkeep/protocol-primitives@0.16.0
  - @starkeep/storage-adapter@0.13.0

## 0.11.0

### Minor Changes

- 527ce1f: `@starkeep/storage-sqlite/browser` exports `createWasmSqliteDriver`, a `SqliteDriver` over the SQLite WebAssembly build, and `openSahPool`, which keeps databases in the origin-private file system from a dedicated worker. The driver caches compiled statements in a bounded LRU, because the WebAssembly heap never frees a statement on its own. `@sqlite.org/sqlite-wasm` is an optional peer dependency: install it only for the browser entry.

  `@starkeep/storage-adapter`'s query conformance cases carry an optional `nodeOnly` flag. The process-zone case sets it, so a suite that runs in a browser can skip that case.

- f44f1cd: Every SQLite store now keeps a migration ledger, `platform_schema_migrations`. `SqliteDatabaseAdapter.init` runs `migrateLocalStore`: a new store runs `0001_baseline`, a store from before the ledger gets the columns earlier builds added and a stamp at `0001_baseline` with no row changed, and later migrations run in order, one transaction each. A store that matches no Starkeep layout, or that holds a breaking migration the build does not know, is refused before any change with a `MigrationError`. The adapter's new `migrate` option records the build, runs an app's own namespaced migrations after the platform's, and names where to copy the store before a breaking migration. The fresh-start contract is gone: the local schema changes only through new migrations.

### Patch Changes

- Updated dependencies [1f7a25f]
- Updated dependencies [78f3051]
- Updated dependencies [527ce1f]
- Updated dependencies [e39dfd9]
- Updated dependencies [442b10a]
- Updated dependencies [1e7d960]
- Updated dependencies [e389a41]
- Updated dependencies [3cb44e2]
- Updated dependencies [923357e]
  - @starkeep/protocol-primitives@0.15.0
  - @starkeep/storage-adapter@0.12.0
  - @starkeep/shared-space-api@0.11.0

## 0.10.2

### Patch Changes

- Updated dependencies [0ae7ac2]
- Updated dependencies [1ebfee8]
  - @starkeep/protocol-primitives@0.14.0
  - @starkeep/shared-space-api@0.10.2
  - @starkeep/storage-adapter@0.11.2

## 0.10.1

### Patch Changes

- Updated dependencies [1a883ca]
  - @starkeep/protocol-primitives@0.13.0
  - @starkeep/shared-space-api@0.10.1
  - @starkeep/storage-adapter@0.11.1

## 0.10.0

### Minor Changes

- 941c6fc: The local schema gains `retained_app_data`, which records an app's syncable tables and files once an uninstall keeps them. `deleteSqliteUploadQueueChannel` deletes one channel's upload-queue rows, for deleting an app's data on a node.
- 00a78b5: The app row query gains a `join` parameter, column operands (`{"eq":{"col":"<table>.<column>"}}`), `exists` and `not_exists` subqueries, `in` and `not_in` with a subquery, an explicit `eq` and a literal `not_in`. Joined columns come back under qualified keys such as `"tasks.title"`, and a query with `join` must name its columns in `select`. `order` gains a JSON spelling, `[{"col":"tasks.due","dir":"desc","nulls":"first"}]`, which can name a joined column. The flat spelling, `due.desc`, still parses for columns of the queried table, but it is deprecated: both data servers answer it with a `Deprecation` header and log one line per app. `flatOrderDeprecation` and `isFlatOrder` are new exports of `@starkeep/shared-space-api`. The manifest validator refuses the column names `exists` and `not_exists`, two tables with one name, and two columns with one name in one table. `parseQuery` takes an optional `{ tables }` argument that enables the multi-table forms; without it, they are refused.

### Patch Changes

- Updated dependencies [00a78b5]
  - @starkeep/storage-adapter@0.11.0
  - @starkeep/shared-space-api@0.10.0

## 0.9.0

### Minor Changes

- 7add5da: The sync apply path decides last-writer-wins inside its writes. `DatabaseAdapter.putSnapshot` is an upsert that replaces a row only with a strictly later `updatedAt`, and `putLabel` has the same guard; both resolve `true` when they wrote and `false` when a newer row was kept. Before this, the apply paths compared HLCs with a `get` and then wrote with an unconditional upsert in a separate transaction, so a concurrent round could land a newer row in between and the older write replaced it, after the newer one had raised its author's coverage. The responder and the requester now write through these methods and re-read the row when a write is kept out, and the requester no longer announces or counts a record whose snapshot was kept out. On DSQL the coverage raise is issued either way and records nothing after a skipped write. `put` keeps its unconditional behaviour for the local write paths. An adapter implementing `DatabaseAdapter` outside this repository needs a `putSnapshot`, and its `putLabel` must return a boolean.

### Patch Changes

- Updated dependencies [4838b92]
- Updated dependencies [7add5da]
  - @starkeep/protocol-primitives@0.12.0
  - @starkeep/storage-adapter@0.10.0
  - @starkeep/shared-space-api@0.9.1

## 0.8.0

### Minor Changes

- 1460d5c: A record keeps its source file's own dates. `DataRecord` gains `originalCreatedAt` and `originalUpdatedAt`, ISO 8601 strings or null, and `createDataRecord` takes both as optional input. Both stores add the `original_created_at` and `original_updated_at` columns, and an existing SQLite database or DSQL cluster gains them when the data server starts. The records grammar can filter and order on both columns. Only the local folder watcher fills them, from the file's birth time and modification time.
- 5b57fa3: Row writes report what they did. `AppSyncableApplier.apply` takes optional write conditions and returns the changed-row count, plus a skip reason (`live`, `deleted`, `missing`, `stale` or `superseded`) for an app's own write that changed nothing. `superseded` marks a write that lost last-writer-wins to a newer stamp, and every route answers it with 409. `insertRow` accepts `ifAbsent`, which counts a deleted row as present. `updateRow` and `deleteRow` accept `ifUpdatedAt` for compare-and-set. All three return a `RowWriteResult` in place of a bare number. An update or a key-only delete now matches live rows only, so a patch no longer lands on a tombstone and a repeated delete no longer re-stamps one. `rowWriteResponse` maps a result to the HTTP status both data servers answer with, and its 404 carries `skipped: "missing"` so a client can tell a missing row from a missing route. `refuseMisplacedConditions` refuses a condition the route does not take, such as `ifUpdatedAt` on a `POST`, and both data servers answer it with 400. Both appliers take `probeKeyFor` and `requireInsertKey` from storage-adapter. `appSyncableWriteConformance` holds the cases each SQL applier runs.

### Patch Changes

- Updated dependencies [380bb3f]
- Updated dependencies [1460d5c]
- Updated dependencies [5b57fa3]
  - @starkeep/protocol-primitives@0.11.0
  - @starkeep/storage-adapter@0.9.0
  - @starkeep/shared-space-api@0.9.0

## 0.7.0

### Minor Changes

- 48fedc2: `shared_app_registry` gains a nullable `source_dir` column, the folder an app was installed from. `initializeLocalSchema` adds the column to a registry created before it, so an existing local data server picks it up at its next start.

### Patch Changes

- Updated dependencies [a3a8ca5]
  - @starkeep/protocol-primitives@0.10.0
  - @starkeep/shared-space-api@0.8.1
  - @starkeep/storage-adapter@0.8.3

## 0.6.3

### Patch Changes

- c6fb61b: Both app-syncable appliers refuse a file-index row whose `created_at` is not a serialized HLC, through the new `requireWellFormedFileIndexRow`. The check covers a row a node registers itself and a row a peer pushes over sync. The sync engine treats the refusal as it treats any failed apply: the log names the row, the author's watermark holds, and the response lists the author in `haltedAuthors`.
- Updated dependencies [8dbd1c4]
- Updated dependencies [8dbd1c4]
- Updated dependencies [c6fb61b]
  - @starkeep/shared-space-api@0.8.0
  - @starkeep/protocol-primitives@0.9.0
  - @starkeep/storage-adapter@0.8.2

## 0.6.2

### Patch Changes

- Updated dependencies [39e3d86]
  - @starkeep/protocol-primitives@0.8.0
  - @starkeep/shared-space-api@0.7.1
  - @starkeep/storage-adapter@0.8.1

## 0.6.1

### Patch Changes

- 317a926: The DSQL adapter and applier read sync coverage from per-author watermark tables instead of grouping every row the user owns. `shared.node_watermarks_records`, `shared.node_watermarks_labels` and each app schema's `_starkeep_node_watermarks` hold, per user, author and type or table, the highest `updated_at` that has landed. Every write to a synced table now runs in a transaction that raises its authors' entries from the rows it wrote. An entry never decreases, so an author whose rows were all superseded keeps its coverage. Each adapter and applier instance reads each table once until its next write.

  `guardNodeWatermarks` wraps a client and refuses a synced write outside a transaction, a commit that skipped its raise, any other write to the watermark tables, and savepoints. A type-scoped adapter narrows the watermark tables by type, as it narrows records and labels. The owner scope now accepts an `insert … select` into an owned table and selects the user in the owner column. An installed app whose watermark table is missing throws from `getNodeWatermarks`, so the exchange reports incomplete coverage rather than none. The DSQL bytes-watermark store's `save` now replaces the stored map, as the memory store does, by deleting the rows of authors the map omits.

  `shared-space-api` exports `NODE_WATERMARKS_TABLE` and reserves the name. `storage-adapter` replaces `buildLabelNodeWatermarks` with `buildNodeWatermarks`, which serves the grouped reads SQLite still uses. The type scope narrows labels by their denormalized `record_type` instead of a semi-join to records.

- Updated dependencies [317a926]
  - @starkeep/storage-adapter@0.8.0
  - @starkeep/shared-space-api@0.7.0

## 0.6.0

### Minor Changes

- 18b7a5f: The code that creates an app's syncable tables from its manifest moves here from admin-installer, so a phone can run it. `createAppSyncableTables`, `createReservedFileRecordsTable`, `appSyncableNamespaceTables` and `registerAppSyncableNamespace` are exported, with the `AppSyncableDeclaration` and `SyncableTableDeclaration` types.

### Patch Changes

- Updated dependencies [18b7a5f]
  - @starkeep/protocol-primitives@0.7.0
  - @starkeep/shared-space-api@0.6.2
  - @starkeep/storage-adapter@0.7.1

## 0.5.3

### Patch Changes

- @starkeep/shared-space-api@0.6.1

## 0.5.2

### Patch Changes

- Updated dependencies [fcd80e9]
  - @starkeep/protocol-primitives@0.6.0
  - @starkeep/storage-adapter@0.7.0
  - @starkeep/shared-space-api@0.6.0

## 0.5.1

### Patch Changes

- Updated dependencies [e362220]
  - @starkeep/storage-adapter@0.6.0
  - @starkeep/shared-space-api@0.5.1

## 0.5.0

### Minor Changes

- Publish the engine changes made since the 0.4 package set (2026-08-02) and the 0.3 set (2026-07-29), which went unpublished: sync in bounded rounds with a delta scan, and the residency fixes; content-addressed shared records keyed on parent, filename and hash; metadata that syncs with its record; the shared query grammar; stand-ins and the reduced storage settings; record deletion, the deleted feed and blob reclamation; rows that travel ahead of their files; and per-user object keys, user-scoped cloud statements and device sign-in. Most of these change the wire format or the stored layout, so every node must run this set together.

### Patch Changes

- Updated dependencies
  - @starkeep/protocol-primitives@0.5.0
  - @starkeep/storage-adapter@0.5.0
  - @starkeep/shared-space-api@0.5.0
