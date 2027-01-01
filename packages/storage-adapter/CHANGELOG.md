# @starkeep/storage-adapter

## 0.16.0

### Minor Changes

- 9f5f8c3: `SharedEntryWriter` has the new required field `mayWrite`, and a write of a person who may only read throws `ReadOnly`. `loadGroupNamespace` answers the tables of an app whose entries belong to groups, and `readGroups` reads one of them over several groups.
- 7ba2a46: An app gets an error when it saves an entry of its own data that is too large for the cloud. One text holds at most 1 MB, and one entry at most 2 MB. A larger save answers 400 with the code `entry-too-large` on a computer, in a browser's offline copy and in the cloud, and stores nothing. Before, a computer or a browser stored the entry, and the app's later entries never reached the cloud. An app shows the sentence in `error` and keeps the typed text. An entry that is too large already can still get shorter, and the app can delete it. `requireOwnEntryFits` holds the rule for both stores, and `rowRequestRefusal` makes the answer.
- 948a89b: The functions for shared entries answer the new `reason` `not-allowed` for an account that may not use the app. Before, such an account got `other`. `SyncRefusedError` names the code of the cloud's answer as `cloudCode`, and `answerRowRequest` of `@starkeep/common-data-api` answers a request for an app's rows alike in the cloud and on a computer.

  The packages hold the parts of a later copy of shared entries in the browser. No part of Starkeep uses them yet, and their functions may still change. The migration `0005_app_shared_copies` adds two empty tables for the copies. A manifest with `"offline": true` on a shared table does not install.

- 6255e02: A signed link can bind more. `getSignedPutUrl` takes `contentLength`, the exact number of bytes that the link stores. `getSignedUrl` takes `responseContentType` and `responseContentDisposition`, the headers of the answer. Links without the new options stay as they were.
- 8f85778: A sync engine can compare its rows with the peer by itself. With the new option `selfCheck`, `sync()` runs the comparison of `checkNow()` at its end when a check is due: every 7 days, or every 30 days for a channel above 50,000 rows, plus up to 20 random hours. The next sync repairs what is missing on either side. The option is off by default, and only the local data server sets it.
  - A check never repairs before it judged, and a failed check never fails its sync.
  - `sync()` returns after its check, which adds two requests to the peer. A `signal` that aborts ends the check before the second one.
  - A peer can refuse a repair that a check started. The syncs then return `repairError` until the repair ends at the third refusal, and new rows still go out.
  - A check that nobody asked for repairs the same span at most once in 30 days. `checkNow()` repairs every span at once, as before.
  - These repairs send at most as many rows again in 30 days as the channel holds, or two pages in a small channel. A repair towards the peer offers only the files of the rows that it sends. `RepairFloor` marks it with the new optional field `ownFiles`. `checkNow()` has neither limit.
  - `SyncStateStore` has two new optional methods, `getCheckRecord` and `replaceCheckRecord`. A store without them gets no check of its own. The two SQLite stores implement them under the key `check` of the table `sync_state`, and `createCheckRecordStore` gives them to a store of your own.
  - With `selfCheck`, the tries of a change that does not get across survive a restart. A process that lives for two minutes can then name a loss beside such a change.

- 934cd4b: An app's long entries reach every device. An answer of the cloud now holds at most 3,000,000 bytes of rows, and the device asks again for the rest. Before, the cloud read up to 1,000 whole rows for one answer. When they passed 6 MB, the answer failed, and the app stopped syncing on that device in both directions. The cloud's update alone fixes this, and no device needs a new version.

  A store can offer two new methods, `measureSince` and `readThrough`, and then loads only the rows that an answer takes. A store without them needs no change: its answers keep the same limit, and it still loads up to 1,000 whole rows for each table.

### Patch Changes

- Updated dependencies [4a58345]
- Updated dependencies [9f5f8c3]
- Updated dependencies [948a89b]
- Updated dependencies [c960c13]
- Updated dependencies [89079e0]
- Updated dependencies [0b18f9f]
- Updated dependencies [ff93e65]
- Updated dependencies [54e3f08]
  - @starkeep/protocol-primitives@0.20.0

