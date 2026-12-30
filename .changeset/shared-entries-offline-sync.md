---
"@starkeep/sync-engine": minor
"@starkeep/storage-aurora-dsql": patch
---

`createSharedEntriesTransport` carries the shared entries of an app beside its personal rows. An app at rest sends no extra request, and a fault of the shared part stops no personal row. `SyncRefusedError` names the code of the cloud's answer as `cloudCode`. A change with a clock too far ahead counts as made after the entry as the cloud holds it.
