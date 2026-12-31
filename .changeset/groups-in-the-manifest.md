---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
"@starkeep/common-data-api": minor
"@starkeep/sync-engine": minor
---

An app's manifest can put the entries of a shared table into groups with `"in": "groups"`. Each group has one owner, who lets other users of the app read, or read and write, and the cloud checks the list at every request. The table lives in the cloud alone, so it cannot have `"offline": true`, and `protocolMinVersion` must be 1.9.0 or later. `PROTOCOL_VERSION` is now 1.9.0.

The consent to a cloud install names the tables with groups, and an update that adds one asks again.
