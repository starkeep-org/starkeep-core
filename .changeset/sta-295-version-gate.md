---
"@starkeep/sync-engine": patch
---

`createSyncVersionGate` runs one check of the cloud's `/health` at a time. Every caller during a check waits for its answer, so no round runs beside the first check. The gate asks again at the next round while the cloud has never answered, and one check waits at most `timeoutMs`, 10 seconds by default.
