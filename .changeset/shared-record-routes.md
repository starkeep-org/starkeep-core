---
"@starkeep/shared-space-api": minor
---

`answerSharedRecordRoute` answers the data proxy's shared-record routes (records, their metadata, labels and deletes) over a SQLite node's database, with the node's grants, label keys, availability and file URLs passed in. The local data server and a browser's offline copy both call it. `adapterRecordStore` gives a node without the SDK the record reads and the metadata write that moves a record's clock.
