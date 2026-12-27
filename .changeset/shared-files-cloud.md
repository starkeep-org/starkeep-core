---
"@starkeep/common-data-api": minor
"@starkeep/storage-aurora-dsql": minor
---

The cloud records the files that all users of an app keep together in a table of the app, `_starkeep_shared_files`. The install creates the table, and no address for entries reaches it. A version of the app without shared files leaves the table and its files for a later version. The new class `DsqlSharedFiles` reads and changes the rows, and `keepsSharedFiles` says whether the installed version declares shared files.

The cloud data server answers four requests about shared files, and only an app's own server gets an answer. The app starts an upload, confirms the file, asks for links and removes files. A file holds at most 25 MB, the files of an app hold at most 1 GB together, and a link lives five minutes.
