---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-adapter": minor
"@starkeep/sync-engine": minor
"@starkeep/storage-aurora-dsql": minor
"@starkeep/storage-sqlite": minor
---

Names for the records every granted app reads say "common data" instead of "shared", without aliases. Stored names keep `shared`: the object prefix, the database schema and tables, and the digest scope's wire value.

- `@starkeep/protocol-primitives`: `sharedObjectPrefix` is now `commonDataObjectPrefix`, which still returns `shared/<userId>/`, and `categoryFromSharedObjectKey` is `categoryFromCommonDataObjectKey`.
- `@starkeep/storage-adapter`: `DatabaseAdapter.queryShared` is now `queryCommonData`, `SharedQueryTarget` is `CommonDataQueryTarget`, `SharedQueryDialect` is `CommonDataQueryDialect`, `sharedQuerySchema`, `sharedQueryTableName`, `sharedQueryExcludesSoftDeleted` and `sharedQueryDiscriminant` are `commonDataQuerySchema`, `commonDataQueryTableName`, `commonDataQueryExcludesSoftDeleted` and `commonDataQueryDiscriminant`, and `SHARED_RECORD_COLUMNS`, `SHARED_RECORD_PROJECTION_ONLY` and `SHARED_RECORD_ORDER_ONLY` are `COMMON_RECORD_COLUMNS`, `COMMON_RECORD_PROJECTION_ONLY` and `COMMON_RECORD_ORDER_ONLY`.
- `@starkeep/sync-engine`: the `syncSharedRecords` option is now `syncCommonRecords`, and `SHARED_DIGEST_SCOPE` is `COMMON_DATA_DIGEST_SCOPE`, whose value stays `"shared"`.
- `@starkeep/storage-aurora-dsql` and `@starkeep/storage-sqlite`: the adapters implement `queryCommonData`.
