---
"@starkeep/storage-adapter": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/sync-engine": minor
"@starkeep/app-client": patch
---

The cloud answers a push with the version that won. A device that missed an edit offers its older version of the row in every sync. The cloud now returns the newer record, label or app row with the answer, in the scope of the caller, and the device stores it and fetches its file. Before, the older version stayed on the device until a `verify()`. The cloud adds versions until the rows of the answer take 4,000,000 bytes, and `hasMore` asks for another round.

Rows that the cloud does not keep no longer stop a device's new rows. After three syncs in vain, only those rows wait, and they go out again together with a newer row of their writer. Before, every row of the writer stayed on the device until a `verify()` or a restart. `SyncResult.refusedAuthors` names the writers of the waiting rows, now also beside a file that does not download.

`DatabaseAdapter` has the new method `getLabels`, which reads many labels by key. `ScanCapableApplier` has the new method `readRows`, optional for an applier, which reads the stored rows of a push. Without it, the answer holds no app row beyond the scan. `buildStoredRowsRead` takes the columns to read as an optional last argument.
