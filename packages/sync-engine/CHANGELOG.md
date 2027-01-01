# @starkeep/sync-engine

## 0.19.0

### Minor Changes

- 9f5f8c3: An app's manifest can put the entries of a shared table into groups with `"in": "groups"`. Each group has one owner, who lets other users of the app read, or read and write, and the cloud checks the list at every request. The table lives in the cloud alone, and `protocolMinVersion` must be 1.9.0 or later. `PROTOCOL_VERSION` is now 1.9.0.

  The consent to a cloud install names the tables with groups, and an update that adds one asks again.

- 948a89b: The functions for shared entries answer the new `reason` `not-allowed` for an account that may not use the app. Before, such an account got `other`. `SyncRefusedError` names the code of the cloud's answer as `cloudCode`, and `answerRowRequest` of `@starkeep/common-data-api` answers a request for an app's rows alike in the cloud and on a computer.

  The packages hold the parts of a later copy of shared entries in the browser. No part of Starkeep uses them yet, and their functions may still change. The migration `0005_app_shared_copies` adds two empty tables for the copies. A manifest with `"offline": true` on a shared table does not install.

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

- eeae2bf: An app's long entries leave every device. A sync request now holds at most 2,500,000 bytes of rows, and the rest follows in further requests of the same sync. Before, a device sent up to 1,000 rows at once. From about 6 KB for each row, the cloud refused the request at every sync, and the rows stayed on the device. Photos with long metadata and labels follow the same limit.

  Every device that sends needs this version: a computer with the Starkeep update, a phone with a new build of its app, and a browser that keeps an offline copy with a new release of the app. Until its update, a device keeps the rows and loses none.

  Update the cloud first, with the version that limits its answers. An earlier cloud takes the smaller requests, but it cannot answer a device for which more than 6 MB of entries wait. The app then stops syncing on that device in both directions until the cloud's update, and no entry gets lost.

  One entry that the cloud cannot store still never reaches it: the cloud's database takes at most 1 MiB in one text and 2 MiB in one entry. The later changes of the same app on this device wait behind the entry until it gets shorter. A deletion of the entry does not end the wait. A sync beside an entry above 6 MB now throws `SyncRefusedError` for the status 413, so `checkNow()` counts the waiting changes as missing at the peer and repairs other losses.

### Patch Changes

- 7ba2a46: An app gets an error when it saves an entry of its own data that is too large for the cloud. One text holds at most 1 MB, and one entry at most 2 MB. A larger save answers 400 with the code `entry-too-large` on a computer, in a browser's offline copy and in the cloud, and stores nothing. Before, a computer or a browser stored the entry, and the app's later entries never reached the cloud. An app shows the sentence in `error` and keeps the typed text. An entry that is too large already can still get shorter, and the app can delete it. `requireOwnEntryFits` holds the rule for both stores, and `rowRequestRefusal` makes the answer.
- 19f4389: A file that the cloud lacks no longer makes every sync request read up to 1,000 rows again. The cloud's bytes watermark rests below the first missing file of each author, and each exchange read a whole page of rows above it before it looked at the file. The exchange now looks at the first file alone, and reads on only when the file is there. The watermark moves as before, except that one exchange reads on for at most 64 pages, so a library with more authors than that can take more exchanges. The authors whose files wait longest get these pages first.
- Updated dependencies [4a58345]
- Updated dependencies [9f5f8c3]
- Updated dependencies [9f5f8c3]
- Updated dependencies [7ba2a46]
- Updated dependencies [948a89b]
- Updated dependencies [6255e02]
- Updated dependencies [c960c13]
- Updated dependencies [89079e0]
- Updated dependencies [0b18f9f]
- Updated dependencies [8f85778]
- Updated dependencies [934cd4b]
- Updated dependencies [ff93e65]
- Updated dependencies [54e3f08]
  - @starkeep/protocol-primitives@0.20.0
  - @starkeep/storage-adapter@0.16.0

## 0.18.0

### Minor Changes

