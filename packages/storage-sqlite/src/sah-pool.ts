/**
 * Loading the WebAssembly build, and opening persistent storage for it.
 *
 * Persistent storage is the `opfs-sahpool` VFS: SQLite files kept in the
 * origin-private file system through synchronous access handles. Only a
 * dedicated worker can hold a synchronous access handle, so `openSahPool` works
 * only in a dedicated worker. A pool holds every file in its directory open, so
 * a second context that opens the same directory is refused until the first
 * one ends.
 */

import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import type { SqliteDriver } from "./adapter.js";
import {
  createWasmSqliteDriver,
  type WasmDriverStats,
  type WasmSahPoolUtil,
  type WasmSqlite,
} from "./wasm-driver.js";

interface InstallableSqlite extends WasmSqlite {
  installOpfsSAHPoolVfs(options: {
    name: string;
    directory: string;
    preserveOnInitFailure?: boolean;
    forceReinitIfPreviouslyFailed?: boolean;
  }): Promise<WasmSahPoolUtil>;
}

let loading: Promise<InstallableSqlite> | null = null;

/**
 * The WebAssembly module, loaded once per JavaScript context. A failed load is
 * forgotten, so the next call tries again.
 */
export function loadSqliteWasm(): Promise<WasmSqlite> {
  loading ??= (sqlite3InitModule as unknown as () => Promise<InstallableSqlite>)().catch(
    (err: unknown) => {
      loading = null;
      throw err;
    },
  );
  return loading;
}

/** An open `opfs-sahpool` VFS and a driver whose databases live in it. */
export interface SahPool {
  /** Opens `:memory:` in memory and every other path as a file in the pool. */
  readonly driver: SqliteDriver & { readonly stats: WasmDriverStats };
  /** The database files the pool holds, as absolute paths inside the pool. */
  fileNames(): string[];
  /**
   * Deletes the pool's directory and every database in it. Close every
   * database first. The pool cannot be used afterwards in this context.
   */
  remove(): Promise<void>;
}

/**
 * Opens the SAH pool in an OPFS directory, in a dedicated worker.
 *
 * Rejects when the browser refuses the pool: on the main thread, in a context
 * without OPFS (some private windows), or while another context holds the same
 * directory. A refusal leaves the directory's files as they were, so the holder's
 * data survives a second opener, and a later call in the same context tries again.
 */
export async function openSahPool(directory: string): Promise<SahPool> {
  const sqlite3 = (await loadSqliteWasm()) as InstallableSqlite;
  const path = directory.startsWith("/") ? directory : `/${directory}`;
  const util = await sqlite3.installOpfsSAHPoolVfs({
    // One VFS name per directory, so one context can hold several pools. The
    // library returns the pool it already installed under a name, so two
    // directories must never share one: every character but a letter or a digit
    // becomes its escaped code, which keeps "/a-b" and "/a_b" apart.
    name: `sahpool-${path.replace(/[^A-Za-z0-9]/g, (c) => `_${c.charCodeAt(0).toString(16)}_`)}`,
    directory: path,
    preserveOnInitFailure: true,
    // The library remembers a refused install per VFS name and would refuse
    // every later call in this context. Retrying is how a worker takes the pool
    // once the previous holder releases it.
    forceReinitIfPreviouslyFailed: true,
  });
  return {
    driver: createWasmSqliteDriver(sqlite3, { pool: util }),
    fileNames: () => util.getFileNames(),
    remove: async () => {
      await util.removeVfs();
    },
  };
}
