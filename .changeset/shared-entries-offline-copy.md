---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-sqlite": minor
"@starkeep/admin-manifest": minor
"@starkeep/admin-installer": minor
---

A computer keeps a copy of the entries of each shared table that an app marks with `offline`. Migration `0005_app_shared_copies` adds the places for copies and for refused changes. A local install creates the tables. `SqliteSharedEntryApplier` reads and changes the copy under the same rules as the cloud, and stores which fields wait for the cloud's answer.