- 5312365: The cloud answers a push with the version that won. A device that changed a row itself and missed a newer edit of the row offers its older version in every sync. The cloud now returns the newer record, label or app row with the answer, in the scope of the caller, and the device stores it and fetches its file. Before, the older version stayed on the device until a `verify()`. The cloud adds versions until the rows of the answer take 4,000,000 bytes, and `hasMore` asks for another round.

  `SyncExchangeRequest` has the new optional field `takesWinningVersions`. The sync engine sets it, and the cloud adds versions only to the answer of such a request. An older device or phone gets the same answers as before, and receives a missed edit after its update.

  A missed edit also arrives beside newer rows. When a version finds no place in an answer, `responderWatermarks` stops below its row, and the engine sends the rows from there on once more. The engine starts no push below the reported watermark, so own new rows go out and each sync ends, also when answers have no room or get lost. A `verify()` brings an edit when two answers in a row had no room for the first missing version, when an answer got lost beside a newer row, or when the cloud stored the older version before the edit. A sync that throws no longer affects a later `exchange()`.

  Rows that the cloud does not keep no longer stop a device's new rows. After three syncs in vain, only those rows wait, and they go out again together with a newer row of their writer. Before, every row of the writer stayed on the device until a `verify()` or a restart. `SyncResult.refusedAuthors` names the writers of the waiting rows, now also beside a file that does not download.

  `DatabaseAdapter` has the new method `getLabels`, which reads many labels by key. `ScanCapableApplier` has the new method `readRows`, optional for an applier, which returns each stored row of a push together with the pushed one. Its argument `room` answers how many bytes the caller still takes, and the store reads no more rows at once than fit there. Without `readRows`, the answer holds no app row beyond the scan. `buildStoredRowsRead` takes the table with the types of its columns instead of the names of its key columns, runs on Postgres only, and takes the columns to read as an optional argument. Another one asks for the size of each row as JSON, under `ROW_BYTES`. `ExchangeResult` no longer has the field `shippedHighWater`, which nothing reads.

- 3512d9e: A label that this node cannot store holds back only the later changes of its own writer. Before, one such label ended every sync of the channel in both directions.

  The new method `SyncEngine.unstoredChanges()` names the changes of the peer that this node failed to store in three tries at least a minute apart, with the cause and the error message. For each writer, it names the first change that fails, and says whether newer changes of the writer wait behind it. The list lives in memory only.

  A check judges also when the peer has tables that this node's app does not declare, once a change of such a table failed three times. The rows of these tables count in `missingLocally`, and no repair starts for them. Before, the check gave no answer.

- 736935f: `UnstoredChange.cause` is now `app-too-old` also for a change with a field that the installed app does not declare. Admin then says that the app on this computer is too old for the change and offers the update, as for a missing table. The cause stays `other` when the app declares the field and only the database lacks it.
- a0b258e: An app's table can gain fields after it was made. `AppSyncableTableInfo.added` lists such fields, and an empty one that nobody has set never wins over a value. Under one change time, a value wins over an empty field in every table. A row leaves such a field out when it travels. A value for a field that the table lacks is refused with `MissingFieldError`, which names the app, the table and the field, and sync offers the row again.

  An update of an app adds each new optional field to the tables on a computer. A browser's offline copy and a phone add the fields when the new version opens. The rows, the changes that wait for sync and the credentials stay. An update in the cloud adds the fields too, also to the tables of shared entries. An exchange that runs meanwhile reads the app's registry entry again, through the optional `AppSyncableNamespaceStore.load`.

  An update that a table cannot follow now stops before it changes anything: another type, another key, another required mark, a new required field, a new field with the name `user_id` or `node_id`, a table that turns from personal to shared or back, or a later version that leaves out a field. A step back to an older version may leave out an optional field. The new entry point `@starkeep/admin-manifest/table-changes` holds the check, `installLocal` throws `TableChangeError`, and `starkeep update` and Admin name the problem before they pull or install. `starkeep update` goes on with the other apps and ends with exit code 1. Before, an update with a changed type went through and the stored type stayed.

  `PG_RAW_PARSERS` and `applyPgTypeParsers` return a stored timestamp in canonical form.

  `PROTOCOL_VERSION` is 1.5.0. An app whose update adds a field declares `protocolMinVersion` 1.5.0.

