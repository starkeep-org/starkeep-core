---
"@starkeep/app-client": minor
---

A call of `signedFetch` can carry the mark of the app's own server code, with the new option `appServer`. The cloud keeps requests about shared files for marked calls, and the data proxy never marks what it forwards. Calls without the option stay as they were.
