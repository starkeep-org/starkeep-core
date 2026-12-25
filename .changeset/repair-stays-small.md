---
"@starkeep/storage-adapter": minor
"@starkeep/sync-engine": minor
"@starkeep/app-client": patch
---

A repair that `verify()` arms stays small. It moves the rows of the damaged spans and at most one more page, in both directions. Before, one lost row made the device send or fetch almost every later row again. `SyncStateStore` keeps its methods, and a stored repair may now hold two more fields, `end` and `offered`. An older version ignores both.

A repair that the cloud refuses with 403 ends, and the new rows of the device still go out. Before, one refused row of a repair stopped every later upload. The HTTP transport throws the new `SyncRefusedError` for a 403.

The new engine option `repairAuthor` names the one author whose rows a repair sends back to the cloud. The browser copy of `@starkeep/app-client` sets the option, because the cloud refuses a browser's push that holds another device's rows.

A restart no longer asks the cloud about the files of a repair again. A repair by single calls of `exchange()` brings the files back too.