### Patch Changes

- Updated dependencies [2b9d78a]
- Updated dependencies [e3d88ac]
- Updated dependencies [5312365]
- Updated dependencies [a0b258e]
  - @starkeep/protocol-primitives@0.19.0
  - @starkeep/storage-adapter@0.15.0

## 0.17.0

### Minor Changes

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

- 974d6ca: The cloud stores a pushed change whole or not at all. Three labels that an app sets in one step, a deleted or restored photo with its labels, or a new photo with its capture time and preview now arrive in the cloud in one transaction. Before, another device that synced in between, or a cloud that stopped in between, kept a part of the change for good. The cloud's update protects devices on every version. A change of more than 2,500 rows, or one that passes the 10 MB of a transaction in Aurora DSQL, takes several transactions, and no device is sent any of its rows before the last one is stored.

  When the database refuses a value for good, such as a label with a zero byte or a metadata text above 1 MiB, the cloud stores the rest of the change without that label, or without the metadata that holds the value. The sync reports the error, and the later changes arrive.

  `DatabaseAdapter.batch` takes a second, optional parameter. `holdBack` names the time of a change and keeps the writer's marks in Aurora DSQL below it while its parts land. `raise` lifts the marks to that time with the last part. Other stores read the marks from the rows and ignore both. The transport now stores records and labels with `batch` only, so a store of your own that serves as the responder needs its `batch`.

### Patch Changes

- a8afc80: End a sync that sends the same rows again and again. When the cloud answers without an error and never reports those rows as held, a sync sends them twice and goes on with everything else. It sends them again after 30 seconds if it still runs then, and otherwise in the next sync. A sync with nothing else to move ends with `complete: false` and `stalled: true`, and `ExchangeResult.refusedAuthors` of its last round names the writers of the rows. Before, one sync could send the same rows 10,000 times beside a file that never downloads.

  The local data server names the state as the channel's `lastError` in `/sync/status` and keeps its usual sync interval.

  `SyncResult.repairError` now also names a refused repair when rows wait or a file does not move, and a browser copy then counts its changes as unsent.

- 25d604d: A repair towards the cloud, which `verify()` arms, ends once the cloud holds the rows. Before, the repair waited for the cloud to report files of the same device up to the lost rows. An app's plain rows and a device's labels carry no files, so that report never came. The device then sent the same rows again in every later sync, and a repair of more than one page never finished a sync. The first sync with this version also ends such a repair that an older version left behind.

  A repaired row also gets its file back when an older file was still uploading at the check. Before, the row returned to the cloud without its file, and a later check named no missing file.

- f06598e: A photo's file no longer stays missing in the cloud when a check finds lost photos, the app stops before its uploader reads them, and a second check then finds a later loss. The uploader used to skip the files that only the first check covered.
- ed3d8e2: A photo is in the library or in the Trash by the member's last action, whichever devices had heard of it. An app's automatic write, such as recording measurements or a photo's size, no longer brings a deleted photo back. Only a restore, or adding the photo again after the deletion, does.

  `DataRecord` has a new optional field `liveSince`, the time at which a member last added or restored the record. The stores keep it in the new column `live_since`, and the row's change time at that write in `live_since_as_of`. Migration `0004_record_live_since` adds both columns to a SQLite store. The field stays absent on a row that an older version wrote last, also when a newer version wrote the row before.

  The final removal of a deleted photo's files waits for the retention window after the last change of the deleted record, not after the deletion.

  `putSnapshot(record, { replaces })` requires `replaces`, and no longer writes over a row because the new row is later. It writes only while the stored row still has the given change time, or, for `null`, while no row is stored, and `changeLiveRecord` reads, changes and writes a live record that way. `markSelfCanonical` and `recordOriginalFidelity` answer `null` when the record was deleted meanwhile; `ORIGINAL_GONE` and `FIDELITY_RECORD_GONE` are the refusals for that case.

