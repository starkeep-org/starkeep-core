---
"@starkeep/protocol-primitives": minor
---

Protocol version 1.10.0. On a computer whose account has no common data, `GET /sync/status` answers `library: { syncs: false, reason: "no-common-data" }` (`LibrarySync`), and the library starts to sync by itself once the account gets common data. `createCloudTokenSource` takes `onRefreshed`, which hears each new ID token before a request carries it.
