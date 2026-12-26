---
"@starkeep/sync-engine": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/common-data-api": minor
---

A node stores each change that it makes itself whole or not at all. A deletion or a restore of a photo with its previews, their labels and their metadata, a new photo with its capture time and preview, metadata that an app adds later, and a request that replaces one label and clears another each take one transaction. Before, a device that synced in between, or a server that stopped in between, kept a part of the change for good. The cloud and a computer take part with this release, and a browser's offline copy with the next build of its app.

The cloud refuses to delete or to restore a photo when the photo and its previews have too many labels for one transaction of its database, which changes at most 3,000 rows and 10 MB. A deletion passes with about 1,400 labels with the longest values, or with about 2,600 short ones. The routes answer 409 with the error `TooManyLabels` and store nothing. Before, such a deletion answered 500 and left the photo deleted with live labels. A computer deletes and restores such a photo, and its sync brings the change to the cloud.

Two deletions of one photo at the same moment no longer leave its labels with another time than the photo. Before, a later restore brought the photo back without its labels.

A label that arrives while its photo is deleted no longer differs between the cloud and a device. `tombstoneLabelsForRecord` leaves a label with a later change than the deletion live, as it leaves a label that arrives after the deletion.

`batch` of the Aurora DSQL store refuses more than 3,000 rows with the error code `54000` and the text `transaction row limit exceeded`, as the database does. The shared metadata route and `putMetadata` of the SDK write nothing for a deleted record. A request that replaces some labels and clears others, and is too large for one transaction, lands as two changes, one after the other. `setLabels` and `retractLabels` of the SDK store a call of any size in one transaction and split none, so a store with a limit refuses a call above it and stores nothing.

A request to the cloud's route `data/labels/values` that only clears labels works. Before, a request whose entries all had empty `values` answered 500 and cleared nothing (STA-568). A computer answered such a request rightly.

New exports: `replaceAndClearLabels` in `@starkeep/common-data-api`, `putRecordMetadata` in `@starkeep/storage-adapter`, and `exceedsTransaction` in `@starkeep/sync-engine`. `changeLiveRecord` takes further operations that land in its transaction.