## 0.15.0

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
- Updated dependencies [e3d88ac]
- Updated dependencies [a0b258e]
  - @starkeep/protocol-primitives@0.19.0

## 0.14.0

### Minor Changes

- 4ff32a3: An app can ask a data server for every change since a value that the server gave it: `POST /data/records/changes` answers changed records, the ids of deleted ones and the next value. The answer includes changes that a slow device sends late, which `updated_after` skips. The cloud, a computer and a browser's offline copy answer the same question. A class that implements `DatabaseAdapter` must add `queryChanges`.
- 12da6be: The check of `verify()` names no loss for a change that is on its way. It asks both sides after the counts whether they owe the other a row, and judges only when neither does. The new field `VerifyResult.settled` says whether the check judged. When it is false, the check armed no repair, and a later try may say more. The check sends one more request, which any cloud that answers the check understands.

  The new method `SyncEngine.checkNow()` is the check for a person who waits. It makes up to five tries with a sync between two of them. "Check now" in Admin calls it and says "changes still moving" when somebody keeps writing.

  `checkNow()` waits for rows that move, and never for rows that stand still. A row stands still when three tries at least a minute apart did not bring it across, because the cloud refuses the row or because this node cannot store it. Such a row counts as missing, and so does a new row that waits behind it. The new option `SyncEngineOptions.monotonicNow` sets the clock for tests.

  The numbers of a check count rows, not spans of about three days. The field `VerifyResult.divergentBuckets` is now `missingAtPeer`. `missingLocally`, `pendingUpload` and `pendingDownload` keep their names. `bucketsPeerIsMissing()` returns the number of missing rows as the count of each bucket.

  `raiseInboundFloors()` of the storage adapter is gone. A check arms no repair while one moves, so `armRepairFloors()` serves both directions, and a repair that one row holds no longer keeps an older lost row from coming back.

  A repair ends also beside a row that stands still. A round with a repair leaves such rows to the next round, so the first sync after a check sends the damaged span once, and each later sync sends only the rows that stand still.

- 30919ab: A repair that `verify()` arms stays small. It moves the rows of the damaged spans and at most one more page, in both directions. Before, one lost row made the device send or fetch almost every later row again. `SyncStateStore` keeps its methods, and a stored repair may now hold three more fields, `end`, `offered` and `refusals`. An older version ignores them.

  A repair that the cloud does not take no longer stops the later uploads. When a push that holds a repair fails, the same round runs again without the repair, and the new rows go out. The next sync tries the repair again. A repair that the cloud refuses in three syncs in a row ends. A busy cloud (429, 503) and a push without an answer from the cloud itself never count. Before, one row that the cloud never takes, such as a label with a zero byte, stopped every later upload after a check.

  The HTTP transport throws the new `SyncRefusedError` when the cloud itself answers with an error. The new field `SyncResult.repairError` says why a sync left a repair behind. A host that waits for changes has to schedule another sync then.

  The new engine option `repairAuthor` names the one author whose rows a repair sends back to the cloud. The browser copy of `@starkeep/app-client` sets the option, because the cloud refuses a browser's push that holds another device's rows.

  A restart no longer asks the cloud about the files of a repair again. A repair by single calls of `exchange()` brings the files back too.

- 9091512: The stores record when each field of an app's row changed, in the platform's new column `_starkeep_field_hlcs`. Sync does not use the times yet: the later change to a row still replaces the whole row.

  Migration `0003_field_hlcs` adds the column to every table that an app declared in a SQLite store, and an app's install creates it. `AppSyncableTableInfo.fieldHlcs` says that a table has the column, and `AppSyncableRowEntry.fieldHlcs` carries the value beside the row. No read returns the column, no query or write can name it, and an app's manifest cannot declare it.

  An upgrade that reaches a store behind a later one now prints "added upgrade <id>" instead of the same upgrade twice.

  In the cloud, an app's read runs again when an upgrade changed a table in between, instead of failing.

