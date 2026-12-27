---
"@starkeep/storage-adapter": minor
"@starkeep/sync-engine": minor
"@starkeep/storage-sqlite": minor
"@starkeep/common-data-api": minor
"@starkeep/storage-aurora-dsql": minor
---

An app's table can gain fields after it was made. `AppSyncableTableInfo.added` lists such fields, and an empty one that nobody has set never wins over a value. A row leaves such a field out when it travels. A value for a field that the table lacks is refused with `MissingFieldError`, which names the app, the table and the field, and sync offers the row again.

An update of an app adds each new optional field to the tables on a computer. A browser's offline copy and a phone add the fields when the new version opens. The rows, the changes that wait for sync and the credentials stay. An update in the cloud adds the fields too, also to the tables of shared entries. An exchange that runs meanwhile reads the app's registry entry again, through the optional `AppSyncableNamespaceStore.load`.
