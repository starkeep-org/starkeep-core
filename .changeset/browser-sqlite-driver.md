---
"@starkeep/storage-sqlite": minor
"@starkeep/storage-adapter": patch
---

`@starkeep/storage-sqlite/browser` exports `createWasmSqliteDriver`, a `SqliteDriver` over the SQLite WebAssembly build, and `openSahPool`, which keeps databases in the origin-private file system from a dedicated worker. The driver caches compiled statements in a bounded LRU, because the WebAssembly heap never frees a statement on its own. `@sqlite.org/sqlite-wasm` is an optional peer dependency: install it only for the browser entry.

`@starkeep/storage-adapter`'s query conformance cases carry an optional `nodeOnly` flag. The process-zone case sets it, so a suite that runs in a browser can skip that case.
