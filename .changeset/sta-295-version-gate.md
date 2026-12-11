---
"@starkeep/sync-engine": minor
---

`createSyncVersionGate` runs one check of the cloud's `/health` at a time, and every caller during a check waits for its answer. While the cloud has never answered, `allows()` and `refresh()` reject with a `SyncError` that names the failed check, so a node runs no round and shows the error. The gate asks again at each such call. One check waits at most `timeoutMs`, 10 seconds by default.

`createHttpSyncTransport` refuses an exchange answer with a record whose file key lies outside `common-data/`.
