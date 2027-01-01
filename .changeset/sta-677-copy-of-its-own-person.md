---
"@starkeep/app-client": patch
---

An offline copy in the browser works with the session of its own person alone. When another person is signed in to the app in the same browser, the copy reads `signed-out` in every tab and keeps its waiting changes until its own person signs in again. The registration of a browser's key names the person of the copy, and the app's server answers 409 for another person's session. A page built with an earlier release names no person and goes on working.
