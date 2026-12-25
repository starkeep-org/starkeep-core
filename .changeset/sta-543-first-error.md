---
"@starkeep/storage-aurora-dsql": patch
---

An app's failed write to the cloud reports its own error, and not the error of the `ROLLBACK` after it.
