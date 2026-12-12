---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/storage-adapter": minor
"@starkeep/storage-sqlite": patch
"@starkeep/sync-engine": patch
---

Every app's own cloud tables live in the schema `app_data`, and a table `notes` of the app `planner` is `planner__notes`. `@starkeep/protocol-primitives` exports `APP_DATA_SCHEMA`, `cloudAppTableName` and `cloudAppTable`, and `@starkeep/storage-aurora-dsql` no longer exports `appSchemaName`. Cloud migration `0003_app_data` moves the tables of an existing cloud. `@starkeep/storage-adapter` gains the migration step `gatherAppTables` and the error code `CANNOT_RUN`, for a migration that refuses before any change. SQLite stores refuse the step.
