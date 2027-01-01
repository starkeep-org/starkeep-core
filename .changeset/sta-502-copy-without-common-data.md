---
"@starkeep/app-client": patch
---

An offline-ready app works in the browser for a member without common data. Until now, the copy read `refused`, and changes to the app's own rows stayed counted as waiting after the cloud had them, so a sign-out asked about them. The copy now reads `offline-ready`, and the count returns to 0. The status `refused` stays for a member who lost common data while a change to a common record waits, and `pendingChanges()` then counts such changes alone. An app whose installed access names no common data no longer asks the cloud for any.
