---
"@starkeep/protocol-primitives": minor
---

`SYNC_PROTOCOL_VERSION` is the whole number that devices and the cloud must share before they sync, 1 in this release. `SYNC_VERSION_HEADER` names the `Starkeep-Sync-Version` request header that carries a device's version, `readSyncVersion` reads a header or a `/health` field and counts a missing or malformed value as 1, and `syncVersionMismatchMessage` gives the cloud's refusal, naming the side to update. `syncVersionRefusal` builds the body of that 426 answer, and `UPGRADING_BODY` with `UPGRADING_RETRY_AFTER_SECONDS` describe a data server's 503 while an update holds it upgrading.
