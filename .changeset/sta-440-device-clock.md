---
"@starkeep/protocol-primitives": minor
---

A device whose clock is wrong keeps syncing. `createCloudTokenSource` counts an ID token's age by the device's own clock from the moment the device asked for the token, and takes the token's life from its `iat` and `exp`, so it no longer compares the device's clock with the cloud's. `CloudTokenSource` gains the required method `refused(token)`, which `withUserToken` calls when the cloud answers 401, so the next request carries a new token. A host that writes its own `CloudTokenSource` adds the method. `IdTokenClaims` gains `iat`.
