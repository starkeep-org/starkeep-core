/**
 * The SQLite migration runner on stores in files (STA-295, plan D6, further
 * tests F5 and F6): the copy before a breaking upgrade, a driver shaped like
 * a phone's, and the adapter. Node only, because the browser suite has no
 * file system; `vitest.browser.config.ts` leaves out `*.node.test.ts`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MigrationError, defineMigration, type RawDatabase } from "@starkeep/storage-adapter";
import { SqliteDatabaseAdapter } from "../src/adapter.js";
import { migrateLocalStore } from "../src/migrations/runner.js";
import { nodeSqliteDriver } from "../src/node-driver.js";
import { nodeStoreCopies } from "../src/node-copies.js";
import { ADDITIVE, BREAKING, PLATFORM, RELEASE_1, keys } from "./helpers/test-migrations.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sta295-runner-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The copies beside a computer's `data.db`. */
const copiesIn = (dir: string) => nodeStoreCopies((id) => join(dir, `data.db.before-${id}`));

describe("the copy before an upgrade that changes stored data", () => {
  it("is taken beside the store and opens as the library from before (MIGRATE-008)", () => {
    const dir = tempDir();
    const store = nodeSqliteDriver.open(join(dir, "data.db")) as unknown as DatabaseSync;
    migrateLocalStore(store as never, { migrations: [...RELEASE_1, ADDITIVE] });
    store.exec(
      "INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash, object_storage_key, size_bytes, origin_app_id) VALUES ('r1', 'image', 'c', 'u', 'n', 'h', 'shared/u1/h', 1, 'photos')",
    );
    const result = migrateLocalStore(store as never, {
      migrations: PLATFORM,
      copies: copiesIn(dir),
    });
    expect(result.backups).toEqual([join(dir, "data.db.before-0003_keys")]);
    const copy = new DatabaseSync(join(dir, "data.db.before-0003_keys"));
    expect(keys(copy)).toEqual(["r1=shared/u1/h"]);
    expect(keys(store)).toEqual(["r1=moved/u1/h"]);
    copy.close();
    store.close();
  });

  it("is not taken for an upgrade that only adds", () => {
    const dir = tempDir();
    const store = nodeSqliteDriver.open(join(dir, "data.db")) as unknown as DatabaseSync;
    migrateLocalStore(store as never, {
      migrations: [...RELEASE_1, ADDITIVE],
      copies: copiesIn(dir),
    });
    expect(existsSync(join(dir, "data.db.before-0002_record_note"))).toBe(false);
    store.close();
  });

  /** A store at the upgrade before the breaking one, with one record. */
  function storeBefore(dir: string): DatabaseSync {
    const store = nodeSqliteDriver.open(join(dir, "data.db")) as unknown as DatabaseSync;
    migrateLocalStore(store as never, { migrations: [...RELEASE_1, ADDITIVE] });
    store.exec(
      "INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash, object_storage_key, size_bytes, origin_app_id) VALUES ('r1', 'image', 'c', 'u', 'n', 'h', 'shared/u1/h', 1, 'photos')",
    );
    return store;
  }

  function keysInCopy(path: string): string[] {
    const copy = new DatabaseSync(path);
    try {
      expect(copy.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      return keys(copy);
    } finally {
      copy.close();
    }
  }

  it("is taken again when a stopped run left a damaged one", () => {
    const dir = tempDir();
    const store = storeBefore(dir);
    const path = join(dir, "data.db.before-0003_keys");
    // A kill during the copy leaves part of a file.
    writeFileSync(path, "SQLite format 3\0 and then nothing");
    writeFileSync(`${path}.${process.pid}.partial`, "SQLite format 3\0 and then nothing");
    const result = migrateLocalStore(store as never, {
      migrations: PLATFORM,
      copies: copiesIn(dir),
    });
    expect(result.backups).toEqual([path]);
    expect(keysInCopy(path)).toEqual(["r1=shared/u1/h"]);
    expect(readdirSync(dir).filter((n) => n.endsWith(".partial"))).toEqual([]);
    store.close();
  });

  it("first deletes what stopped processes left unfinished, and leaves a running one's alone", () => {
    const dir = tempDir();
    const store = storeBefore(dir);
    const copies = copiesIn(dir);
    const path = copies.path("0003_keys")!;
    const stopped = spawnSync(process.execPath, ["-e", ""]).pid;
    const running = process.ppid;
    for (const pid of [stopped, running]) writeFileSync(`${path}.${pid}.partial`, "half");
    let left: string[] = [];
    const watched: RawDatabase = {
      prepare: (sql) => store.prepare(sql) as never,
      exec: (sql) => {
        // Before the copy needs the space, not after it.
        if (sql.startsWith("VACUUM INTO")) {
          left = readdirSync(dir).filter((n) => n.endsWith(".partial"));
        }
        store.exec(sql);
      },
    };
    migrateLocalStore(watched, { migrations: PLATFORM, copies });
    expect(left).toEqual([`data.db.before-0003_keys.${running}.partial`]);
    expect(keysInCopy(path)).toEqual(["r1=shared/u1/h"]);
    store.close();
  });

  it("is taken again after an upgrade that failed and rolled back", () => {
    const dir = tempDir();
    const store = storeBefore(dir);
    const copies = copiesIn(dir);
    const stopped = defineMigration({
      ...BREAKING,
      steps: [BREAKING.steps[0]!, { kind: "createTable", table: "x", sql: "CREATE TABLE ((" }],
    });
    expect(() =>
      migrateLocalStore(store as never, {
        migrations: [...RELEASE_1, ADDITIVE, stopped],
        copies,
      }),
    ).toThrow(MigrationError);
    // The library goes on changing until the next build's start.
    store.exec("UPDATE shared_records SET object_storage_key = 'shared/u1/h2'");
    migrateLocalStore(store as never, { migrations: PLATFORM, copies });
    expect(keysInCopy(copies.path("0003_keys")!)).toEqual(["r1=shared/u1/h2"]);
    store.close();
  });

  it("stops the upgrade before any change when the disk is full, and keeps an earlier copy", () => {
    const dir = tempDir();
    const store = storeBefore(dir);
    const copies = copiesIn(dir);
    const path = copies.path("0003_keys")!;
    store.exec(`VACUUM INTO '${path}'`);
    let moved = 0;
    const full: RawDatabase = {
      prepare: (sql) => store.prepare(sql) as never,
      exec: (sql) => {
        const into = /^VACUUM INTO '(.*)'$/.exec(sql);
        if (!into) return store.exec(sql);
        writeFileSync(into[1]!, "SQLite format 3\0 and then nothing");
        throw new Error("database or disk is full");
      },
    };
    const run = (db: RawDatabase) =>
      migrateLocalStore(db, {
        migrations: PLATFORM,
        copies,
        objects: { movePrefix: () => void (moved += 1) },
      });
    expect(() => run(full)).toThrow(
      "Upgrade 0003_keys failed: database or disk is full. Free some space, then start Starkeep again.",
    );
    expect(keys(store)).toEqual(["r1=shared/u1/h"]);
    expect(moved).toBe(0);
    expect(keysInCopy(path)).toEqual(["r1=shared/u1/h"]);
    expect(readdirSync(dir).filter((n) => n.includes("before"))).toEqual([
      "data.db.before-0003_keys",
    ]);
    // The next start has room again.
    expect(run(store as never).ran).toEqual(["0003_keys"]);
    store.close();
  });

  it("keeps the copy when another process finished the upgrade meanwhile", () => {
    const dir = tempDir();
    const store = storeBefore(dir);
    const other = nodeSqliteDriver.open(join(dir, "data.db")) as unknown as DatabaseSync;
    const copies = copiesIn(dir);
    const run = migrateLocalStore(store as never, {
      migrations: PLATFORM,
      copies,
      onEvent: (event) => {
        // The other process upgrades after this run read the ledger.
        if (event.type === "upgrading") {
          migrateLocalStore(other as never, { migrations: PLATFORM, copies });
        }
      },
    });
    expect(run.head).toBe("0003_keys");
    expect(keysInCopy(copies.path("0003_keys")!)).toEqual(["r1=shared/u1/h"]);
    other.close();
    store.close();
  });

  it("keeps the other process's copy when that one finishes the upgrade while this one copies", () => {
    const dir = tempDir();
    const store = storeBefore(dir);
    const other = nodeSqliteDriver.open(join(dir, "data.db")) as unknown as DatabaseSync;
    const copies = copiesIn(dir);
    const written: string[] = [];
    const racing: RawDatabase = {
      prepare: (sql) => store.prepare(sql) as never,
      exec: (sql) => {
        const into = /^VACUUM INTO '(.*)'$/.exec(sql);
        if (into) {
          written.push(into[1]!);
          migrateLocalStore(other as never, { migrations: PLATFORM, copies });
        }
        store.exec(sql);
      },
    };
    migrateLocalStore(racing, { migrations: PLATFORM, copies });
    const path = copies.path("0003_keys")!;
    expect(keysInCopy(path)).toEqual(["r1=shared/u1/h"]);
    // Each process writes a file of its own before it takes the copy's name.
    expect(written).toEqual([`${path}.${process.pid}.partial`]);
    expect(existsSync(written[0]!)).toBe(false);
    other.close();
    store.close();
  });

  it("holds every other writer from the file move to the end of the upgrade", () => {
    const dir = tempDir();
    const store = storeBefore(dir);
    const oldServer = new DatabaseSync(join(dir, "data.db"), { timeout: 0 });
    const save = () =>
      oldServer.exec("UPDATE shared_records SET object_storage_key = 'shared/u1/late'");
    let duringMove: unknown;
    const moving = defineMigration({
      ...BREAKING,
      steps: [{ kind: "moveObjects", from: "shared/", to: "moved/" }, ...BREAKING.steps],
    });
    migrateLocalStore(store as never, {
      migrations: [...RELEASE_1, ADDITIVE, moving],
      copies: copiesIn(dir),
      objects: {
        movePrefix: () => {
          try {
            save();
          } catch (err) {
            duringMove = err;
          }
        },
      },
    });
    // The old server's save fails in front of the member, and strands no file.
    expect(String(duringMove)).toContain("database is locked");
    expect(keys(store)).toEqual(["r1=moved/u1/h"]);
    oldServer.close();
    store.close();
  });
});

/**
 * A driver shaped like Photos mobile's op-sqlite driver: `prepare` returns a
 * statement that prepares afresh on every call instead of holding a
 * prepared statement (F5).
 */
function emulatedPrepare(db: DatabaseSync): RawDatabase {
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => ({
      run: (...p: unknown[]) => db.prepare(sql).run(...(p as [])),
      get: (...p: unknown[]) => db.prepare(sql).get(...(p as [])),
      all: (...p: unknown[]) => db.prepare(sql).all(...(p as [])),
    }),
  };
}

