---
"@starkeep/storage-sqlite": minor
---

The copy before a migration that changes stored data is whole or absent. `migrate.copies`, a `StoreCopies`, replaces `migrate.backupPath`: it names the copy's path and how to delete and rename a file. On Node, `nodeStoreCopies` from `@starkeep/storage-sqlite/node` gives one. The runner copies the store to `<path>.partial`, renames the finished copy, and replaces the copy that a stopped run left. A copy that fails stops the upgrade before any change.
