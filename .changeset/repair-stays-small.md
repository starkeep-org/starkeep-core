---
"@starkeep/storage-adapter": minor
"@starkeep/sync-engine": minor
"@starkeep/app-client": patch
---

A repair that `verify()` arms stays small. It moves the rows of the damaged spans and at most one more page, in both directions. Before, one lost row made the device send or fetch almost every later row again. `SyncStateStore` keeps its methods, and a stored repair may now hold three more fields, `end`, `offered` and `refusals`. An older version ignores them.

A repair that the cloud does not take no longer stops the later uploads. When a push that holds a repair fails, the same round runs again without the repair, and the new rows go out. The next sync tries the repair again. A repair that the cloud refuses in three syncs in a row ends. A busy cloud (429, 503) and a push without an answer from the cloud itself never count. Before, one row that the cloud never takes, such as a label with a zero byte, stopped every later upload after a check.

The HTTP transport throws the new `SyncRefusedError` when the cloud itself answers with an error. The new field `SyncResult.repairError` says why a sync left a repair behind. A host that waits for changes has to schedule another sync then.

The new engine option `repairAuthor` names the one author whose rows a repair sends back to the cloud. The browser copy of `@starkeep/app-client` sets the option, because the cloud refuses a browser's push that holds another device's rows.

A restart no longer asks the cloud about the files of a repair again. A repair by single calls of `exchange()` brings the files back too.
