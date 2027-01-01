# @starkeep/common-data-api

Published as `@starkeep/shared-space-api` up to 0.11.0.

## 0.15.0

### Minor Changes

- 9f5f8c3: An app's manifest can put the entries of a shared table into groups with `"in": "groups"`. Each group has one owner, who lets other users of the app read, or read and write, and the cloud checks the list at every request. The table lives in the cloud alone, and `protocolMinVersion` must be 1.9.0 or later. `PROTOCOL_VERSION` is now 1.9.0.

  The consent to a cloud install names the tables with groups, and an update that adds one asks again.

- 7ba2a46: An app gets an error when it saves an entry of its own data that is too large for the cloud. One text holds at most 1 MB, and one entry at most 2 MB. A larger save answers 400 with the code `entry-too-large` on a computer, in a browser's offline copy and in the cloud, and stores nothing. Before, a computer or a browser stored the entry, and the app's later entries never reached the cloud. An app shows the sentence in `error` and keeps the typed text. An entry that is too large already can still get shorter, and the app can delete it. `requireOwnEntryFits` holds the rule for both stores, and `rowRequestRefusal` makes the answer.
- 948a89b: The functions for shared entries answer the new `reason` `not-allowed` for an account that may not use the app. Before, such an account got `other`. `SyncRefusedError` names the code of the cloud's answer as `cloudCode`, and `answerRowRequest` of `@starkeep/common-data-api` answers a request for an app's rows alike in the cloud and on a computer.

  The packages hold the parts of a later copy of shared entries in the browser. No part of Starkeep uses them yet, and their functions may still change. The migration `0005_app_shared_copies` adds two empty tables for the copies. A manifest with `"offline": true` on a shared table does not install.

- 568309a: The cloud records the files that all users of an app keep together in a table of the app, `_starkeep_shared_files`. The install creates the table, and no address for entries reaches it. A version of the app without shared files leaves the table and its files for a later version. The new class `DsqlSharedFiles` reads and changes the rows, and `keepsSharedFiles` says whether the installed version declares shared files.

  The cloud data server answers four requests about shared files, and only an app's own server gets an answer. The app starts an upload, confirms the file, asks for links and removes files. A file holds at most 25 MB, the files of an app hold at most 1 GB together, and a link lives five minutes.

### Patch Changes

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
- Updated dependencies [19f4389]
- Updated dependencies [ff93e65]
- Updated dependencies [eeae2bf]
- Updated dependencies [54e3f08]
  - @starkeep/protocol-primitives@0.20.0
  - @starkeep/sync-engine@0.19.0
  - @starkeep/storage-adapter@0.16.0

## 0.14.0

### Minor Changes

- c3344db: The cloud keeps app shared data. A cloud install creates the tables of `infraRequirements.appSharedData`, and the dialog names each table and who may change its entries. All users of the app read and change the entries through the app's server, and the cloud data server checks the rule of the table at each change. One entry holds at most 16 KiB. An app that declares such tables learns the names of its users. An update to another table or another rule asks for approval again.
- a0b258e: An app's table can gain fields after it was made. `AppSyncableTableInfo.added` lists such fields, and an empty one that nobody has set never wins over a value. Under one change time, a value wins over an empty field in every table. A row leaves such a field out when it travels. A value for a field that the table lacks is refused with `MissingFieldError`, which names the app, the table and the field, and sync offers the row again.

  An update of an app adds each new optional field to the tables on a computer. A browser's offline copy and a phone add the fields when the new version opens. The rows, the changes that wait for sync and the credentials stay. An update in the cloud adds the fields too, also to the tables of shared entries. An exchange that runs meanwhile reads the app's registry entry again, through the optional `AppSyncableNamespaceStore.load`.

  An update that a table cannot follow now stops before it changes anything: another type, another key, another required mark, a new required field, a new field with the name `user_id` or `node_id`, a table that turns from personal to shared or back, or a later version that leaves out a field. A step back to an older version may leave out an optional field. The new entry point `@starkeep/admin-manifest/table-changes` holds the check, `installLocal` throws `TableChangeError`, and `starkeep update` and Admin name the problem before they pull or install. `starkeep update` goes on with the other apps and ends with exit code 1. Before, an update with a changed type went through and the stored type stayed.

  `PG_RAW_PARSERS` and `applyPgTypeParsers` return a stored timestamp in canonical form.

  `PROTOCOL_VERSION` is 1.5.0. An app whose update adds a field declares `protocolMinVersion` 1.5.0.

