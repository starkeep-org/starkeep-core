/**
 * `@starkeep/storage-sqlite/browser`: the SQLite WebAssembly driver.
 *
 * Separate from the main entry because it imports `@sqlite.org/sqlite-wasm`,
 * an optional peer dependency that only a browser consumer installs. Node and
 * React Native consumers never load it.
 */

export {
  createWasmSqliteDriver,
  STATEMENT_CACHE_SIZE,
  type WasmDatabase,
  type WasmDriverStats,
  type WasmSahPoolUtil,
  type WasmSqlite,
  type WasmSqliteDriverOptions,
} from "./wasm-driver.js";
export { loadSqliteWasm, openSahPool, type SahPool } from "./sah-pool.js";
