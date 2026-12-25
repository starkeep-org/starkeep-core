---
"@starkeep/sync-engine": patch
---

A repair towards the cloud, which `verify()` arms, ends once the cloud holds the rows. Before, the repair waited for the cloud to report files of the same device up to the lost rows. An app's plain rows and a device's labels carry no files, so that report never came. The device then sent the same rows again in every later sync, and a repair of more than one page never finished a sync. The first sync with this version also ends such a repair that an older version left behind.

A repaired row also gets its file back when an older file was still uploading at the check. Before, the row returned to the cloud without its file, and a later check named no missing file.