### Patch Changes

- Updated dependencies [2b9d78a]
- Updated dependencies [e3d88ac]
- Updated dependencies [5312365]
- Updated dependencies [3512d9e]
- Updated dependencies [736935f]
- Updated dependencies [a0b258e]
  - @starkeep/protocol-primitives@0.19.0
  - @starkeep/storage-adapter@0.15.0
  - @starkeep/sync-engine@0.18.0

## 0.13.0

### Minor Changes

- 4ff32a3: An app can ask a data server for every change since a value that the server gave it: `POST /data/records/changes` answers changed records, the ids of deleted ones and the next value. The answer includes changes that a slow device sends late, which `updated_after` skips. The cloud, a computer and a browser's offline copy answer the same question. A class that implements `DatabaseAdapter` must add `queryChanges`.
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

- ed3d8e2: A photo is in the library or in the Trash by the member's last action, whichever devices had heard of it. An app's automatic write, such as recording measurements or a photo's size, no longer brings a deleted photo back. Only a restore, or adding the photo again after the deletion, does.

  `DataRecord` has a new optional field `liveSince`, the time at which a member last added or restored the record. The stores keep it in the new column `live_since`, and the row's change time at that write in `live_since_as_of`. Migration `0004_record_live_since` adds both columns to a SQLite store. The field stays absent on a row that an older version wrote last, also when a newer version wrote the row before.

  The final removal of a deleted photo's files waits for the retention window after the last change of the deleted record, not after the deletion.

  `putSnapshot(record, { replaces })` requires `replaces`, and no longer writes over a row because the new row is later. It writes only while the stored row still has the given change time, or, for `null`, while no row is stored, and `changeLiveRecord` reads, changes and writes a live record that way. `markSelfCanonical` and `recordOriginalFidelity` answer `null` when the record was deleted meanwhile; `ORIGINAL_GONE` and `FIDELITY_RECORD_GONE` are the refusals for that case.

### Patch Changes

- e0b2e65: A list ordered by capture time, and every public link, now works in the cloud for an app that may read only images, only videos, or neither. The query used to read the metadata of both, and the cloud database refused the whole query.

  A list with `variant` leaves out each derived copy of a type that the app may not read. Both data servers used to answer with a URL to its file.

- 9091512: The stores record when each field of an app's row changed, in the platform's new column `_starkeep_field_hlcs`. Sync does not use the times yet: the later change to a row still replaces the whole row.

  Migration `0003_field_hlcs` adds the column to every table that an app declared in a SQLite store, and an app's install creates it. `AppSyncableTableInfo.fieldHlcs` says that a table has the column, and `AppSyncableRowEntry.fieldHlcs` carries the value beside the row. No read returns the column, no query or write can name it, and an app's manifest cannot declare it.

  An upgrade that reaches a store behind a later one now prints "added upgrade <id>" instead of the same upgrade twice.

  In the cloud, an app's read runs again when an upgrade changed a table in between, instead of failing.

- 17f0317: The code comments and the app-client README use Photos and a table of tasks as their examples. No behaviour changes.
- 95fe1f0: A sync that brings the cloud many photos at once no longer runs into the time limit of the cloud's function. The cloud stores up to 250 consecutive photos of one device in one transaction, so 1,000 photos take four transactions instead of 1,000. Each photo still arrives together with its metadata or not at all. When the database refuses the metadata of one photo, or another device changes one of the photos meanwhile, the others still arrive. After the page, the cloud decides about archiving only for photos that have a standard preview.

  `raise` of `DatabaseAdapter.batch` takes a list of times for each table instead of one time.

