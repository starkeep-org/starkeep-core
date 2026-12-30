---
"@starkeep/app-client": minor
"@starkeep/common-data-api": minor
"@starkeep/protocol-primitives": minor
"@starkeep/storage-aurora-dsql": patch
"@starkeep/storage-sqlite": minor
---

An app on a signed-in computer reads and changes the shared entries of its tables marked with `"offline": true`, also without a connection. The app client names three more reasons of a refusal: `not-allowed`, `sign-in` and `not-loaded`. In the cloud, `not-allowed` takes the place of `other` for an account that may not use the app. `signedInPerson` names the person who signed the computer in, and `listRefusedChanges` lists the changes that the cloud did not take.
