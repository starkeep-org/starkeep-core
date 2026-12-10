---
"@starkeep/storage-sqlite": minor
---

Every SQLite store now keeps a migration ledger, `platform_schema_migrations`. `SqliteDatabaseAdapter.init` runs `migrateLocalStore`: a new store runs `0001_baseline`, a store from before the ledger gets the columns earlier builds added and a stamp at `0001_baseline` with no row changed, and later migrations run in order, one transaction each. A store that matches no Starkeep layout, or that holds a breaking migration the build does not know, is refused before any change with a `MigrationError`. The adapter's new `migrate` option records the build, runs an app's own namespaced migrations after the platform's, and names where to copy the store before a breaking migration. The fresh-start contract is gone: the local schema changes only through new migrations.
