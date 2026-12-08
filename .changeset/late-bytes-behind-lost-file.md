---
"@starkeep/protocol-primitives": minor
"@starkeep/sync-engine": patch
---

`HLCClock` carries the `nodeId` its timestamps name. A clock from `createHLCClock` already has it; a hand-written `HLCClock` must add it.

`@starkeep/sync-engine` uploads a node's own file whose bytes come back after discovery passed its row, even while an older file of that node stays lost. The uploader queues such a file as blocked rather than passing over it, so `uploader.stats().blocked` now counts every file of this node whose bytes are missing. A blocked file leaves the queue once the cloud's walk has passed it or its item is deleted.