- d2703ca: Deleting or restoring a file of a type no app recognizes (`other/other`) now succeeds. The request used to answer an error after the file had already moved to the Trash or back, because the cascade wrote a metadata table that this type does not have.
- Updated dependencies [35d5bc5]
- Updated dependencies [35d5bc5]
- Updated dependencies [e462e1e]
- Updated dependencies [5e2c8db]
- Updated dependencies [e0b2e65]
- Updated dependencies [4ff32a3]
- Updated dependencies [12da6be]
- Updated dependencies [a8afc80]
- Updated dependencies [967976e]
- Updated dependencies [30919ab]
- Updated dependencies [25d604d]
- Updated dependencies [f06598e]
- Updated dependencies [9091512]
- Updated dependencies [e1ee939]
- Updated dependencies [392d787]
- Updated dependencies [f7ef29a]
- Updated dependencies [974d6ca]
- Updated dependencies [17f0317]
- Updated dependencies [ed3d8e2]
- Updated dependencies [c6fb85c]
- Updated dependencies [9ff4a1b]
- Updated dependencies [2a8a1dc]
- Updated dependencies [95fe1f0]
  - @starkeep/protocol-primitives@0.18.0
  - @starkeep/storage-adapter@0.14.0
  - @starkeep/sync-engine@0.17.0

## 0.12.1

### Patch Changes

- Updated dependencies [e3ddae4]
- Updated dependencies [7aceb38]
- Updated dependencies [c0fefcb]
  - @starkeep/protocol-primitives@0.17.0
  - @starkeep/storage-adapter@0.13.1
  - @starkeep/sync-engine@0.16.1

## 0.12.0

### Minor Changes

- ebd4dd9: `@starkeep/shared-space-api` is renamed to `@starkeep/common-data-api`, and continues its version line. Its exports are renamed without aliases: `createSharedSpaceApi` is now `createCommonDataApi`, `SharedSpaceApi` is `CommonDataApi`, `SharedSpaceApiOptions` is `CommonDataApiOptions`, `SharedQueryPlan` is `CommonDataQueryPlan`, `answerSharedRecordRoute` is `answerCommonRecordRoute`, and `SharedRecordRouteContext`, `SharedRecordAnswer`, `SharedRecordFiles`, `SharedRecordRequest` and `SharedRecordStore` are `CommonRecordRouteContext`, `CommonRecordAnswer`, `CommonRecordFiles`, `CommonRecordRequest` and `CommonRecordStore`. Its re-exports from `@starkeep/storage-adapter` take that package's new names: `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryDiscriminant`, `commonDataQueryExcludesSoftDeleted` and `CommonDataQueryTarget`. The other packages depend on, or mention, the new package name.

### Patch Changes

- Updated dependencies [ebd4dd9]
- Updated dependencies [d584494]
- Updated dependencies [d8d06fe]
- Updated dependencies [1df3c60]
- Updated dependencies [11aa210]
- Updated dependencies [613acfe]
- Updated dependencies [84204f1]
- Updated dependencies [803d9f1]
- Updated dependencies [b144161]
- Updated dependencies [98e777e]
  - @starkeep/sync-engine@0.16.0
  - @starkeep/protocol-primitives@0.16.0
  - @starkeep/storage-adapter@0.13.0

## 0.11.0

### Minor Changes

- 3cb44e2: `answerSharedRecordRoute` answers the data proxy's shared-record routes (records, their metadata, labels and deletes) over a SQLite node's database, with the node's grants, label keys, availability and file URLs passed in. The local data server and a browser's offline copy both call it. `adapterRecordStore` gives a node without the SDK the record reads and the metadata write that moves a record's clock.

### Patch Changes

- Updated dependencies [1f7a25f]
- Updated dependencies [78f3051]
- Updated dependencies [527ce1f]
- Updated dependencies [e39dfd9]
- Updated dependencies [442b10a]
- Updated dependencies [1e7d960]
- Updated dependencies [e389a41]
- Updated dependencies [c87ab8f]
- Updated dependencies [923357e]
- Updated dependencies [8bb9a94]
  - @starkeep/protocol-primitives@0.15.0
  - @starkeep/storage-adapter@0.12.0
  - @starkeep/sync-engine@0.15.0

## 0.10.2

### Patch Changes

- Updated dependencies [0ae7ac2]
- Updated dependencies [02fb1b4]
- Updated dependencies [16d9917]
- Updated dependencies [1ebfee8]
  - @starkeep/protocol-primitives@0.14.0
  - @starkeep/sync-engine@0.14.0
  - @starkeep/storage-adapter@0.11.2

## 0.10.1

### Patch Changes

- Updated dependencies [1a883ca]
  - @starkeep/protocol-primitives@0.13.0
  - @starkeep/storage-adapter@0.11.1
  - @starkeep/sync-engine@0.13.1

## 0.10.0

