---
"@starkeep/storage-adapter": minor
"@starkeep/sync-engine": minor
"@starkeep/storage-sqlite": minor
"@starkeep/common-data-api": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
---

An app's table can gain fields after it was made. `AppSyncableTableInfo.added` lists such fields, and an empty one that nobody has set never wins over a value. A row leaves such a field out when it travels. A value for a field that the table lacks is refused with `MissingFieldError`, which names the app, the table and the field, and sync offers the row again.

An update of an app adds each new optional field to the tables on a computer. A browser's offline copy and a phone add the fields when the new version opens. The rows, the changes that wait for sync and the credentials stay. An update in the cloud adds the fields too, also to the tables of shared entries. An exchange that runs meanwhile reads the app's registry entry again, through the optional `AppSyncableNamespaceStore.load`.

An update that a table cannot follow now stops before it changes anything: another type, another key, another required mark, a new required field, a left-out required field, or a table that turns from personal to shared or back. The new entry point `@starkeep/admin-manifest/table-changes` holds the check, `installLocal` throws `TableChangeError`, and `starkeep update` and Admin name the problem before they pull or install. Before, an update with a changed type went through and the stored type stayed.

`PROTOCOL_VERSION` is 1.5.0. An app whose update adds a field declares `protocolMinVersion` 1.5.0.
