---
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/sync-engine": minor
---

A change of a shared entry with a field that the cloud's version of the app lacks waits on the computer until the cloud has the newer version. Before, the cloud refused the change. Changes that the cloud puts off no longer hold back the other changes of a sync.