### Minor Changes

- 00a78b5: The app row query gains a `join` parameter, column operands (`{"eq":{"col":"<table>.<column>"}}`), `exists` and `not_exists` subqueries, `in` and `not_in` with a subquery, an explicit `eq` and a literal `not_in`. Joined columns come back under qualified keys such as `"tasks.title"`, and a query with `join` must name its columns in `select`. `order` gains a JSON spelling, `[{"col":"tasks.due","dir":"desc","nulls":"first"}]`, which can name a joined column. The flat spelling, `due.desc`, still parses for columns of the queried table, but it is deprecated: both data servers answer it with a `Deprecation` header and log one line per app. `flatOrderDeprecation` and `isFlatOrder` are new exports of `@starkeep/shared-space-api`. The manifest validator refuses the column names `exists` and `not_exists`, two tables with one name, and two columns with one name in one table. `parseQuery` takes an optional `{ tables }` argument that enables the multi-table forms; without it, they are refused.

### Patch Changes

- Updated dependencies [941c6fc]
- Updated dependencies [00a78b5]
  - @starkeep/sync-engine@0.13.0
  - @starkeep/storage-adapter@0.11.0

## 0.9.1

### Patch Changes

- Updated dependencies [47e07bd]
- Updated dependencies [4838b92]
- Updated dependencies [7add5da]
- Updated dependencies [9ae5c68]
  - @starkeep/sync-engine@0.12.0
  - @starkeep/protocol-primitives@0.12.0
  - @starkeep/storage-adapter@0.10.0

## 0.9.0

### Minor Changes

- 1460d5c: A record keeps its source file's own dates. `DataRecord` gains `originalCreatedAt` and `originalUpdatedAt`, ISO 8601 strings or null, and `createDataRecord` takes both as optional input. Both stores add the `original_created_at` and `original_updated_at` columns, and an existing SQLite database or DSQL cluster gains them when the data server starts. The records grammar can filter and order on both columns. Only the local folder watcher fills them, from the file's birth time and modification time.
- 5b57fa3: Row writes report what they did. `AppSyncableApplier.apply` takes optional write conditions and returns the changed-row count, plus a skip reason (`live`, `deleted`, `missing`, `stale` or `superseded`) for an app's own write that changed nothing. `superseded` marks a write that lost last-writer-wins to a newer stamp, and every route answers it with 409. `insertRow` accepts `ifAbsent`, which counts a deleted row as present. `updateRow` and `deleteRow` accept `ifUpdatedAt` for compare-and-set. All three return a `RowWriteResult` in place of a bare number. An update or a key-only delete now matches live rows only, so a patch no longer lands on a tombstone and a repeated delete no longer re-stamps one. `rowWriteResponse` maps a result to the HTTP status both data servers answer with, and its 404 carries `skipped: "missing"` so a client can tell a missing row from a missing route. `refuseMisplacedConditions` refuses a condition the route does not take, such as `ifUpdatedAt` on a `POST`, and both data servers answer it with 400. Both appliers take `probeKeyFor` and `requireInsertKey` from storage-adapter. `appSyncableWriteConformance` holds the cases each SQL applier runs.

### Patch Changes

- Updated dependencies [380bb3f]
- Updated dependencies [1460d5c]
- Updated dependencies [5b57fa3]
  - @starkeep/protocol-primitives@0.11.0
  - @starkeep/storage-adapter@0.9.0
  - @starkeep/sync-engine@0.11.0

## 0.8.1

### Patch Changes

- Updated dependencies [a3a8ca5]
  - @starkeep/protocol-primitives@0.10.0
  - @starkeep/storage-adapter@0.8.3
  - @starkeep/sync-engine@0.10.2

## 0.8.0

### Minor Changes

- 8dbd1c4: Add `listFiles` to the app-specific view, and `appFileListingJson` for its wire shape. Both data servers answer `GET /app-data/files` with it, so an app can list its own files by sub-key prefix, with paging. A file-index row the listing cannot read throws `CorruptFileIndexRowError`, which both servers answer with 500.
- c6fb61b: Both app-syncable appliers refuse a file-index row whose `created_at` is not a serialized HLC, through the new `requireWellFormedFileIndexRow`. The check covers a row a node registers itself and a row a peer pushes over sync. The sync engine treats the refusal as it treats any failed apply: the log names the row, the author's watermark holds, and the response lists the author in `haltedAuthors`.