- e1ee939: Sync merges two versions of an app's row field by field. Changes to different fields of one row on two devices both survive, and the later change of one field wins. A deletion holds against an edit that had not heard of it, also when the edit is later.

  `AppSyncableApplier.apply` takes a third argument with the node's clock and then merges a peer's row where the table has the mark `fieldHlcs`. Its outcome names the HLC of a merged row. The new method `readStored`, optional for an applier, reads the stored rows of an exchange at once. The exchange's answer names in `mergedTables` the tables that the responder merges, and a device merges only those. `mergeAppRows` answers `changes` instead of a whole `row`.

  `SYNC_PROTOCOL_VERSION` stays 2. While the cloud or a device runs an older version, the later change to a row can still replace the whole row.

- 392d787: A node stores each change that it makes itself whole or not at all. A deletion or a restore of a photo with its previews, their labels and their metadata, a new photo with its capture time and preview, metadata that an app adds later, and a request that replaces one label and clears another each take one transaction. Before, a device that synced in between, or a server that stopped in between, kept a part of the change for good. The cloud and a computer take part with this release, and a browser's offline copy with the next build of its app.

  The cloud refuses to delete or to restore a photo when the photo and its previews have too many labels for one transaction of its database, which changes at most 3,000 rows and 10 MB. A deletion passes with about 1,400 labels with the longest values, or with about 2,600 short ones. The routes answer 409 with the error `TooManyLabels` and store nothing. Before, such a deletion answered 500 and left the photo deleted with live labels. A computer deletes and restores such a photo, and its sync brings the change to the cloud.

  Two deletions of one photo at the same moment no longer leave its labels with another time than the photo. Before, a later restore brought the photo back without its labels.

  A label that arrives while its photo is deleted no longer differs between the cloud and a device. `tombstoneLabelsForRecord` leaves a label with a later change than the deletion live, as it leaves a label that arrives after the deletion.

  `batch` of the Aurora DSQL store refuses more than 3,000 rows with the error code `54000` and the text `transaction row limit exceeded`, as the database does. The shared metadata route and `putMetadata` of the SDK write nothing for a deleted record. A request that replaces some labels and clears others, and is too large for one transaction, lands as two changes, one after the other. `setLabels` and `retractLabels` of the SDK store a call of any size in one transaction and split none, so a store with a limit refuses a call above it and stores nothing.

  A request to the cloud's route `data/labels/values` that only clears labels works. Before, a request whose entries all had empty `values` answered 500 and cleared nothing (STA-568). A computer answered such a request rightly.

  New exports: `replaceAndClearLabels` in `@starkeep/common-data-api`, `putRecordMetadata` in `@starkeep/storage-adapter`, and `exceedsTransaction` in `@starkeep/sync-engine`. `changeLiveRecord` takes further operations that land in its transaction.

- f7ef29a: `DatabaseAdapter.batch` stores a whole change in one transaction. Besides `put` and `delete`, a batch takes metadata (`putMetadata`, `tombstoneMetadata`, `restoreMetadata`), labels (`putLabels`, `upsertLabels`, `retractLabels`, `replaceLabelValues`, `tombstoneLabels`, `restoreLabels`) and the guarded record write `putSnapshot`. When the guard finds another version of the record, the store undoes the whole batch.

  `batch` now answers `{ stored, labels }`: whether the batch is stored, and which labels of `putLabels` won against the stored ones. The Aurora DSQL adapter refuses a batch that names more than 3,000 rows, its marks included, before the first statement. The error has the code `54000` and the words of the database's own refusal.

  **Breaking for a store of your own.** A class that implements `DatabaseAdapter` no longer compiles until its `batch` returns a `BatchResult` and handles the new operations. The suite `@starkeep/storage-adapter/conformance/batch` checks such a store. Callers of `batch` need no change.

- 974d6ca: The cloud stores a pushed change whole or not at all. Three labels that an app sets in one step, a deleted or restored photo with its labels, or a new photo with its capture time and preview now arrive in the cloud in one transaction. Before, another device that synced in between, or a cloud that stopped in between, kept a part of the change for good. The cloud's update protects devices on every version. A change of more than 2,500 rows, or one that passes the 10 MB of a transaction in Aurora DSQL, takes several transactions, and no device is sent any of its rows before the last one is stored.

  When the database refuses a value for good, such as a label with a zero byte or a metadata text above 1 MiB, the cloud stores the rest of the change without that label, or without the metadata that holds the value. The sync reports the error, and the later changes arrive.

  `DatabaseAdapter.batch` takes a second, optional parameter. `holdBack` names the time of a change and keeps the writer's marks in Aurora DSQL below it while its parts land. `raise` lifts the marks to that time with the last part. Other stores read the marks from the rows and ignore both. The transport now stores records and labels with `batch` only, so a store of your own that serves as the responder needs its `batch`.

