---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/sync-engine": minor
---

The parts of a later copy of shared entries in the browser can hold the names of an app's people, end the copy of one set alone, end the copies that a sign-out closed, drop entries that a cloud operator deleted with the app's cloud data, keep a change with a field that the cloud does not know yet, and take a refused change off the list. An end of a copy overwrites the removed text in the database file. No part of Starkeep uses them yet, and their functions may still change. Migration `0006_app_shared_people` adds an empty table for the names, and columns to the empty table of the copies.
