---
"@starkeep/sync-engine": patch
---

A sync ends when the cloud cannot read one of an app's tables. The device sent the same rows again and again within one sync, up to 10,000 rounds. The device now repeats such a shipment once and then stops as stalled, and its next sync tries again. Common records and other apps sync as before.