- ed3d8e2: A photo is in the library or in the Trash by the member's last action, whichever devices had heard of it. An app's automatic write, such as recording measurements or a photo's size, no longer brings a deleted photo back. Only a restore, or adding the photo again after the deletion, does.

  `DataRecord` has a new optional field `liveSince`, the time at which a member last added or restored the record. The stores keep it in the new column `live_since`, and the row's change time at that write in `live_since_as_of`. Migration `0004_record_live_since` adds both columns to a SQLite store. The field stays absent on a row that an older version wrote last, also when a newer version wrote the row before.

  The final removal of a deleted photo's files waits for the retention window after the last change of the deleted record, not after the deletion.

  `putSnapshot(record, { replaces })` requires `replaces`, and no longer writes over a row because the new row is later. It writes only while the stored row still has the given change time, or, for `null`, while no row is stored, and `changeLiveRecord` reads, changes and writes a live record that way. `markSelfCanonical` and `recordOriginalFidelity` answer `null` when the record was deleted meanwhile; `ORIGINAL_GONE` and `FIDELITY_RECORD_GONE` are the refusals for that case.

### Patch Changes

- 35d5bc5: The `grant` step of a cloud migration documents its two placeholders, `{installer}` and `{drive}`.
- e0b2e65: A list ordered by capture time, and every public link, now works in the cloud for an app that may read only images, only videos, or neither. The query used to read the metadata of both, and the cloud database refused the whole query.

  A list with `variant` leaves out each derived copy of a type that the app may not read. Both data servers used to answer with a URL to its file.

- 17f0317: The code comments and the app-client README use Photos and a table of tasks as their examples. No behaviour changes.
- 95fe1f0: A sync that brings the cloud many photos at once no longer runs into the time limit of the cloud's function. The cloud stores up to 250 consecutive photos of one device in one transaction, so 1,000 photos take four transactions instead of 1,000. Each photo still arrives together with its metadata or not at all. When the database refuses the metadata of one photo, or another device changes one of the photos meanwhile, the others still arrive. After the page, the cloud decides about archiving only for photos that have a standard preview.

  `raise` of `DatabaseAdapter.batch` takes a list of times for each table instead of one time.

- Updated dependencies [35d5bc5]
- Updated dependencies [e462e1e]
- Updated dependencies [5e2c8db]
- Updated dependencies [967976e]
- Updated dependencies [9091512]
- Updated dependencies [17f0317]
- Updated dependencies [ed3d8e2]
  - @starkeep/protocol-primitives@0.18.0

## 0.13.1

### Patch Changes

- Updated dependencies [e3ddae4]
- Updated dependencies [7aceb38]
- Updated dependencies [c0fefcb]
  - @starkeep/protocol-primitives@0.17.0

## 0.13.0

### Minor Changes

- d584494: Names for the records every granted app reads say "common data" instead of "shared", without aliases. The stored names change with them: the object prefix, the database schema and tables, and the digest scope's wire value.
  - `@starkeep/protocol-primitives`: `sharedObjectPrefix` is now `commonDataObjectPrefix`, which returns `common-data/<userId>/`, and `categoryFromSharedObjectKey` is `categoryFromCommonDataObjectKey`.
  - `@starkeep/storage-adapter`: `DatabaseAdapter.queryShared` is now `queryCommonData`, `SharedQueryTarget` is `CommonDataQueryTarget`, `SharedQueryDialect` is `CommonDataQueryDialect`, `sharedQuerySchema`, `sharedQueryTableName`, `sharedQueryExcludesSoftDeleted` and `sharedQueryDiscriminant` are `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryExcludesSoftDeleted` and `commonDataQueryDiscriminant`.
  - `@starkeep/sync-engine`: the `syncSharedRecords` option is now `syncCommonRecords`, and `SHARED_DIGEST_SCOPE` is `COMMON_DATA_DIGEST_SCOPE`, whose value is `"common-data"`.
  - `@starkeep/storage-aurora-dsql` and `@starkeep/storage-sqlite`: the adapters implement `queryCommonData`.