- c6fb85c: A device no longer misses a row that another writer stored while the device or the cloud read its tables one after the other. Each side now reads the highest change times of all its tables before the first scan, and holds back every row above them. The held-back row travels with the next sync. The cloud's update protects devices on every version as they receive rows, and a device's own update protects the rows that it sends.

  `cutRound` takes the bound as a required argument, and the new function `scanBound` makes the bound from the marks of the tables.

- 9ff4a1b: A sync ends when the cloud cannot read one of an app's tables. The device sent the same rows again and again within one sync, up to 10,000 rounds. The device now repeats such a shipment once and then stops as stalled, and its next sync tries again. Common records and other apps sync as before.
- 2a8a1dc: A sync that brings the cloud many labels at once is fast again. The cloud stores consecutive label changes of one device in one transaction, up to 1,250 labels, so 1,000 labels with a time each take one transaction instead of 1,000. A page that the cloud holds already writes nothing. Each change is still stored whole or not at all. When another device keeps writing the same labels, or the database reaches a limit, the cloud stores the changes in smaller groups.
- 95fe1f0: A sync that brings the cloud many photos at once no longer runs into the time limit of the cloud's function. The cloud stores up to 250 consecutive photos of one device in one transaction, so 1,000 photos take four transactions instead of 1,000. Each photo still arrives together with its metadata or not at all. When the database refuses the metadata of one photo, or another device changes one of the photos meanwhile, the others still arrive. After the page, the cloud decides about archiving only for photos that have a standard preview.

  `raise` of `DatabaseAdapter.batch` takes a list of times for each table instead of one time.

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
  - @starkeep/protocol-primitives@0.18.0
  - @starkeep/storage-adapter@0.14.0

## 0.16.1

### Patch Changes

- Updated dependencies [e3ddae4]
- Updated dependencies [7aceb38]
- Updated dependencies [c0fefcb]
  - @starkeep/protocol-primitives@0.17.0
  - @starkeep/storage-adapter@0.13.1

## 0.16.0

### Minor Changes

- d584494: Names for the records every granted app reads say "common data" instead of "shared", without aliases. The stored names change with them: the object prefix, the database schema and tables, and the digest scope's wire value.
  - `@starkeep/protocol-primitives`: `sharedObjectPrefix` is now `commonDataObjectPrefix`, which returns `common-data/<userId>/`, and `categoryFromSharedObjectKey` is `categoryFromCommonDataObjectKey`.
  - `@starkeep/storage-adapter`: `DatabaseAdapter.queryShared` is now `queryCommonData`, `SharedQueryTarget` is `CommonDataQueryTarget`, `SharedQueryDialect` is `CommonDataQueryDialect`, `sharedQuerySchema`, `sharedQueryTableName`, `sharedQueryExcludesSoftDeleted` and `sharedQueryDiscriminant` are `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryExcludesSoftDeleted` and `commonDataQueryDiscriminant`.
  - `@starkeep/sync-engine`: the `syncSharedRecords` option is now `syncCommonRecords`, and `SHARED_DIGEST_SCOPE` is `COMMON_DATA_DIGEST_SCOPE`, whose value is `"common-data"`.
  - `@starkeep/storage-aurora-dsql` and `@starkeep/storage-sqlite`: the adapters implement `queryCommonData`.

- b144161: `SYNC_PROTOCOL_VERSION` is 2: the keys of common data start with `common-data/`, and the digest scope `COMMON_DATA_DIGEST_SCOPE` is `"common-data"`. A device and a cloud on different versions exchange nothing until both run the same version.

  `isSyncClientRequest(method, subPath, versionHeader)` says which requests the cloud's version check covers. An app's own `POST /files/presign` needs no `Starkeep-Sync-Version` header.

- 98e777e: `createSyncVersionGate` runs one check of the cloud's `/health` at a time, and every caller during a check waits for its answer. While the cloud has never answered, `allows()` and `refresh()` reject with a `SyncError` that names the failed check, so a node runs no round and shows the error. The gate asks again at each such call. One check waits at most `timeoutMs`, 10 seconds by default.

  `createHttpSyncTransport` refuses an exchange answer with a record whose file key lies outside `common-data/`.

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
  - @starkeep/protocol-primitives@0.16.0
  - @starkeep/storage-adapter@0.13.0

