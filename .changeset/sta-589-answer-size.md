---
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/sync-engine": minor
---

An app's long entries reach every device. An answer of the cloud now holds at most 3,000,000 bytes of rows, and the device asks again for the rest. Before, the cloud read up to 1,000 whole rows for one answer. When they passed 6 MB, the answer failed, and the app stopped syncing on that device in both directions. The cloud's update alone fixes this, and no device needs a new version.

A store can offer two new methods, `measureSince` and `readThrough`, and then loads only the rows that an answer takes. A store without them needs no change: its answers keep the same limit, and it still loads up to 1,000 whole rows for each table.
