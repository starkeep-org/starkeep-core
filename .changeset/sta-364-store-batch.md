---
"@starkeep/storage-adapter": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
---

`DatabaseAdapter.batch` stores a whole change in one transaction. Besides `put` and `delete`, a batch takes metadata (`putMetadata`, `tombstoneMetadata`, `restoreMetadata`), labels (`putLabels`, `upsertLabels`, `retractLabels`, `replaceLabelValues`, `tombstoneLabels`, `restoreLabels`) and the guarded record write `putSnapshot`. When the guard finds another version of the record, the store undoes the whole batch.

`batch` now answers `{ stored, labels }`: whether the batch is stored, and which labels of `putLabels` won against the stored ones. The Aurora DSQL adapter refuses a batch that names more than 3,000 rows, its marks included, before the first statement. The error has the code `54000` and the words of the database's own refusal.

**Breaking for a store of your own.** A class that implements `DatabaseAdapter` no longer compiles until its `batch` returns a `BatchResult` and handles the new operations. The suite `@starkeep/storage-adapter/conformance/batch` checks such a store. Callers of `batch` need no change.