describe("an op-sqlite-shaped driver", () => {
  it("runs the baseline, a breaking upgrade and its copy (F5)", () => {
    const dir = tempDir();
    const inner = new DatabaseSync(join(dir, "phone.db"));
    const db = emulatedPrepare(inner);
    migrateLocalStore(db, { migrations: [...RELEASE_1, ADDITIVE] });
    inner.exec(
      "INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash, object_storage_key, size_bytes, origin_app_id) VALUES ('r1', 'image', 'c', 'u', 'n', 'h', 'shared/u1/h', 1, 'photos')",
    );
    const result = migrateLocalStore(db, {
      migrations: PLATFORM,
      copies: nodeStoreCopies((id) => join(dir, `phone.db.before-${id}`)),
    });
    expect(result.ran).toEqual(["0003_keys"]);
    expect(keys(inner)).toEqual(["r1=moved/u1/h"]);
    expect(existsSync(join(dir, "phone.db.before-0003_keys"))).toBe(true);
    inner.close();
  });
});

describe("the adapter", () => {
  it("runs the migrations at init, records the build, and reports the outcome (F6)", async () => {
    const dir = tempDir();
    const path = join(dir, "data.db");
    const first = new SqliteDatabaseAdapter({
      path,
      driver: nodeSqliteDriver,
      migrate: { build: "b1" },
    });
    await first.init();
    expect(first.migrationResult?.outcome).toBe("created");
    await first.close();
    const second = new SqliteDatabaseAdapter({ path, driver: nodeSqliteDriver });
    await second.init();
    expect(second.migrationResult?.outcome).toBe("current");
    expect(await second.healthCheck()).toBe(true);
    await second.close();
  });

  it("closes the store and throws when the store is refused", async () => {
    const dir = tempDir();
    const path = join(dir, "data.db");
    const raw = new DatabaseSync(path);
    raw.exec("CREATE TABLE foreign_table (x)");
    raw.close();
    const adapter = new SqliteDatabaseAdapter({ path, driver: nodeSqliteDriver });
    await expect(adapter.init()).rejects.toMatchObject({ code: "UNKNOWN_LAYOUT" });
    expect(await adapter.healthCheck()).toBe(false);
  });
});
