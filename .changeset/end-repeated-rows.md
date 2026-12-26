---
"@starkeep/sync-engine": patch
"@starkeep/app-client": patch
---

End a sync that sends the same rows again and again. When the cloud answers without an error and never reports those rows as held, a sync sends them twice and goes on with everything else. It sends them again after 30 seconds if it still runs then, and otherwise in the next sync. A sync with nothing else to move ends with `complete: false` and `stalled: true`, and `ExchangeResult.refusedAuthors` of its last round names the writers of the rows. Before, one sync could send the same rows 10,000 times beside a file that never downloads.

The local data server names the state as the channel's `lastError` in `/sync/status` and keeps its usual sync interval.

`SyncResult.repairError` now also names a refused repair when rows wait or a file does not move, and a browser copy then counts its changes as unsent.
