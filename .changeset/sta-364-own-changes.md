---
"@starkeep/sync-engine": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/common-data-api": minor
---

A node stores each change that it makes itself whole or not at all. A deletion or a restore with the labels and the metadata of a photo, a new photo with its capture time and preview, metadata that an app adds later, and a request that replaces one label and clears another each take one transaction. Before, a device that synced in between, or a server that stopped in between, kept a part of the change for good. The cloud and a computer take part with this release, and a browser's offline copy with the next build of its app.

The cloud can delete and restore a photo with more than 3,000 labels. It takes several transactions, and no device is sent any part before the last one is stored. When the request stops in between, a repeated request finishes it.

`batch` of the Aurora DSQL store refuses more than 3,000 rows with the error code `54000`, as the database does. The shared metadata route writes nothing for a deleted record.

New exports: `replaceAndClearLabels` in `@starkeep/common-data-api`, `putRecordMetadata` in `@starkeep/storage-adapter`, and `storeOwnChange`, `inParts`, `exceedsTransaction` and `MAX_CHANGE_ROWS` in `@starkeep/sync-engine`. `changeLiveRecord` takes further operations that land in its transaction.
