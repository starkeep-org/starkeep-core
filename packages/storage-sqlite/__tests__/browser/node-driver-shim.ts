/**
 * Stands in for `src/node-driver.ts` in the browser test project. It exports
 * `nodeSqliteDriver` under the Node name, backed by the WebAssembly driver, so
 * the test files that import the Node driver run unchanged.
 */

import type { SqliteDriver } from "../../src/adapter.js";
import { createWasmSqliteDriver } from "../../src/wasm-driver.js";
import { sqlite3 } from "./sqlite-module.js";

let driver: ReturnType<typeof createWasmSqliteDriver> | null = null;
const wasm = () => (driver ??= createWasmSqliteDriver(sqlite3()));

export const nodeSqliteDriver: SqliteDriver = {
  // The test files open temporary-directory paths. A page's main thread has no
  // synchronous persistent storage, so every database is in memory.
  open: () => wasm().open(":memory:"),
  close: (db) => wasm().close(db),
};
