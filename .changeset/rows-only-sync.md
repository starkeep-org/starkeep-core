---
"@starkeep/sync-engine": minor
---

`sync()` and `exchange()` take `downloadFiles: false`, which moves every row and label both ways and downloads no file. The files stay owed, and the next sync that may download fetches them. A device on a metered connection can stay in step this way without downloading photos or videos.
