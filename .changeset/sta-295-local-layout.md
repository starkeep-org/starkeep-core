---
"@starkeep/protocol-primitives": minor
"@starkeep/storage-sqlite": minor
"@starkeep/app-client": patch
---

Migration `0002_common_data` moves every SQLite store to the common data layout: common data under `common_data_` tables, the platform's own tables under `platform_`, and files under `common-data/`. A program that opens an existing store passes `migrate.objects`. `libraryKeyColumns` covers the upload queue. A store that a run creates takes no copy before its breaking migrations.
