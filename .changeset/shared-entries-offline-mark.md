---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
"@starkeep/common-data-api": minor
"@starkeep/sync-engine": minor
---

An app's manifest can mark a shared table with `"offline": true`. A computer then keeps a copy of the table's entries for the user who signed it in, when that user's account may use common data. Files and names of people still need a connection to the cloud, and a change of another user can take up to 15 minutes to arrive. The app must target `local` and set `protocolMinVersion` to 1.7.0 or later. `PROTOCOL_VERSION` is now 1.7.0.

The consent to a cloud install names the marked tables, and an update that marks another table asks again.
