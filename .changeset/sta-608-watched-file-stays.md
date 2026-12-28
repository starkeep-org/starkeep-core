---
"@starkeep/storage-fs": patch
---

Storing content never changes a file in a watched folder. `put` wrote through the link to a watched file, so an app that added the earlier content of an edited file replaced the edit, and an app that added a deleted file's content put the file back into the folder. The store now keeps the added content as a copy of its own. An error halfway leaves the earlier object whole.
