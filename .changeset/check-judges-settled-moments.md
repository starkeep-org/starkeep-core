---
"@starkeep/storage-adapter": minor
"@starkeep/sync-engine": minor
---

The check of `verify()` names no loss for a change that is on its way. It asks both sides before and after the counts whether they owe the other a row, and judges only when neither does. The new field `VerifyResult.settled` says whether the check judged. When it is false, the check armed no repair, and a later try may say more. The check sends one more request, which any cloud that answers the check understands.

The new method `SyncEngine.checkNow()` is the check for a person who waits. It makes up to five tries with a sync between two of them. "Check now" in Admin calls it and says "changes still moving" when somebody keeps writing. A row that the cloud refuses in three syncs in a row counts as missing in the cloud, so it does not hold the check back.

The numbers of a check count rows, not spans of about three days. The field `VerifyResult.divergentBuckets` is now `missingAtPeer`. `missingLocally`, `pendingUpload` and `pendingDownload` keep their names. `bucketsPeerIsMissing()` returns the number of missing rows as the count of each bucket.