### Patch Changes

- Updated dependencies [8dbd1c4]
  - @starkeep/protocol-primitives@0.9.0
  - @starkeep/storage-adapter@0.8.2
  - @starkeep/sync-engine@0.10.1

## 0.7.1

### Patch Changes

- Updated dependencies [d40562e]
- Updated dependencies [39e3d86]
  - @starkeep/sync-engine@0.10.0
  - @starkeep/protocol-primitives@0.8.0
  - @starkeep/storage-adapter@0.8.1

## 0.7.0

### Minor Changes

- 317a926: The DSQL adapter and applier read sync coverage from per-author watermark tables instead of grouping every row the user owns. `shared.node_watermarks_records`, `shared.node_watermarks_labels` and each app schema's `_starkeep_node_watermarks` hold, per user, author and type or table, the highest `updated_at` that has landed. Every write to a synced table now runs in a transaction that raises its authors' entries from the rows it wrote. An entry never decreases, so an author whose rows were all superseded keeps its coverage. Each adapter and applier instance reads each table once until its next write.

  `guardNodeWatermarks` wraps a client and refuses a synced write outside a transaction, a commit that skipped its raise, any other write to the watermark tables, and savepoints. A type-scoped adapter narrows the watermark tables by type, as it narrows records and labels. The owner scope now accepts an `insert … select` into an owned table and selects the user in the owner column. An installed app whose watermark table is missing throws from `getNodeWatermarks`, so the exchange reports incomplete coverage rather than none. The DSQL bytes-watermark store's `save` now replaces the stored map, as the memory store does, by deleting the rows of authors the map omits.

  `shared-space-api` exports `NODE_WATERMARKS_TABLE` and reserves the name. `storage-adapter` replaces `buildLabelNodeWatermarks` with `buildNodeWatermarks`, which serves the grouped reads SQLite still uses. The type scope narrows labels by their denormalized `record_type` instead of a semi-join to records.

### Patch Changes

- Updated dependencies [317a926]
  - @starkeep/storage-adapter@0.8.0
  - @starkeep/sync-engine@0.9.2

## 0.6.2

### Patch Changes

- Updated dependencies [18b7a5f]
- Updated dependencies [18b7a5f]
  - @starkeep/protocol-primitives@0.7.0
  - @starkeep/sync-engine@0.9.1
  - @starkeep/storage-adapter@0.7.1

## 0.6.1

### Patch Changes

- Updated dependencies [80c9a42]
- Updated dependencies [5247eda]
  - @starkeep/sync-engine@0.9.0

## 0.6.0

### Minor Changes

- fcd80e9: The cloud signs no URL for a shared file that has not reached S3. `RecordAvailability` gains `awaiting-upload`, stand-in sizes and variant candidates carry `awaiting_upload: true` in place of a URL, and the single-record reads answer `409 AwaitingUpload`. `VariantCandidate` carries the child's `updatedAt`, which the cloud compares with Drive's bytes watermark. `verify()` reports `filesOwed` and `filesOwedCapped`: the files the peer is still owed, since rows now reach it ahead of their files.

### Patch Changes

- Updated dependencies [fcd80e9]
  - @starkeep/protocol-primitives@0.6.0
  - @starkeep/storage-adapter@0.7.0
  - @starkeep/sync-engine@0.8.0

## 0.5.1

### Patch Changes

- Updated dependencies [e362220]
  - @starkeep/storage-adapter@0.6.0
  - @starkeep/sync-engine@0.7.0

## 0.5.0

### Minor Changes

- Publish the engine changes made since the 0.4 package set (2026-08-02) and the 0.3 set (2026-07-29), which went unpublished: sync in bounded rounds with a delta scan, and the residency fixes; content-addressed shared records keyed on parent, filename and hash; metadata that syncs with its record; the shared query grammar; stand-ins and the reduced storage settings; record deletion, the deleted feed and blob reclamation; rows that travel ahead of their files; and per-user object keys, user-scoped cloud statements and device sign-in. Most of these change the wire format or the stored layout, so every node must run this set together.

### Patch Changes

- Updated dependencies
  - @starkeep/protocol-primitives@0.5.0
  - @starkeep/storage-adapter@0.5.0
  - @starkeep/sync-engine@0.6.0
