---
"@starkeep/storage-sqlite": patch
"@starkeep/storage-aurora-dsql": patch
"@starkeep/sync-engine": minor
---

An answer about shared entries that a later answer has overtaken changes nothing on the computer, and the sync goes on with a new request. A change from a computer whose clock runs ahead gets a time that the cloud takes at the next request. A member's own rows and the app's shared entries keep one limit of 3,000,000 bytes for each answer: `roomBeside` names what the own rows leave, and `bytesInReply` counts what an entry takes in the function's reply. The cloud loads at most 100 shared entries at once for an answer. Shared entries and the person's changes travel with each request of a sync that sends no own rows, so a long load of own rows and files no longer holds them back. A sync ends once the entries and changes that waited at its last request are through, also while the app goes on writing.
