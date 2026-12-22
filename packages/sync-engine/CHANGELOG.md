# @starkeep/sync-engine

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
