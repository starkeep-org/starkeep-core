---
"@starkeep/app-client": minor
---

A call of `signedFetch` can carry the mark of the app's own server code, with the new option `appServer`. The cloud keeps requests about shared files for marked calls, and the data proxy never marks what it forwards. Calls without the option stay as they were.

Four new functions keep files that all users of an app reach: `startSharedFile`, `keepSharedFile`, `sharedFileLinks` and `removeSharedFile`. The app decides who may open, add and remove a file. On a computer each function answers `cloudRequired`. `sharedFileHeaders` names the type and the file name under which a browser gets such a file.
