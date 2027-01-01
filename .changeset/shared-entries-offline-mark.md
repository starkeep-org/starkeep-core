---
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
"@starkeep/common-data-api": minor
"@starkeep/sync-engine": minor
---

An app's manifest can mark a shared table with `"offline": true`. A computer then keeps a copy of the table's entries for the user who signed it in, when that user's account may use common data. A change of another user can take up to 15 minutes to arrive unless the app asks with `POST /sync/now?rows_only=1`, the app shows no files and no names of people on a computer yet, and the copy stays in the computer's database after the sign-out, closed. The app must target `local` and set `protocolMinVersion` to 1.7.0 or later. `PROTOCOL_VERSION` is now 1.7.0.

The consent to a cloud install names the marked tables, and an update that marks another table asks again.
