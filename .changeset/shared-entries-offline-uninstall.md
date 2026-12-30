---
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": patch
---

An uninstall on a computer keeps the copy of the app's shared entries with the changes that wait, and a reinstall sends the changes. "Delete data" removes both. `dropSharedCopies` removes the copies of an app, and `countSharedCopies` counts their entries and waiting changes.

The cloud ends no copy while it installs an app again. A refused change that the cloud's version of the app does not know comes back with the entry that the cloud holds.
