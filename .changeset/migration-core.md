---
"@starkeep/storage-adapter": minor
---

Versioned migrations: `defineMigration` checks a migration of typed steps (`baseline`, `createTable`, `createIndex`, `addColumn`, `backfill`, `grant`, `renameTable`, `renameColumn`, `rewriteKeyPrefix`) and refuses a breaking one that does not declare `pendingChanges`. `compareLedger` judges a store's ledger against the migrations a build knows as current, behind, ahead by additive migrations, or ahead by a breaking one. The message functions give the lines and refusals that the runners, the data servers and the CLI print.
