---
"@starkeep/sync-engine": minor
"@starkeep/storage-adapter": minor
---

A sync engine can compare its rows with the peer by itself. With the new option `selfCheck`, `sync()` runs the comparison of `checkNow()` at its end when a check is due: every 7 days, or every 30 days for a channel above 50,000 rows, plus up to 20 random hours. The next sync repairs what is missing on either side. The option is off by default, and only the local data server sets it.

- A check never repairs before it judged, and a failed check never fails its sync.
- `sync()` returns after its check, which adds two requests to the peer. A `signal` that aborts ends the check before the second one.
- A peer can refuse a repair that a check started. The syncs then return `repairError` until the repair ends at the third refusal, and new rows still go out.
- A check that nobody asked for repairs the same span at most once in 30 days. `checkNow()` repairs every span at once, as before.
- These repairs send at most as many rows again in 30 days as the channel holds, or two pages in a small channel. A repair towards the peer offers only the files of the rows that it sends. `RepairFloor` marks it with the new optional field `ownFiles`. `checkNow()` has neither limit.
- `SyncStateStore` has two new optional methods, `getCheckRecord` and `replaceCheckRecord`. A store without them gets no check of its own. The two SQLite stores implement them under the key `check` of the table `sync_state`, and `createCheckRecordStore` gives them to a store of your own.
- With `selfCheck`, the tries of a change that does not get across survive a restart. A process that lives for two minutes can then name a loss beside such a change.
