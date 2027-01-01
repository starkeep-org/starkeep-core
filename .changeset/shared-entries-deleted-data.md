---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
---

A computer drops the shared entries that a cloud operator deleted with the app's cloud data. The answer of a sync names the data of each table, and the computer compares the name with the one of its entries. An entry with a waiting change stays until the cloud has judged the change, and a new entry goes to the cloud.
