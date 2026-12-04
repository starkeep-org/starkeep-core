/**
 * A `SqliteDriver` over the SQLite project's WebAssembly build,
 * `@sqlite.org/sqlite-wasm`.
 *
 * `RawDatabase` is synchronous, and the build's oo1 API is synchronous once the
 * module has loaded, so the driver needs no async shim. Loading is async, so the
 * caller loads the module first (see `loadSqliteWasm`) and hands it in.
 *
 * ## Statements
 *
 * The WebAssembly heap never frees a prepared statement on its own, and the
 * callers in this codebase prepare a fresh statement per call. A driver that
 * compiled a statement per `prepare` would leak until the heap ran out. The
 * driver therefore caches compiled statements by SQL text in a bounded LRU, and
 * each `RawStatement` re-acquires its compiled statement on every call. Every
 * call runs to completion before it returns, so an evicted statement is never
 * mid-iteration.
 *
 * ## Types
 *
 * The types below are structural. `@sqlite.org/sqlite-wasm` is an optional peer
 * dependency, so this package's declarations must not name it: a Node or React
 * Native consumer never installs it.
 */

import type { RawDatabase, RawStatement } from "@starkeep/storage-adapter";
import type { SqliteDriver } from "./adapter.js";

/** The part of the build's prepared statement the driver uses. */
interface WasmStatement {
  bind(values: unknown[]): WasmStatement;
  step(): boolean;
  get(target: Record<string, unknown>): Record<string, unknown>;
  reset(clearBinds?: boolean): WasmStatement;
  finalize(): unknown;
}

/** The part of the build's database handle the driver uses. */
export interface WasmDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): WasmStatement;
  changes(): number;
  close(): void;
}

/** The loaded module, as `sqlite3InitModule()` resolves it. */
export interface WasmSqlite {
  oo1: { DB: new (filename: string, flags?: string) => WasmDatabase };
  version: { libVersion: string };
}

/** An installed `opfs-sahpool` VFS: persistent storage for a dedicated worker. */
export interface WasmSahPoolUtil {
  OpfsSAHPoolDb: new (filename: string) => WasmDatabase;
  getFileNames(): string[];
  removeVfs(): Promise<boolean>;
}

/** Counters for the statement cache, for tests and measurements. */
export interface WasmDriverStats {
  prepares: number;
  cacheHits: number;
  evictions: number;
}

/** Compiled statements kept per connection. */
export const STATEMENT_CACHE_SIZE = 256;

function bindable(params: unknown[]): unknown[] {
  // node:sqlite refuses undefined, and the WebAssembly build would bind it as
  // NULL. Refusing keeps the two drivers' behavior the same.
  for (const p of params) {
    if (p === undefined) throw new TypeError("Provided value cannot be bound to SQLite parameter");
  }
  return params;
}

function wrap(
  db: WasmDatabase,
  stats: WasmDriverStats,
  cacheSize: number,
): RawDatabase & { finalizeAll(): void } {
  const cache = new Map<string, WasmStatement>();

  function acquire(sql: string): WasmStatement {
    const hit = cache.get(sql);
    if (hit) {
      stats.cacheHits += 1;
      // Re-inserting moves the entry to the newest end of the Map's order.
      cache.delete(sql);
      cache.set(sql, hit);
      return hit;
    }
    stats.prepares += 1;
    const statement = db.prepare(sql);
    cache.set(sql, statement);
    if (cache.size > cacheSize) {
      const [oldestSql, oldest] = cache.entries().next().value as [string, WasmStatement];
      cache.delete(oldestSql);
      oldest.finalize();
      stats.evictions += 1;
    }
    return statement;
  }

  function withStatement<T>(sql: string, params: unknown[], body: (s: WasmStatement) => T): T {
    const statement = acquire(sql);
    try {
      if (params.length > 0) statement.bind(bindable(params));
      return body(statement);
    } finally {
      statement.reset(true);
    }
  }

  return {
    exec(sql: string): void {
      db.exec(sql);
    },
    prepare(sql: string): RawStatement {
      // Compile now, so a syntax error surfaces at prepare time as it does with
      // node:sqlite.
      acquire(sql);
      return {
        run(...params: unknown[]) {
          return withStatement(sql, params, (statement) => {
            while (statement.step()) {
              // Drain any RETURNING rows, so the statement runs to completion.
            }
            // `changes` is the one field of node:sqlite's result that a caller
            // reads.
            return { changes: db.changes() };
          });
        },
        get(...params: unknown[]) {
          return withStatement(sql, params, (statement) =>
            statement.step() ? { ...statement.get({}) } : undefined,
          );
        },
        all(...params: unknown[]) {
          return withStatement(sql, params, (statement) => {
            const rows: unknown[] = [];
            while (statement.step()) rows.push({ ...statement.get({}) });
            return rows;
          });
        },
      };
    },
    finalizeAll() {
      for (const statement of cache.values()) statement.finalize();
      cache.clear();
    },
  };
}

export interface WasmSqliteDriverOptions {
  /**
   * Where a path other than `:memory:` opens. Without a pool, only `:memory:`
   * opens: a page's main thread has no synchronous persistent storage.
   */
  readonly pool?: WasmSahPoolUtil;
  /**
   * Compiled statements kept per connection, at least 1. Defaults to
   * {@link STATEMENT_CACHE_SIZE}.
   */
  readonly statementCacheSize?: number;
}

/**
 * A driver over a loaded WebAssembly module. `:memory:` opens an in-memory
 * database. Any other path opens a file in the SAH pool.
 */
export function createWasmSqliteDriver(
  sqlite3: WasmSqlite,
  options: WasmSqliteDriverOptions = {},
): SqliteDriver & { readonly stats: WasmDriverStats } {
  const stats: WasmDriverStats = { prepares: 0, cacheHits: 0, evictions: 0 };
  const cacheSize = options.statementCacheSize ?? STATEMENT_CACHE_SIZE;
  // A cache of no statements would finalize each statement as it compiles it.
  if (!(cacheSize >= 1)) {
    throw new RangeError(`statementCacheSize must be at least 1, got ${cacheSize}`);
  }
  const open = new WeakMap<RawDatabase, { db: WasmDatabase; finalizeAll(): void }>();
  return {
    stats,
    open(path: string): RawDatabase {
      let db: WasmDatabase;
      if (path === ":memory:") db = new sqlite3.oo1.DB(":memory:", "c");
      else if (options.pool)
        db = new options.pool.OpfsSAHPoolDb(path.startsWith("/") ? path : `/${path}`);
      else throw new Error(`no persistent storage on this thread for ${path}; pass a SAH pool`);
      const raw = wrap(db, stats, cacheSize);
      open.set(raw, { db, finalizeAll: raw.finalizeAll });
      return raw;
    },
    close(raw: RawDatabase): void {
      const entry = open.get(raw);
      if (!entry) return;
      open.delete(raw);
      // A statement left unfinalized keeps the database from closing.
      entry.finalizeAll();
      entry.db.close();
    },
  };
}