- d8d06fe: Every app's own cloud tables live in the schema `app_data`, and a table `notes` of the app `planner` is `planner__notes`. `@starkeep/protocol-primitives` exports `APP_DATA_SCHEMA`, `cloudAppTableName` and `cloudAppTable`, and `@starkeep/storage-aurora-dsql` no longer exports `appSchemaName`. Cloud migration `0003_app_data` moves the tables of an existing cloud. `@starkeep/storage-adapter` gains the migration step `gatherAppTables` and the error code `CANNOT_RUN`, for a migration that refuses before any change. SQLite stores refuse the step.
- 84204f1: A migration can rename a schema or an index and move stored files. A program that opens an existing SQLite store passes `migrate.objects`, which moves the store's files, or `"none"` for a store without files. Without either, a migration that moves files refuses before any change.

### Patch Changes

- ebd4dd9: `@starkeep/shared-space-api` is renamed to `@starkeep/common-data-api`, and continues its version line. Its exports are renamed without aliases: `createSharedSpaceApi` is now `createCommonDataApi`, `SharedSpaceApi` is `CommonDataApi`, `SharedSpaceApiOptions` is `CommonDataApiOptions`, `SharedQueryPlan` is `CommonDataQueryPlan`, `answerSharedRecordRoute` is `answerCommonRecordRoute`, and `SharedRecordRouteContext`, `SharedRecordAnswer`, `SharedRecordFiles`, `SharedRecordRequest` and `SharedRecordStore` are `CommonRecordRouteContext`, `CommonRecordAnswer`, `CommonRecordFiles`, `CommonRecordRequest` and `CommonRecordStore`. Its re-exports from `@starkeep/storage-adapter` take that package's new names: `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryDiscriminant`, `commonDataQueryExcludesSoftDeleted` and `CommonDataQueryTarget`. The other packages depend on, or mention, the new package name.
- Updated dependencies [ebd4dd9]
- Updated dependencies [d584494]
- Updated dependencies [d8d06fe]
- Updated dependencies [1df3c60]
- Updated dependencies [11aa210]
- Updated dependencies [613acfe]
- Updated dependencies [803d9f1]
- Updated dependencies [b144161]
  - @starkeep/protocol-primitives@0.16.0

## 0.12.0

### Minor Changes

- e39dfd9: Versioned migrations: `defineMigration` checks a migration of typed steps (`baseline`, `createTable`, `createIndex`, `addColumn`, `backfill`, `grant`, `renameTable`, `renameColumn`, `rewriteKeyPrefix`) and refuses a breaking one that does not declare `pendingChanges`. `compareLedger` judges a store's ledger against the migrations a build knows as current, behind, ahead by additive migrations, or ahead by a breaking one. The message functions give the lines and refusals that the runners, the data servers and the CLI print.
- e389a41: `@starkeep/protocol-primitives` exports `utf8Encode`, `utf8Decode`, `base64Encode`, `base64Decode`, `base64UrlEncode`, `base64UrlDecode`, `bytesToHex` and `hexToBytes`. They use no host global, so they run in Node, under Hermes and in a browser, and they produce exactly what `Buffer` produces.

  `@starkeep/storage-adapter` no longer calls `Buffer`, so a paged row query works in a browser. Page tokens keep their format, and a token minted by an earlier version still decodes. `collectStream` and `MockObjectStorageAdapter.get` now return a plain `Uint8Array` instead of a `Buffer`; decode text with `utf8Decode` or `TextDecoder` instead of calling `.toString()`.

### Patch Changes

- 527ce1f: `@starkeep/storage-sqlite/browser` exports `createWasmSqliteDriver`, a `SqliteDriver` over the SQLite WebAssembly build, and `openSahPool`, which keeps databases in the origin-private file system from a dedicated worker. The driver caches compiled statements in a bounded LRU, because the WebAssembly heap never frees a statement on its own. `@sqlite.org/sqlite-wasm` is an optional peer dependency: install it only for the browser entry.

  `@starkeep/storage-adapter`'s query conformance cases carry an optional `nodeOnly` flag. The process-zone case sets it, so a suite that runs in a browser can skip that case.

