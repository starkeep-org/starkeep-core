---
"@starkeep/protocol-primitives": minor
"@starkeep/sync-engine": patch
---

`HLCClock` carries the `nodeId` its timestamps name. A clock from `createHLCClock` already has it; a hand-written `HLCClock` must add it.

`@starkeep/sync-engine` uploads a node's own file whose bytes come back after discovery passed its row, even while an older file of that node stays lost. The uploader queues such a file as blocked rather than passing over it, and forgets a blocked file once the cloud's walk has passed it.
