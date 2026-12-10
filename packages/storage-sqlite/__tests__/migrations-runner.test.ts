/**
 * The SQLite migration runner past the baseline (STA-295, plan D3 and D6,
 * further tests F1 and F17), with test-only migrations that stand for later
 * releases. The tests run on Node's SQLite and, in the browser suite, on the
 * WebAssembly build. The tests that write files sit in
 * `migrations-files.node.test.ts`.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MigrationError, defineMigration } from "@starkeep/storage-adapter";
import { LOCAL_MIGRATIONS } from "../src/migrations/local.js";
import { migrateLocalStore, readLocalLedger } from "../src/migrations/runner.js";
import { preLedgerStore } from "./helpers/pre-ledger.js";
import { ADDITIVE, BREAKING, PLATFORM, keys, said } from "./helpers/test-migrations.js";

describe("a store one upgrade behind", () => {
  it("runs the upgrade, keeps every row and records it (MIGRATE-007)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never);
    expect(said(db, [...LOCAL_MIGRATIONS, ADDITIVE])).toEqual([
      "data.db: upgraded 0001_baseline → 0002_record_note.",
    ]);
    expect(db.prepare("SELECT id, note FROM shared_records").all()).toEqual([
      { id: "r1", note: "none" },
    ]);
    expect(readLocalLedger(db as never)?.map((r) => `${r.id}:${r.kind}`)).toEqual([
      "0001_baseline:additive",
      "0002_record_note:additive",
    ]);
  });
});

describe("a store that skipped the release that first recorded upgrades", () => {
  it("is stamped and then upgraded in one open, with every row intact (MIGRATE-027)", () => {
    const db = preLedgerStore();
    expect(said(db, PLATFORM)).toEqual([
      "data.db: recorded at 0001_baseline.",
      "data.db: upgraded 0001_baseline → 0003_keys.",
    ]);
    expect(keys(db)).toEqual(["r1=moved/u1/h1"]);
    expect(db.prepare("SELECT name FROM shared_app_registry").all()).toEqual([{ name: "Photos" }]);
  });
});

describe("each step kind", () => {
  it("gives one result when a finished migration runs a second time (F1)", () => {
    const db = preLedgerStore();
    const state = () => ({
      keys: keys(db),
      notes: db.prepare("SELECT id, note FROM shared_records").all(),
      schema: db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all(),
    });
    for (const upTo of [2, 3]) {
      const migrations = PLATFORM.slice(0, upTo);
      const last = migrations[migrations.length - 1]!.id;
      migrateLocalStore(db as never, { migrations });
      const once = state();
      db.prepare("DELETE FROM platform_schema_migrations WHERE id = ?").run(last);
      migrateLocalStore(db as never, { migrations });
      expect(state()).toEqual(once);
    }
  });

  it("skips a module table the host never created", () => {
    const db = new DatabaseSync(":memory:");
    const absent = defineMigration({
      id: "0002_absent",
      pendingChanges: "carried",
      steps: [
        { kind: "addColumn", table: "upload_queue", column: "x", type: "TEXT" },
        { kind: "renameColumn", table: "upload_queue", from: "a", to: "b" },
        {
          kind: "rewriteKeyPrefix",
          table: "upload_queue",
          column: "key",
          key: "id",
          from: "a",
          to: "b",
        },
        { kind: "backfill", table: "upload_queue", set: "x = 1", where: "x IS NULL" },
        { kind: "createIndex", name: "i", table: "upload_queue", columns: ["x"] },
      ],
    });
    expect(() =>
      migrateLocalStore(db as never, { migrations: [...LOCAL_MIGRATIONS, absent] }),
    ).not.toThrow();
  });
});

describe("a store that stopped during an upgrade", () => {
  it("finishes the upgrade at the next open with nothing lost or doubled (MIGRATE-010)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never, { migrations: [...LOCAL_MIGRATIONS, ADDITIVE] });
    db.exec(
      "INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash, object_storage_key, size_bytes, origin_app_id) VALUES ('r2', 'image', 'c', 'u', 'n', 'h2', 'shared/u1/h2', 1, 'photos')",
    );
    // The power goes after the key rewrite, before the renames finish.
    const stopped = defineMigration({
      ...BREAKING,
      steps: [
        ...BREAKING.steps.slice(0, 1),
        { kind: "createTable", table: "x", sql: "CREATE TABLE ((" },
      ],
    });
    expect(() =>
      migrateLocalStore(db as never, { migrations: [...LOCAL_MIGRATIONS, ADDITIVE, stopped] }),
    ).toThrow(MigrationError);
    expect(keys(db)).toEqual(["r1=shared/u1/h1", "r2=shared/u1/h2"]);
    expect(readLocalLedger(db as never)?.map((r) => r.id)).toEqual([
      "0001_baseline",
      "0002_record_note",
    ]);

    expect(said(db, PLATFORM)).toEqual(["data.db: upgraded 0002_record_note → 0003_keys."]);
    expect(keys(db)).toEqual(["r1=moved/u1/h1", "r2=moved/u1/h2"]);
  });

  it("reports a failed upgrade by its ID and reason, and retries it at the next open (MIGRATE-014)", () => {
    const db = preLedgerStore();
    // The upgrade reads a table that is missing until the cause is fixed, as a
    // full disk is until the operator frees space.
    const failing = defineMigration({
      id: "0002_fails",
      steps: [
        { kind: "addColumn", table: "shared_records", column: "note", type: "TEXT" },
        {
          kind: "backfill",
          table: "shared_records",
          set: "note = (SELECT value FROM cause_fixed)",
          where: "note IS NULL",
        },
      ],
    });
    let thrown: unknown;
    try {
      migrateLocalStore(db as never, { migrations: [...LOCAL_MIGRATIONS, failing] });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(MigrationError);
    expect((thrown as MigrationError).code).toBe("FAILED");
    // The reason is the driver's own text, which the browser's driver prefixes with its code.
    expect((thrown as MigrationError).message).toMatch(
      /^Upgrade 0002_fails failed: (SQLITE_ERROR: sqlite3 result code 1: )?no such table: cause_fixed\.$/,
    );
    expect(readLocalLedger(db as never)?.map((r) => r.id)).toEqual(["0001_baseline"]);

    db.exec("CREATE TABLE cause_fixed (value TEXT); INSERT INTO cause_fixed VALUES ('kept')");
    expect(said(db, [...LOCAL_MIGRATIONS, failing])).toEqual([
      "data.db: upgraded 0001_baseline → 0002_fails.",
    ]);
    expect(db.prepare("SELECT id, note FROM shared_records").all()).toEqual([
      { id: "r1", note: "kept" },
    ]);
  });
});

describe("a store ahead of the build", () => {
  it("is refused unchanged when it holds an unknown upgrade that changes stored data (MIGRATE-012)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never, { migrations: PLATFORM });
    const before = keys(db);
    expect(() => migrateLocalStore(db as never)).toThrow(
      "data.db holds upgrade 0003_keys, which this build does not know. Run `starkeep update --platform`.",
    );
    expect(keys(db)).toEqual(before);
  });

  it("opens normally when the unknown upgrades only added (MIGRATE-013)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never, { migrations: [...LOCAL_MIGRATIONS, ADDITIVE] });
    expect(said(db, [...LOCAL_MIGRATIONS])).toEqual(["data.db: current, 0001_baseline."]);
    expect(keys(db)).toEqual(["r1=shared/u1/h1"]);
  });
});

describe("a change not yet synced", () => {
  it("survives an upgrade that declares it carries such changes (F17, R58)", () => {
    const db = preLedgerStore();
    // A module's queue of uploads not yet sent, as the sync engine keeps it.
    db.exec("CREATE TABLE upload_queue (key TEXT PRIMARY KEY, record_id TEXT)");
    db.exec("INSERT INTO upload_queue VALUES ('shared/u1/h1', 'r1')");
    migrateLocalStore(db as never, { migrations: PLATFORM });
    expect(BREAKING.pendingChanges).toBe("carried");
    expect(db.prepare("SELECT * FROM upload_queue").all()).toEqual([
      { key: "shared/u1/h1", record_id: "r1" },
    ]);
  });
});

describe("an app's own upgrades", () => {
  const rewriteValues = defineMigration({
    id: "0002_values",
    steps: [
      { kind: "backfill", table: "shared_records", set: "type = 'photo'", where: "type = 'image'" },
    ],
  });

  it("run after the platform's upgrades of the same open, see their values, and run once (MIGRATE-017)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never);
    db.exec("CREATE TABLE example_aliases (record_id TEXT, type TEXT)");
    const app = defineMigration({
      id: "example/0001",
      steps: [
        {
          kind: "backfill",
          table: "example_aliases",
          set: "type = type",
          where: "0",
        },
        {
          kind: "createTable",
          table: "example_seen",
          sql: "CREATE TABLE IF NOT EXISTS example_seen AS SELECT id, type FROM shared_records",
        },
      ],
    });
    const result = migrateLocalStore(db as never, {
      migrations: [...LOCAL_MIGRATIONS, rewriteValues],
      appMigrations: [app],
    });
    expect(result.ran).toEqual(["0002_values", "example/0001"]);
    expect(db.prepare("SELECT id, type FROM example_seen").all()).toEqual([
      { id: "r1", type: "photo" },
    ]);
    const again = migrateLocalStore(db as never, {
      migrations: [...LOCAL_MIGRATIONS, rewriteValues],
      appMigrations: [app],
    });
    expect(again.ran).toEqual([]);
  });

  it("needs a namespace", () => {
    const db = new DatabaseSync(":memory:");
    expect(() =>
      migrateLocalStore(db as never, {
        appMigrations: [defineMigration({ id: "0002_x", steps: [{ kind: "baseline" }] })],
      }),
    ).toThrow(/needs a namespace/);
  });
});
