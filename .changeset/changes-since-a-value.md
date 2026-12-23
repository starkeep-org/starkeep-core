---
"@starkeep/app-client": minor
"@starkeep/common-data-api": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/storage-sqlite": minor
---

An app can ask a data server for every change since a value that the server gave it: `POST /data/records/changes` answers changed records, the ids of deleted ones and the next value. The answer includes changes that a slow device sends late, which `updated_after` skips. The cloud, a computer and a browser's offline copy answer the same question. A class that implements `DatabaseAdapter` must add `queryChanges`.
