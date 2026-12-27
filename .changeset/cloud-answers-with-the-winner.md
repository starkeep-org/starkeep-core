---
"@starkeep/storage-adapter": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/sync-engine": minor
"@starkeep/app-client": patch
---

The cloud answers a push with the version that won. A device that changed a row itself and missed a newer edit of the row offers its older version in every sync. The cloud now returns the newer record, label or app row with the answer, in the scope of the caller, and the device stores it and fetches its file. Before, the older version stayed on the device until a `verify()`. The cloud adds versions until the rows of the answer take 4,000,000 bytes, and `hasMore` asks for another round.

`SyncExchangeRequest` has the new optional field `takesWinningVersions`. The sync engine sets it, and the cloud adds versions only to the answer of such a request. An older device or phone gets the same answers as before, and receives a missed edit after its update.

A missed edit also arrives beside newer rows. When a version finds no place in an answer, `responderWatermarks` stops below its row, and the engine sends the rows from there on once more. The engine starts no push below the reported watermark, so own new rows go out and each sync ends, also when answers have no room or get lost. A `verify()` brings an edit when two answers in a row had no room for the first missing version, when an answer got lost beside a newer row, or when the cloud stored the older version before the edit. A sync that throws no longer affects a later `exchange()`.

Rows that the cloud does not keep no longer stop a device's new rows. After three syncs in vain, only those rows wait, and they go out again together with a newer row of their writer. Before, every row of the writer stayed on the device until a `verify()` or a restart. `SyncResult.refusedAuthors` names the writers of the waiting rows, now also beside a file that does not download.

`DatabaseAdapter` has the new method `getLabels`, which reads many labels by key. `ScanCapableApplier` has the new method `readRows`, optional for an applier, which returns each stored row of a push together with the pushed one. Its argument `room` answers how many bytes the caller still takes, and the store reads no more rows at once than fit there. Without `readRows`, the answer holds no app row beyond the scan. `buildStoredRowsRead` takes the table with the types of its columns instead of the names of its key columns, runs on Postgres only, and takes the columns to read as an optional argument. Another one asks for the size of each row as JSON, under `ROW_BYTES`. `ExchangeResult` no longer has the field `shippedHighWater`, which nothing reads.
