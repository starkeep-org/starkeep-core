---
"@starkeep/admin-manifest": minor
"@starkeep/app-client": minor
"@starkeep/common-data-api": minor
"@starkeep/protocol-primitives": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/storage-sqlite": minor
"@starkeep/sync-engine": minor
---

An app sends one change of a shared entry, and Starkeep finishes the whole action, online and after a sync. A table of `appSharedData` gets three new keys with protocol version 1.12.0, which `PROTOCOL_VERSION` now names:

- `belongsTo` names the tables to whose entries an entry belongs. Deleting a task then also deletes its comments, whoever added them.
- `numberedBy` names the field in which Starkeep numbers the entries of each group, or of all users. A number never changes and never comes back for another entry.
- `holdsFiles` says that the key of each entry is the ID of a file of the group. Deleting the entry, or the one to which it belongs, removes the file.

An entry for something that somebody deleted gets a 409 with the code `parent-deleted`, and `@starkeep/app-client` answers the new `reason` `parent-deleted`. In a browser's copy, a deleted task hides its comments at once, and a refused deletion shows all of them again. A new task gets its number with the first sync.

The install consent names the tables whose entries go along, and an update that changes `belongsTo` or `holdsFiles` asks again. Table changes that would number an old field, or stop numbering one, stop the update before anything changes.
