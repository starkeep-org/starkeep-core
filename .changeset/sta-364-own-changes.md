---
"@starkeep/sync-engine": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/common-data-api": minor
---

A node stores each change that it makes itself whole or not at all. A deletion or a restore with the labels and the metadata of a photo, a new photo with its capture time and preview, metadata that an app adds later, and a request that replaces one label and clears another each take one transaction. Before, a device that synced in between, or a server that stopped in between, kept a part of the change for good. The cloud and a computer take part with this release, and a browser's offline copy with the next build of its app.

The cloud can delete and restore a photo with more than 3,000 labels. It takes several transactions, and no device is sent any part before the last one is stored. When the request stops in between, a repeated request finishes it.

Two deletions of one photo at the same moment no longer leave its labels with another time than the photo. Before, a later restore brought the photo back without its labels.

A label that arrives while its photo is deleted no longer differs between the cloud and a device. `tombstoneLabelsForRecord` leaves a label with a later change than the deletion live, as it leaves a label that arrives after the deletion.

`batch` of the Aurora DSQL store refuses more than 3,000 rows with the error code `54000` and the text `transaction row limit exceeded`, as the database does. The shared metadata route and `putMetadata` of the SDK write nothing for a deleted record. A request that replaces some labels and clears others, and changes more than 3,000 rows, lands as two changes, one after the other. `setLabels` and `retractLabels` of the SDK store a call of any size in one transaction and split none, so a store with a limit refuses a call above it and stores nothing.

New exports: `replaceAndClearLabels` in `@starkeep/common-data-api`, `putRecordMetadata` in `@starkeep/storage-adapter`, and `storeOwnChange`, `inParts`, `exceedsTransaction` and `MAX_CHANGE_ROWS` in `@starkeep/sync-engine`. `changeLiveRecord` takes further operations that land in its transaction.
