---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-sqlite": minor
---

The shared entries and the names of other people leave a computer when its sign-in ends, by a sign-out or because the pool refuses to renew it. A copy with a change that waits for the cloud stays closed until the same person signs in again. `endClosedCopies` removes the copies, and `emptyLog` clears SQLite's log of their text. `signOut` takes a function that runs once the device holds no session, before the pool answers.

A device keeps its sign-in after an answer of the pool that is no refusal, such as too many requests, which Cognito also answers with 400. `endsSignIn` holds the list of refusals.
