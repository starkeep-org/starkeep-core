---
"@starkeep/storage-adapter": minor
"@starkeep/sync-engine": minor
---

The check of `verify()` names no loss for a change that is on its way. It asks both sides before and after the counts whether they owe the other a row, and judges only when neither does. The new field `VerifyResult.settled` says whether the check judged. When it is false, the check armed no repair, and a later try may say more. The check sends one more request, which any cloud that answers the check understands.

The new method `SyncEngine.checkNow()` is the check for a person who waits. It makes up to five tries with a sync between two of them. "Check now" in Admin calls it and says "changes still moving" when somebody keeps writing.

`checkNow()` waits for rows that move, and never for rows that stand still. A row stands still when three tries at least a minute apart did not bring it across, because the cloud refuses the row or because this node cannot store it. Such a row counts as missing, and so does a new row that waits behind it. All syncs of one check are one try. The new option `SyncEngineOptions.monotonicNow` sets the clock for tests.

The numbers of a check count rows, not spans of about three days. The field `VerifyResult.divergentBuckets` is now `missingAtPeer`. `missingLocally`, `pendingUpload` and `pendingDownload` keep their names. `bucketsPeerIsMissing()` returns the number of missing rows as the count of each bucket.

`raiseInboundFloors()` of the storage adapter is gone. A check arms no repair while one moves, so `armRepairFloors()` serves both directions, and a repair that one row holds no longer keeps an older lost row from coming back.

A repair ends before the first row that stands still. A check arms none for a span that lacks only such rows, and a round with a repair leaves them to the next round. The new `bucketOf()` of the storage adapter names the bucket that a row counts in.
