---
"@starkeep/common-data-api": patch
"@starkeep/storage-adapter": patch
---

A list ordered by capture time, and every public link, now works in the cloud for an app that may read only images, only videos, or neither. The query used to read the metadata of both, and the cloud database refused the whole query.

A list with `variant` leaves out each derived copy of a type that the app may not read. Both data servers used to answer with a URL to its file.