## 0.15.0

### Minor Changes

- c87ab8f: `createHttpSyncTransport` accepts a `signRequest` that answers asynchronously, as a browser's WebCrypto key signs. `createChannelSyncStateStore` keeps one app channel's sync state beside Drive's in one database, with the node's one clock shared.
- 8bb9a94: `createHttpSyncTransport` and `HttpObjectStorageAdapter` send the `Starkeep-Sync-Version` header above sync version 1 and raise `SyncVersionMismatchError` when the cloud answers 426, naming the side to update. `createSyncVersionGate` holds a node's sync rounds while the cloud's `/health` reports another sync version, asks again once a minute, and opens without a restart once the versions match. `refresh()` asks the cloud at once, for a person who presses "Sync now".

### Patch Changes

- Updated dependencies [1f7a25f]
- Updated dependencies [78f3051]
- Updated dependencies [527ce1f]
- Updated dependencies [e39dfd9]
- Updated dependencies [442b10a]
- Updated dependencies [1e7d960]
- Updated dependencies [e389a41]
- Updated dependencies [923357e]
  - @starkeep/protocol-primitives@0.15.0
  - @starkeep/storage-adapter@0.12.0

## 0.14.0

### Minor Changes

- 16d9917: `sync()` and `exchange()` take `downloadFiles: false`, which moves every row and label both ways and downloads no file. The files stay owed, and the next sync that may download fetches them. A device on a metered connection can stay in step this way without downloading photos or videos.

### Patch Changes

- 02fb1b4: A round whose scan for owed files fails no longer forgets the files of the rows it received. They stay owed, and the next round downloads them.
- Updated dependencies [0ae7ac2]
- Updated dependencies [1ebfee8]
  - @starkeep/protocol-primitives@0.14.0
  - @starkeep/storage-adapter@0.11.2

## 0.13.1

### Patch Changes

- Updated dependencies [1a883ca]
  - @starkeep/protocol-primitives@0.13.0
  - @starkeep/storage-adapter@0.11.1

## 0.13.0

### Minor Changes

- 941c6fc: The local schema gains `retained_app_data`, which records an app's syncable tables and files once an uninstall keeps them. `deleteSqliteUploadQueueChannel` deletes one channel's upload-queue rows, for deleting an app's data on a node.

### Patch Changes

- Updated dependencies [00a78b5]
  - @starkeep/storage-adapter@0.11.0

## 0.12.0

### Minor Changes

- 7add5da: The sync apply path decides last-writer-wins inside its writes. `DatabaseAdapter.putSnapshot` is an upsert that replaces a row only with a strictly later `updatedAt`, and `putLabel` has the same guard; both resolve `true` when they wrote and `false` when a newer row was kept. Before this, the apply paths compared HLCs with a `get` and then wrote with an unconditional upsert in a separate transaction, so a concurrent round could land a newer row in between and the older write replaced it, after the newer one had raised its author's coverage. The responder and the requester now write through these methods and re-read the row when a write is kept out, and the requester no longer announces or counts a record whose snapshot was kept out. On DSQL the coverage raise is issued either way and records nothing after a skipped write. `put` keeps its unconditional behaviour for the local write paths. An adapter implementing `DatabaseAdapter` outside this repository needs a `putSnapshot`, and its `putLabel` must return a boolean.

### Patch Changes

