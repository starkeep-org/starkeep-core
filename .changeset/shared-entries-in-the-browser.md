---
"@starkeep/app-client": minor
"@starkeep/admin-manifest": minor
"@starkeep/protocol-primitives": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/sync-engine": minor
---

An app's page can read, add, change and delete shared entries without a connection. Mark a table of `appSharedData` with `"offline": true`, ask for protocol version 1.11.0 and set `offline.replica`. Each user's browser then keeps a copy of the table. The page calls the functions for shared entries from `@starkeep/app-client/browser/shared-data` with the client of `openOfflineData` as `copy`. `listRefusedChanges` and `removeRefusedChange` name and remove the changes that the cloud did not take. When the person's session ends by itself, the list is there again after the next sign-in. The client has the new members `ready`, `onEntries` and `userId`, and the new `reason` `not-stored` says that the browser could not keep a change.

A manifest with `"offline": true` on a shared table now installs, where the version before refused it. The parts for the copy that the packages already held are in use now.

The install consent names each marked table. On the shared address it says that other apps can read the copy with other people's entries.

An offline-ready app shows the copy of the last person after one second when the session's answer is slow. In a new browser, the copy opens without a reload when the answer comes within a minute.

`sync()` of the client starts a new sync after one that is under way, so `complete` covers every change that waited at the call. For an app with such entries, a second tab gets the outcome too.
