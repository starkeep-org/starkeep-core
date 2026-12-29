---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
"@starkeep/common-data-api": minor
"@starkeep/sync-engine": minor
---

An app's manifest can mark a shared table with `"offline": true`. The computer of every user of the app then keeps a copy of the table's entries. The app must target `local` and set `protocolMinVersion` to 1.7.0 or later. `PROTOCOL_VERSION` is now 1.7.0.

The consent to a cloud install names the marked tables, and an update that marks another table asks again.
