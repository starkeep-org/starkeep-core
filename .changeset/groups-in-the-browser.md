---
"@starkeep/app-client": minor
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-adapter": minor
"@starkeep/common-data-api": minor
"@starkeep/storage-aurora-dsql": minor
---

An app's page can read and change the entries of groups without a connection. Mark a table with `"in": "groups"` with `"offline": true` too. Each user's browser then keeps the entries of the groups that the person may read, with the rights, the people and the names. `@starkeep/app-client/browser/shared-data` exports the functions for groups. A change of a group itself needs a connection, and the copy syncs after it. A group that the person lost leaves the browser at the next sync, and every other group stays. `listRefusedChanges` names a change that the person may no longer make with the code `read-only`.

`createGroup` takes up to 20 first `entries`, and nobody ever sees the group without them.

Migration `0007_app_shared_groups` adds the list of groups to the table of the copies.
