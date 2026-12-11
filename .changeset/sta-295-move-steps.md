---
"@starkeep/storage-adapter": minor
"@starkeep/storage-sqlite": minor
---

A migration can rename a schema or an index and move stored files. A program that opens an existing SQLite store passes `migrate.objects`, which moves the store's files, or `"none"` for a store without files. Without either, a migration that moves files refuses before any change.
