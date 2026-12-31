---
"@starkeep/storage-adapter": minor
"@starkeep/common-data-api": minor
"@starkeep/storage-sqlite": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/sync-engine": patch
"@starkeep/app-client": minor
---

An app gets an error when it saves an entry of its own data that is too large for the cloud. One text holds at most 1 MB, and one entry at most 2 MB. A larger save answers 400 with the code `entry-too-large` on a computer, in a browser's offline copy and in the cloud, and stores nothing. Before, a computer or a browser stored the entry, and the app's later entries never reached the cloud. An app shows the sentence in `error` and keeps the typed text. An entry that is too large already can still get shorter, and the app can delete it. `requireOwnEntryFits` holds the rule for both stores, and `rowRequestRefusal` makes the answer.
