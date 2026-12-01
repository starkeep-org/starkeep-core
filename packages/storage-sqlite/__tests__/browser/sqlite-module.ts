/**
 * The WebAssembly SQLite module for the browser test project, loaded once per
 * page.
 *
 * The shims below are synchronous, as `node:sqlite` is, so the setup file
 * awaits `ready` before any test file opens a database.
 */

import { loadSqliteWasm } from "../../src/sah-pool.js";
import type { WasmSqlite } from "../../src/wasm-driver.js";

let loaded: WasmSqlite | null = null;

export const ready: Promise<WasmSqlite> = loadSqliteWasm().then((sqlite3) => (loaded = sqlite3));

export function sqlite3(): WasmSqlite {
  if (!loaded) throw new Error("the WebAssembly SQLite module has not loaded yet");
  return loaded;
}
