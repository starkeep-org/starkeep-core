---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/admin-installer": minor
---

The cloud's half of a sync of shared entries, `answerSharedExchange`. It judges each change that a computer sends by the rule of the table, the author and the size, merges it field by field, and answers which changes it kept or refused. The news holds the entries that the computer lacks, only from tables with the mark `offline`. The cloud data server answers the field `shared` of a sync for a signed-in computer alone.
