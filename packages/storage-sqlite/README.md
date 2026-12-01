# @starkeep/storage-sqlite

SQLite implementation of `DatabaseAdapter` using the built-in `node:sqlite` module. No native compilation dependencies required.

## Installation

```bash
pnpm add @starkeep/storage-sqlite
```

Requires Node.js 24 or later, the version the rest of Starkeep requires.

## Usage

```typescript
import { SqliteDatabaseAdapter } from "@starkeep/storage-sqlite";

// File-based database
const databaseAdapter = new SqliteDatabaseAdapter({ path: "./data/starkeep.db" });

// Or in-memory for testing
const memoryAdapter = new SqliteDatabaseAdapter({ path: ":memory:" });

await databaseAdapter.init();

// Use the standard DatabaseAdapter interface
await databaseAdapter.put(record);
const retrieved = await databaseAdapter.get(record.id);

const queryResult = await databaseAdapter.query({
  type: "photo",
  filters: [{ field: "owner_id", operator: "eq", value: "user-123" }],
  sort: [{ field: "updated_at", direction: "desc" }],
  limit: 20,
});

// Transactions with automatic rollback on failure
await databaseAdapter.transaction(async (transaction) => {
  await transaction.put(firstRecord);
  await transaction.put(secondRecord);
});

await databaseAdapter.close();
```

## API

| Export                         | Description                                     |
| ------------------------------ | ----------------------------------------------- |
| `SqliteDatabaseAdapter`        | Class implementing `DatabaseAdapter` for SQLite |
| `SqliteDatabaseAdapterOptions` | Options type: `{ path: string \| ":memory:" }`  |

The adapter automatically creates the `records` table, indexes, and a `migrations` table on `init()`. WAL journal mode and foreign keys are enabled by default.

## In a browser

`@starkeep/storage-sqlite/browser` provides a driver over the SQLite WebAssembly build. Install `@sqlite.org/sqlite-wasm` beside this package. It is an optional peer dependency, so Node and React Native consumers never install it.

```typescript
import { SqliteDatabaseAdapter } from "@starkeep/storage-sqlite";
import { openSahPool } from "@starkeep/storage-sqlite/browser";

// In a dedicated worker. The pool keeps its databases in the origin-private
// file system, and only one context can hold a directory at a time.
const pool = await openSahPool("/my-app");
const databaseAdapter = new SqliteDatabaseAdapter({
  path: "/replica.sqlite3",
  driver: pool.driver,
});
await databaseAdapter.init();
```

`openSahPool` rejects on the main thread, in a context without OPFS, and while another context holds the same directory. For an in-memory database on any thread, pass the module from `loadSqliteWasm()` to `createWasmSqliteDriver` and open `:memory:`.

## Testing

```bash
pnpm --filter @starkeep/storage-sqlite test

# The same suites and the OPFS worker tests in Chromium, Firefox and WebKit.
# STARKEEP_BROWSERS=chromium limits the run to one engine.
pnpm --filter @starkeep/storage-sqlite exec playwright install chromium firefox webkit
pnpm --filter @starkeep/storage-sqlite test:browser
```
