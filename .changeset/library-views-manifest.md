---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
---

An app's manifest can offer views of a member's library with the new entry `infraRequirements.libraryViews`. The entry names the tables, columns and label keys that another member may read, beside the records of the app's file types, and two short texts for the consent dialog. The app must target the cloud and set `protocolMinVersion` to 1.3.0 or later. `PROTOCOL_VERSION` is now 1.3.0.
