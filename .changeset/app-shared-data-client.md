---
"@starkeep/app-client": minor
"@starkeep/protocol-primitives": minor
---

An app's server can read and change app shared data. `listSharedEntries`, `addSharedEntry`, `putSharedEntry`, `changeSharedEntry` and `deleteSharedEntry` act for the signed-in person, and `listPeople` answers the names of the app's users. A refusal says whether the person is not the author, the entry changed since the read, the entry is missing, the entry would hold more than 32 KiB, or the app runs on a computer, where shared entries do not exist.
