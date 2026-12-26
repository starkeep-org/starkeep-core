---
"@starkeep/sync-engine": patch
---

A photo's file no longer stays missing in the cloud when a check finds lost photos, the app stops before its uploader reads them, and a second check then finds a later loss. The uploader used to skip the files that only the first check covered.
