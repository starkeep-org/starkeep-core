---
"@starkeep/sync-engine": patch
---

Send a device's new rows beside rows that the cloud does not keep. A device that missed an edit offers its older version of the row in every sync, and the cloud keeps the newer one. After three such syncs, the engine stopped every row of the device until a `verify()` or a restart. Now only the repeated rows wait, and they cost no request. A new row goes out in the next sync, also when the repeated rows fill more than one page.

`SyncResult.refusedAuthors` names the writers of the waiting rows. The field clears once the cloud holds a newer row of the writer, or once the device no longer has the repeated rows to send. A sync that ends with a file that does not move now counts as well.
