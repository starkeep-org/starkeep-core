---
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/storage-sqlite": patch
---

`SharedEntryWriter` has the new required field `mayWrite`, and a write of a person who may only read throws `ReadOnly`. `loadGroupNamespace` answers the tables of an app whose entries belong to groups, and `readGroups` reads one of them over several groups.
