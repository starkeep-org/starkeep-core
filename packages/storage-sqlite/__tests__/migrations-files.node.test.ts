/**
 * The SQLite migration runner on stores in files (STA-295, plan D6, further
 * tests F5 and F6): the copy before a breaking upgrade, a driver shaped like
 * a phone's, and the adapter. Node only, because the browser suite has no
 * file system; `vitest.browser.config.ts` leaves out `*.node.test.ts`.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MigrationError, defineMigration, type RawDatabase } from "@starkeep/storage-adapter";
import { SqliteDatabaseAdapter } from "../src/adapter.js";
import { LOCAL_MIGRATIONS } from "../src/migrations/local.js";
import { migrateLocalStore } from "../src/migrations/runner.js";
import { nodeSqliteDriver } from "../src/node-driver.js";
import { ADDITIVE, BREAKING, PLATFORM, keys } from "./helpers/test-migrations.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sta295-runner-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the copy before an upgrade that changes stored data", () => {
  it("is taken beside the store and opens as the library from before (MIGRATE-008)", () => {
    const dir = tempDir();
    const store = nodeSqliteDriver.open(join(dir, "data.db")) as unknown as DatabaseSync;
    migrateLocalStore(store as never, { migrations: [...LOCAL_MIGRATIONS, ADDITIVE] });
    store.exec(
      "INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash, object_storage_key, size_bytes, origin_app_id) VALUES ('r1', 'image', 'c', 'u', 'n', 'h', 'shared/u1/h', 1, 'photos')",
    );
    const result = migrateLocalStore(store as never, {
      migrations: PLATFORM,
      backupPath: (id) => join(dir, `data.db.before-${id}`),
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
      migrations: [...LOCAL_MIGRATIONS, ADDITIVE],
      backupPath: (id) => join(dir, `data.db.before-${id}`),
    });
    expect(existsSync(join(dir, "data.db.before-0002_record_note"))).toBe(false);
    store.close();
  });

  it("keeps the copy an earlier, stopped run took", () => {
    const dir = tempDir();
    const store = nodeSqliteDriver.open(join(dir, "data.db")) as unknown as DatabaseSync;
    migrateLocalStore(store as never, { migrations: [...LOCAL_MIGRATIONS, ADDITIVE] });
    const backupPath = (id: string) => join(dir, `data.db.before-${id}`);
    const stopped = defineMigration({
      ...BREAKING,
      steps: [BREAKING.steps[0]!, { kind: "createTable", table: "x", sql: "CREATE TABLE ((" }],
    });
    expect(() =>
      migrateLocalStore(store as never, {
        migrations: [...LOCAL_MIGRATIONS, ADDITIVE, stopped],
        backupPath,
      }),
    ).toThrow(MigrationError);
    expect(existsSync(backupPath("0003_keys"))).toBe(true);
    expect(() =>
      migrateLocalStore(store as never, { migrations: PLATFORM, backupPath }),
    ).not.toThrow();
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
    migrateLocalStore(db, { migrations: [...LOCAL_MIGRATIONS, ADDITIVE] });
    inner.exec(
      "INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash, object_storage_key, size_bytes, origin_app_id) VALUES ('r1', 'image', 'c', 'u', 'n', 'h', 'shared/u1/h', 1, 'photos')",
    );
    const result = migrateLocalStore(db, {
      migrations: PLATFORM,
      backupPath: (id) => join(dir, `phone.db.before-${id}`),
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
