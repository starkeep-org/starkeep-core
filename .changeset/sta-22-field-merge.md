---
"@starkeep/storage-adapter": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/sync-engine": minor
"@starkeep/common-data-api": minor
---

Sync merges two versions of an app's row field by field. Changes to different fields of one row on two devices both survive, and the later change of one field wins. A deletion holds against an edit that had not heard of it, also when the edit is later.

`AppSyncableApplier.apply` takes a third argument with the node's clock and then merges a peer's row where the table has the mark `fieldHlcs`. Its outcome names the HLC of a merged row. The new method `readStored`, optional for an applier, reads the stored rows of an exchange at once. The exchange's answer names in `mergedTables` the tables that the responder merges, and a device merges only those. `mergeAppRows` answers `changes` instead of a whole `row`.

`SYNC_PROTOCOL_VERSION` stays 2. While the cloud or a device runs an older version, the later change to a row can still replace the whole row.
