---
"@starkeep/sync-engine": minor
---

`createHttpSyncTransport` accepts a `signRequest` that answers asynchronously, as a browser's WebCrypto key signs. `createChannelSyncStateStore` keeps one app channel's sync state beside Drive's in one database, with the node's one clock shared.