- Updated dependencies [1f7a25f]
- Updated dependencies [78f3051]
- Updated dependencies [442b10a]
- Updated dependencies [1e7d960]
- Updated dependencies [e389a41]
- Updated dependencies [923357e]
  - @starkeep/protocol-primitives@0.15.0

## 0.11.2

### Patch Changes

- Updated dependencies [0ae7ac2]
- Updated dependencies [1ebfee8]
  - @starkeep/protocol-primitives@0.14.0

## 0.11.1

### Patch Changes

- Updated dependencies [1a883ca]
  - @starkeep/protocol-primitives@0.13.0

## 0.11.0

### Minor Changes

- 00a78b5: The app row query gains a `join` parameter, column operands (`{"eq":{"col":"<table>.<column>"}}`), `exists` and `not_exists` subqueries, `in` and `not_in` with a subquery, an explicit `eq` and a literal `not_in`. Joined columns come back under qualified keys such as `"tasks.title"`, and a query with `join` must name its columns in `select`. `order` gains a JSON spelling, `[{"col":"tasks.due","dir":"desc","nulls":"first"}]`, which can name a joined column. The flat spelling, `due.desc`, still parses for columns of the queried table, but it is deprecated: both data servers answer it with a `Deprecation` header and log one line per app. `flatOrderDeprecation` and `isFlatOrder` are new exports of `@starkeep/shared-space-api`. The manifest validator refuses the column names `exists` and `not_exists`, two tables with one name, and two columns with one name in one table. `parseQuery` takes an optional `{ tables }` argument that enables the multi-table forms; without it, they are refused.

## 0.10.0

### Minor Changes

- 7add5da: The sync apply path decides last-writer-wins inside its writes. `DatabaseAdapter.putSnapshot` is an upsert that replaces a row only with a strictly later `updatedAt`, and `putLabel` has the same guard; both resolve `true` when they wrote and `false` when a newer row was kept. Before this, the apply paths compared HLCs with a `get` and then wrote with an unconditional upsert in a separate transaction, so a concurrent round could land a newer row in between and the older write replaced it, after the newer one had raised its author's coverage. The responder and the requester now write through these methods and re-read the row when a write is kept out, and the requester no longer announces or counts a record whose snapshot was kept out. On DSQL the coverage raise is issued either way and records nothing after a skipped write. `put` keeps its unconditional behaviour for the local write paths. An adapter implementing `DatabaseAdapter` outside this repository needs a `putSnapshot`, and its `putLabel` must return a boolean.

### Patch Changes

- Updated dependencies [4838b92]
  - @starkeep/protocol-primitives@0.12.0

## 0.9.0

### Minor Changes

- 1460d5c: A record keeps its source file's own dates. `DataRecord` gains `originalCreatedAt` and `originalUpdatedAt`, ISO 8601 strings or null, and `createDataRecord` takes both as optional input. Both stores add the `original_created_at` and `original_updated_at` columns, and an existing SQLite database or DSQL cluster gains them when the data server starts. The records grammar can filter and order on both columns. Only the local folder watcher fills them, from the file's birth time and modification time.
- 5b57fa3: Row writes report what they did. `AppSyncableApplier.apply` takes optional write conditions and returns the changed-row count, plus a skip reason (`live`, `deleted`, `missing`, `stale` or `superseded`) for an app's own write that changed nothing. `superseded` marks a write that lost last-writer-wins to a newer stamp, and every route answers it with 409. `insertRow` accepts `ifAbsent`, which counts a deleted row as present. `updateRow` and `deleteRow` accept `ifUpdatedAt` for compare-and-set. All three return a `RowWriteResult` in place of a bare number. An update or a key-only delete now matches live rows only, so a patch no longer lands on a tombstone and a repeated delete no longer re-stamps one. `rowWriteResponse` maps a result to the HTTP status both data servers answer with, and its 404 carries `skipped: "missing"` so a client can tell a missing row from a missing route. `refuseMisplacedConditions` refuses a condition the route does not take, such as `ifUpdatedAt` on a `POST`, and both data servers answer it with 400. Both appliers take `probeKeyFor` and `requireInsertKey` from storage-adapter. `appSyncableWriteConformance` holds the cases each SQL applier runs.

