---
"@starkeep/sync-engine": minor
"@starkeep/storage-sqlite": minor
---

The transport of `createSharedEntriesTransport` says with `inStep` whether its last sync left no shared entry behind. `takeSharedAnswer` marks an answer that tells the copy nothing with `unanswered`, and such a sync is not in step.