- 47e07bd: When a row from the peer fails to apply, the requester now advances that author's watermark, and its inbound repair floor, only to the last HLC strictly below the failed row. It used to take the row just before the failure, and when that row shared the failed row's HLC, the watermark claimed the failed row and it was never offered again. No current write path produced that shape, since only a record can fail and a record sorts first among rows sharing its HLC.
- 9ae5c68: The responder applies a shipment per author in HLC order across app rows, records and labels together, as the requester already did; both sides now group and sort through one module, `inbound-order.ts`. It used to apply every record before any label, and each write raises its author's coverage, so a label whose HLC sat below one of the records was briefly claimed by the cloud's coverage before it landed. A round that died in that window, or another device that synced in it, lost the label for good. An app row that fails still halts its author for the round, but now at the row that failed: what lies below it stays applied, where before every record and label from that author was skipped.
- Updated dependencies [4838b92]
- Updated dependencies [7add5da]
  - @starkeep/protocol-primitives@0.12.0
  - @starkeep/storage-adapter@0.10.0

## 0.11.0

### Minor Changes

- 5b57fa3: Row writes report what they did. `AppSyncableApplier.apply` takes optional write conditions and returns the changed-row count, plus a skip reason (`live`, `deleted`, `missing`, `stale` or `superseded`) for an app's own write that changed nothing. `superseded` marks a write that lost last-writer-wins to a newer stamp, and every route answers it with 409. `insertRow` accepts `ifAbsent`, which counts a deleted row as present. `updateRow` and `deleteRow` accept `ifUpdatedAt` for compare-and-set. All three return a `RowWriteResult` in place of a bare number. An update or a key-only delete now matches live rows only, so a patch no longer lands on a tombstone and a repeated delete no longer re-stamps one. `rowWriteResponse` maps a result to the HTTP status both data servers answer with, and its 404 carries `skipped: "missing"` so a client can tell a missing row from a missing route. `refuseMisplacedConditions` refuses a condition the route does not take, such as `ifUpdatedAt` on a `POST`, and both data servers answer it with 400. Both appliers take `probeKeyFor` and `requireInsertKey` from storage-adapter. `appSyncableWriteConformance` holds the cases each SQL applier runs.

### Patch Changes

- Updated dependencies [380bb3f]
- Updated dependencies [1460d5c]
- Updated dependencies [5b57fa3]
  - @starkeep/protocol-primitives@0.11.0
  - @starkeep/storage-adapter@0.9.0

## 0.10.2

### Patch Changes

- Updated dependencies [a3a8ca5]
  - @starkeep/protocol-primitives@0.10.0
  - @starkeep/storage-adapter@0.8.3

## 0.10.1

### Patch Changes

- Updated dependencies [8dbd1c4]
  - @starkeep/protocol-primitives@0.9.0
  - @starkeep/storage-adapter@0.8.2

## 0.10.0

### Minor Changes

- d40562e: The in-process transport's `declinesBlob(key)` option is now `declinesBlobs(keys)`, which returns the set of keys this side declines. The bytes walk still asks object storage about a batch's keys concurrently, then makes one awaited `declinesBlobs` call with the keys storage lacks, so an implementation can query the exchange's connection without overlapping another statement. A failed call counts every key in it as not held, as a failed per-key check did.

### Patch Changes

- Updated dependencies [39e3d86]
  - @starkeep/protocol-primitives@0.8.0
  - @starkeep/storage-adapter@0.8.1

## 0.9.2

### Patch Changes

- 317a926: The DSQL adapter and applier read sync coverage from per-author watermark tables instead of grouping every row the user owns. `shared.node_watermarks_records`, `shared.node_watermarks_labels` and each app schema's `_starkeep_node_watermarks` hold, per user, author and type or table, the highest `updated_at` that has landed. Every write to a synced table now runs in a transaction that raises its authors' entries from the rows it wrote. An entry never decreases, so an author whose rows were all superseded keeps its coverage. Each adapter and applier instance reads each table once until its next write.

  `guardNodeWatermarks` wraps a client and refuses a synced write outside a transaction, a commit that skipped its raise, any other write to the watermark tables, and savepoints. A type-scoped adapter narrows the watermark tables by type, as it narrows records and labels. The owner scope now accepts an `insert … select` into an owned table and selects the user in the owner column. An installed app whose watermark table is missing throws from `getNodeWatermarks`, so the exchange reports incomplete coverage rather than none. The DSQL bytes-watermark store's `save` now replaces the stored map, as the memory store does, by deleting the rows of authors the map omits.

  `shared-space-api` exports `NODE_WATERMARKS_TABLE` and reserves the name. `storage-adapter` replaces `buildLabelNodeWatermarks` with `buildNodeWatermarks`, which serves the grouped reads SQLite still uses. The type scope narrows labels by their denormalized `record_type` instead of a semi-join to records.

