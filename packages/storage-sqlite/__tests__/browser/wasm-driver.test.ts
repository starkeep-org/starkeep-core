/**
 * The WebAssembly driver's statement cache.
 *
 * Runs only in the browser test project. The package's own suites never fill
 * the default cache, so these cases shrink it to reach eviction.
 */

import { describe, expect, it } from "vitest";
import { createWasmSqliteDriver } from "../../src/wasm-driver.js";
import { sqlite3 } from "./sqlite-module.js";

describe("the WebAssembly driver's statement cache", () => {
  it("evicts the least recently used statement and recompiles it on its next use", () => {
    const driver = createWasmSqliteDriver(sqlite3(), { statementCacheSize: 2 });
    const db = driver.open(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");

    const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
    const count = db.prepare("SELECT count(*) AS n FROM t");
    const byId = db.prepare("SELECT v FROM t WHERE id = ?");
    expect(driver.stats).toEqual({ prepares: 3, cacheHits: 0, evictions: 1 });

    // Each call reaches the statement evicted longest ago.
    expect(insert.run("a")).toEqual({ changes: 1 });
    expect(count.get()).toEqual({ n: 1 });
    expect(byId.get(1)).toEqual({ v: "a" });
    expect(driver.stats).toEqual({ prepares: 6, cacheHits: 0, evictions: 4 });

    // The newest statement stays compiled.
    expect(byId.all(1)).toEqual([{ v: "a" }]);
    expect(driver.stats).toEqual({ prepares: 6, cacheHits: 1, evictions: 4 });

    driver.close(db);
  });

  it.each([0, -1, Number.NaN])("refuses a cache size of %s", (size) => {
    expect(() => createWasmSqliteDriver(sqlite3(), { statementCacheSize: size })).toThrow(
      RangeError,
    );
  });
});
