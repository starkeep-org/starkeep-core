---
"@starkeep/sync-engine": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
---

The cloud stores a pushed change whole or not at all. Three labels that an app sets in one step, a deleted or restored photo with its labels, or a new photo with its capture time and preview now arrive in the cloud in one transaction. Before, another device that synced in between, or a cloud that stopped in between, kept a part of the change for good. The cloud's update protects devices on every version. A change of more than 2,500 rows, or one that passes the 10 MB of a transaction in Aurora DSQL, takes several transactions, and no device is sent any of its rows before the last one is stored.

When the database refuses a value for good, such as a label with a zero byte or a metadata text above 1 MiB, the cloud stores the rest of the change without that label, or without the metadata that holds the value. The sync reports the error, and the later changes arrive.

`DatabaseAdapter.batch` takes a second, optional parameter. `holdBack` names the time of a change and keeps the writer's marks in Aurora DSQL below it while its parts land. `raise` lifts the marks to that time with the last part. Other stores read the marks from the rows and ignore both. The transport now stores records and labels with `batch` only, so a store of your own that serves as the responder needs its `batch`.
