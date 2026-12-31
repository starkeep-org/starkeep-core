---
"@starkeep/sync-engine": minor
"@starkeep/app-client": minor
---

An app's long entries leave every device. A sync request now holds at most 2,500,000 bytes of rows, and the rest follows in further requests of the same sync. Before, a device sent up to 1,000 rows at once. From about 6 KB for each row, the cloud refused the request at every sync, and the rows stayed on the device. Photos with long metadata and labels follow the same limit.

Every device that sends needs this version: a computer with the Starkeep update, a phone with a new build of its app, and a browser that keeps an offline copy with a new release of the app. Until its update, a device keeps the rows and loses none.

Update the cloud first, with the version that limits its answers. An earlier cloud takes the smaller requests, but it cannot answer a device for which more than 6 MB of entries wait. The app then stops syncing on that device in both directions until the cloud's update, and no entry gets lost.

One entry that the cloud cannot store still never reaches it: the cloud's database takes at most 1 MiB in one text and 2 MiB in one entry. The later changes of the same app on this device wait behind the entry until it gets shorter. A deletion of the entry does not end the wait. A sync beside an entry above 6 MB now throws `SyncRefusedError` for the status 413, so `checkNow()` counts the waiting changes as missing at the peer and repairs other losses.
