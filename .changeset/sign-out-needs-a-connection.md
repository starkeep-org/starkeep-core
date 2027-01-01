---
"@starkeep/app-client": minor
---

Signing out of an app with an offline copy needs a connection. `signOut()` of the client of `openOfflineData` now ends the app's session itself, and deletes the copy only after the app's server answered. Without an answer, it says `refused: "no-connection"`, and the member stays signed in with the copy and the waiting changes. Until now, the copy went while the session lived on, so the app opened again as the same person at the next connection. The answer also has `signOutUrl`, the platform's sign-out page to visit next. An app with a sign-out button has to show the refusal, for example "You need a connection to sign out." This also applies to an app that keeps only its members' own rows offline. `POST /api/session/sign-out` takes a `userId`, and leaves the session of another member alone.
