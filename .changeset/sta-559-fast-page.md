---
"@starkeep/sync-engine": patch
---

A sync that brings the cloud many labels at once is fast again. The cloud stores consecutive label changes of one device in one transaction, up to 1,250 labels, so 1,000 labels with a time each take one transaction instead of 1,000. A page that the cloud holds already writes nothing. Each change is still stored whole or not at all. When another device keeps writing the same labels, or the database reaches a limit, the cloud stores the changes in smaller groups.
