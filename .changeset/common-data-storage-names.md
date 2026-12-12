---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-adapter": minor
"@starkeep/sync-engine": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/storage-sqlite": minor
---

Names for the records every granted app reads say "common data" instead of "shared", without aliases. The stored names change with them: the object prefix, the database schema and tables, and the digest scope's wire value.

- `@starkeep/protocol-primitives`: `sharedObjectPrefix` is now `commonDataObjectPrefix`, which returns `common-data/<userId>/`, and `categoryFromSharedObjectKey` is `categoryFromCommonDataObjectKey`.
- `@starkeep/storage-adapter`: `DatabaseAdapter.queryShared` is now `queryCommonData`, `SharedQueryTarget` is `CommonDataQueryTarget`, `SharedQueryDialect` is `CommonDataQueryDialect`, `sharedQuerySchema`, `sharedQueryTableName`, `sharedQueryExcludesSoftDeleted` and `sharedQueryDiscriminant` are `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryExcludesSoftDeleted` and `commonDataQueryDiscriminant`.
- `@starkeep/sync-engine`: the `syncSharedRecords` option is now `syncCommonRecords`, and `SHARED_DIGEST_SCOPE` is `COMMON_DATA_DIGEST_SCOPE`, whose value is `"common-data"`.
- `@starkeep/storage-aurora-dsql` and `@starkeep/storage-sqlite`: the adapters implement `queryCommonData`.
