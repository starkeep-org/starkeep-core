---
"@starkeep/storage-sqlite": minor
---

The copy before a migration that changes stored data is whole or absent. `migrate.copies`, a `StoreCopies`, replaces `migrate.backupPath`: it names the copy's path, begins a copy in a file of this run's own after it deletes what stopped runs left, and deletes and renames a file. On Node, `nodeStoreCopies` from `@starkeep/storage-sqlite/node` gives one. The runner renames the finished copy, replaces the copy that a stopped run left, and keeps the copy of another process that finished the upgrade meanwhile. A copy that fails stops the upgrade before any change. An upgrade that a full disk stops says to free some space and start again.

A migration that moves stored files holds the store's write lock from the move to its end.
