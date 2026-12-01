/**
 * Stands in for `node:sqlite` in the browser test project, so the package's
 * test files run unchanged on the WebAssembly build. It provides `DatabaseSync`
 * with `exec`, `prepare` and `close`, which is all the test files use.
 */

import type { RawDatabase, RawStatement } from "@starkeep/storage-adapter";
import { createWasmSqliteDriver } from "../../src/wasm-driver.js";
import { sqlite3 } from "./sqlite-module.js";

export class DatabaseSync {
  private readonly driver = createWasmSqliteDriver(sqlite3());
  private readonly raw: RawDatabase;

  constructor(path: string) {
    // A page's main thread has no synchronous persistent storage, so every
    // database is in memory. The OPFS worker tests cover persistence.
    void path;
    this.raw = this.driver.open(":memory:");
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(sql: string): RawStatement {
    return this.raw.prepare(sql);
  }

  close(): void {
    this.driver.close(this.raw);
  }
}

export default { DatabaseSync };
