---
"@starkeep/sync-engine": patch
"@starkeep/storage-adapter": patch
"@starkeep/storage-aurora-dsql": patch
"@starkeep/common-data-api": patch
---

A sync that brings the cloud many photos at once no longer runs into the time limit of the cloud's function. The cloud stores up to 250 consecutive photos of one device in one transaction, so 1,000 photos take four transactions instead of 1,000. Each photo still arrives together with its metadata or not at all. When the database refuses the metadata of one photo, or another device changes one of the photos meanwhile, the others still arrive. After the page, the cloud decides about archiving only for photos that have a standard preview.

`raise` of `DatabaseAdapter.batch` takes a list of times for each table instead of one time.