- Updated dependencies [317a926]
  - @starkeep/storage-adapter@0.8.0

## 0.9.1

### Patch Changes

- 18b7a5f: The in-process transport takes `fileRecords`, the adapter that holds the library's file rows when it differs from the channel's own. The bytes walk then starts from the whole library's rows watermark and clamps to the channel's, as the cloud does for a type-scoped mobile exchange.
- Updated dependencies [18b7a5f]
  - @starkeep/protocol-primitives@0.7.0
  - @starkeep/storage-adapter@0.7.1

## 0.9.0

### Minor Changes

- 5247eda: Uploads leave the sync round. `createSyncEngine` returns an `uploader` that drains a persistent queue beside the round: small stand-ins first, newest first, then originals oldest first, in size lanes with no barrier between files. One `POST /files/presign-batch` request answers presence and signs the PUTs for up to 32 files, in place of a HEAD and a presign per file. Reconciliation against the cloud's bytes watermark corrects the queue when the cloud loses files or a repair floor applies.

  Breaking: `ExchangeResult.uploaded` and `uploadedBytes` are gone, a round no longer reports an upload failure as `blocked`, and `bytesHasMore` covers downloads only. A node passes `uploadQueue: createSqliteUploadQueueStore({ db, channel })` so its queue survives a restart, and starts or drains `engine.uploader`. `HttpObjectStorageAdapter` gains `presignUploads`, `uploadPresigned` and `sendsInParts`, and the in-process transport takes an `onWalk` hook.

### Patch Changes

- 80c9a42: `createSyncEngine` takes `filesOwedCap`, the number of owed files `verify()` counts before it reports `filesOwedCapped`. The default stays 10,000.

## 0.8.0

### Minor Changes

- fcd80e9: The cloud signs no URL for a shared file that has not reached S3. `RecordAvailability` gains `awaiting-upload`, stand-in sizes and variant candidates carry `awaiting_upload: true` in place of a URL, and the single-record reads answer `409 AwaitingUpload`. `VariantCandidate` carries the child's `updatedAt`, which the cloud compares with Drive's bytes watermark. `verify()` reports `filesOwed` and `filesOwedCapped`: the files the peer is still owed, since rows now reach it ahead of their files.

### Patch Changes

- Updated dependencies [fcd80e9]
  - @starkeep/protocol-primitives@0.6.0
  - @starkeep/storage-adapter@0.7.0

## 0.7.0

### Minor Changes

- e362220: Resumable multipart upload for large files. A node that supplies `hashFileParts` and `uploadFileRange` to `HttpObjectStorageAdapter` sends files above 64 MiB as fixed 16 MiB parts, each pinned to its SHA-256, and resumes an interrupted upload from the parts it already sent. The whole-file SHA-256 stays the content hash and the key. "Free up space" proves a multipart object by rehashing the local copy into the same composite checksum S3 stores.

### Patch Changes

- Updated dependencies [e362220]
  - @starkeep/storage-adapter@0.6.0

## 0.6.0

### Minor Changes

- Publish the engine changes made since the 0.4 package set (2026-08-02) and the 0.3 set (2026-07-29), which went unpublished: sync in bounded rounds with a delta scan, and the residency fixes; content-addressed shared records keyed on parent, filename and hash; metadata that syncs with its record; the shared query grammar; stand-ins and the reduced storage settings; record deletion, the deleted feed and blob reclamation; rows that travel ahead of their files; and per-user object keys, user-scoped cloud statements and device sign-in. Most of these change the wire format or the stored layout, so every node must run this set together.

### Patch Changes

- Updated dependencies
  - @starkeep/protocol-primitives@0.5.0
  - @starkeep/storage-adapter@0.5.0
