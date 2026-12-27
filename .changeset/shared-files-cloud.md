---
"@starkeep/common-data-api": minor
"@starkeep/storage-aurora-dsql": minor
---

The cloud records the files that all users of an app keep together in a table of the app, `_starkeep_shared_files`. The install creates the table, and no address for entries reaches it. A version of the app without shared files leaves the table and its files for a later version.
