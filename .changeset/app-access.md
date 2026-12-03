---
"@starkeep/protocol-primitives": minor
---

`APP_ACCESS_ROUTE` names `GET /data/access`, where the cloud data server answers the calling app's installed grants and declared label keys as an `AppAccessAnswer`. `appAccessAnswer` builds the answer from an `AccessGrants`, `parseAppAccess` reads the `grants` and `labelKeys` fields back, and `grantsOfAppAccess` turns them into the `AccessGrants` the cloud enforces.
