---
"@starkeep/sync-engine": patch
---

A device no longer misses a row that another writer stored while the device or the cloud read its tables one after the other. Each side now reads the highest change times of all its tables before the first scan, and holds back every row above them. The held-back row travels with the next sync. The cloud's update protects devices on every version as they receive rows, and a device's own update protects the rows that it sends.

`cutRound` takes the bound as a required argument, and the new function `scanBound` makes the bound from the marks of the tables.
