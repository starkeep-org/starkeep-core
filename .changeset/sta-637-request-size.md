---
"@starkeep/sync-engine": minor
"@starkeep/app-client": minor
---

An app's long entries leave every device. A sync request now holds at most 3,000,000 bytes of rows, and the rest follows in further requests of the same sync. Before, a device sent up to 1,000 rows at once. From about 6 KB for each row, the cloud refused the request at every sync, and the rows stayed on the device. Photos with long metadata and labels follow the same limit.

Every device that sends needs this version: a computer with the Starkeep update, a phone with a new build of its app, and a browser that keeps an offline copy with a new release of the app. The cloud needs no update. Until its update, a device keeps the rows and loses none.

One entry that alone passes 6 MB still never reaches the cloud, and the later changes of the same app on this device wait behind it until the entry gets shorter. A deletion of the entry does not end the wait. A sync beside such an entry now throws `SyncRefusedError` for the status 413, so `checkNow()` counts the waiting changes as missing at the peer and repairs other losses.
