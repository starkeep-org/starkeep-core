---
"@starkeep/sync-engine": minor
---

`createHttpSyncTransport` and `HttpObjectStorageAdapter` send the `Starkeep-Sync-Version` header above sync version 1 and raise `SyncVersionMismatchError` when the cloud answers 426, naming the side to update. `createSyncVersionGate` holds a node's sync rounds while the cloud's `/health` reports another sync version, asks again once a minute, and opens without a restart once the versions match. `refresh()` asks the cloud at once, for a person who presses "Sync now".