### Patch Changes

- Updated dependencies [380bb3f]
- Updated dependencies [1460d5c]
  - @starkeep/protocol-primitives@0.11.0

## 0.8.3

### Patch Changes

- Updated dependencies [a3a8ca5]
  - @starkeep/protocol-primitives@0.10.0

## 0.8.2

### Patch Changes

- Updated dependencies [8dbd1c4]
  - @starkeep/protocol-primitives@0.9.0

## 0.8.1

### Patch Changes

- Updated dependencies [39e3d86]
  - @starkeep/protocol-primitives@0.8.0

## 0.8.0

### Minor Changes

- 317a926: The DSQL adapter and applier read sync coverage from per-author watermark tables instead of grouping every row the user owns. `shared.node_watermarks_records`, `shared.node_watermarks_labels` and each app schema's `_starkeep_node_watermarks` hold, per user, author and type or table, the highest `updated_at` that has landed. Every write to a synced table now runs in a transaction that raises its authors' entries from the rows it wrote. An entry never decreases, so an author whose rows were all superseded keeps its coverage. Each adapter and applier instance reads each table once until its next write.

  `guardNodeWatermarks` wraps a client and refuses a synced write outside a transaction, a commit that skipped its raise, any other write to the watermark tables, and savepoints. A type-scoped adapter narrows the watermark tables by type, as it narrows records and labels. The owner scope now accepts an `insert … select` into an owned table and selects the user in the owner column. An installed app whose watermark table is missing throws from `getNodeWatermarks`, so the exchange reports incomplete coverage rather than none. The DSQL bytes-watermark store's `save` now replaces the stored map, as the memory store does, by deleting the rows of authors the map omits.

  `shared-space-api` exports `NODE_WATERMARKS_TABLE` and reserves the name. `storage-adapter` replaces `buildLabelNodeWatermarks` with `buildNodeWatermarks`, which serves the grouped reads SQLite still uses. The type scope narrows labels by their denormalized `record_type` instead of a semi-join to records.

## 0.7.1

### Patch Changes

- Updated dependencies [18b7a5f]
  - @starkeep/protocol-primitives@0.7.0

## 0.7.0

### Minor Changes

- fcd80e9: The cloud signs no URL for a shared file that has not reached S3. `RecordAvailability` gains `awaiting-upload`, stand-in sizes and variant candidates carry `awaiting_upload: true` in place of a URL, and the single-record reads answer `409 AwaitingUpload`. `VariantCandidate` carries the child's `updatedAt`, which the cloud compares with Drive's bytes watermark. `verify()` reports `filesOwed` and `filesOwedCapped`: the files the peer is still owed, since rows now reach it ahead of their files.

### Patch Changes

- Updated dependencies [fcd80e9]
  - @starkeep/protocol-primitives@0.6.0

## 0.6.0

### Minor Changes

- e362220: Resumable multipart upload for large files. A node that supplies `hashFileParts` and `uploadFileRange` to `HttpObjectStorageAdapter` sends files above 64 MiB as fixed 16 MiB parts, each pinned to its SHA-256, and resumes an interrupted upload from the parts it already sent. The whole-file SHA-256 stays the content hash and the key. "Free up space" proves a multipart object by rehashing the local copy into the same composite checksum S3 stores.

## 0.5.0

### Minor Changes

- Publish the engine changes made since the 0.4 package set (2026-08-02) and the 0.3 set (2026-07-29), which went unpublished: sync in bounded rounds with a delta scan, and the residency fixes; content-addressed shared records keyed on parent, filename and hash; metadata that syncs with its record; the shared query grammar; stand-ins and the reduced storage settings; record deletion, the deleted feed and blob reclamation; rows that travel ahead of their files; and per-user object keys, user-scoped cloud statements and device sign-in. Most of these change the wire format or the stored layout, so every node must run this set together.

### Patch Changes

- Updated dependencies
  - @starkeep/protocol-primitives@0.5.0
