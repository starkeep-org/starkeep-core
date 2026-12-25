/**
 * The SQLite migration runner past the baseline (STA-295, plan D3 and D6,
 * further tests F1 and F17), with test-only migrations that stand for later
 * releases. The tests run on Node's SQLite and, in the browser suite, on the
 * WebAssembly build. The tests that write files sit in
 * `migrations-files.node.test.ts`.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { MigrationError, defineMigration, type Migration } from "@starkeep/storage-adapter";
import { SqliteAppSyncableApplier } from "../src/app-syncable/apply.js";
import { SqliteAppSyncableNamespaceStore } from "../src/app-syncable/namespace.js";
import { LOCAL_MIGRATIONS } from "../src/migrations/local.js";
import { migrateLocalStore, readLocalLedger } from "../src/migrations/runner.js";
import { preLedgerStore } from "./helpers/pre-ledger.js";
import { ADDITIVE, BREAKING, PLATFORM, RELEASE_1, keys, said } from "./helpers/test-migrations.js";

describe("a store one upgrade behind", () => {
  it("runs the upgrade, keeps every row and records it (MIGRATE-007)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never, { migrations: RELEASE_1 });
    expect(said(db, [...RELEASE_1, ADDITIVE])).toEqual([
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
      migrateLocalStore(db as never, { migrations: [...RELEASE_1, absent] }),
    ).not.toThrow();
  });
});

describe("renaming an index", () => {
  const indexSql = (db: DatabaseSync, name: string) =>
    (
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) as
        | { sql: string }
        | undefined
    )?.sql;
  const rename = defineMigration({
    id: "0002_indexes",
    pendingChanges: "carried",
    steps: [
      { kind: "renameTable", from: "shared_things", to: "common_things" },
      { kind: "renameIndex", from: "uq_shared_things", to: "uq_common_things" },
      { kind: "renameIndex", from: "idx_never_made", to: "idx_still_absent" },
    ],
  });

  it("keeps the index's columns, its uniqueness and its condition under the new name", () => {
    const db = new DatabaseSync(":memory:");
    migrateLocalStore(db as never, { migrations: RELEASE_1 });
    db.exec("CREATE TABLE shared_things (id TEXT PRIMARY KEY, a TEXT, b TEXT)");
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_shared_things ON shared_things (a, b DESC) WHERE b IS NOT NULL",
    );
    const migrations = [...RELEASE_1, rename];
    migrateLocalStore(db as never, { migrations });
    expect(indexSql(db, "uq_shared_things")).toBeUndefined();
    expect(indexSql(db, "idx_still_absent")).toBeUndefined();
    expect(indexSql(db, "uq_common_things")).toMatch(
      /^CREATE UNIQUE INDEX "?uq_common_things"? ON "common_things" \(a, b DESC\) WHERE b IS NOT NULL$/,
    );
    db.exec("INSERT INTO common_things VALUES ('1', 'x', 'y')");
    expect(() => db.exec("INSERT INTO common_things VALUES ('2', 'x', 'y')")).toThrow(/UNIQUE/);

    const once = indexSql(db, "uq_common_things");
    db.prepare("DELETE FROM platform_schema_migrations WHERE id = '0002_indexes'").run();
    migrateLocalStore(db as never, { migrations });
    expect(indexSql(db, "uq_common_things")).toBe(once);
  });
});

describe("an upgrade that moves stored files", () => {
  const MOVE = defineMigration({
    id: "0002_move",
    pendingChanges: "carried",
    steps: [
      { kind: "moveObjects", from: "shared/", to: "moved/" },
      {
        kind: "rewriteKeyPrefix",
        table: "shared_records",
        column: "object_storage_key",
        key: "id",
        from: "shared/",
        to: "moved/",
      },
    ],
  });
  const migrations = [...RELEASE_1, MOVE];
  const mover = () => {
    const moves: string[] = [];
    return {
      moves,
      objects: { movePrefix: (from: string, to: string) => void moves.push(`${from}→${to}`) },
    };
  };

  it("moves the files and rewrites their keys", () => {
    const db = preLedgerStore();
    const { moves, objects } = mover();
    migrateLocalStore(db as never, { migrations, objects });
    expect(moves).toEqual(["shared/→moved/"]);
    expect(keys(db)).toEqual(["r1=moved/u1/h1"]);
  });

  it("is refused before any change when the program names no file store", () => {
    const db = preLedgerStore();
    let thrown: unknown;
    try {
      migrateLocalStore(db as never, { migrations });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as MigrationError).code).toBe("OBJECTS_NOT_MOVED");
    expect((thrown as MigrationError).message).toBe(
      "Upgrade 0002_move moves stored files, and nothing here can move them.",
    );
    expect(keys(db)).toEqual(["r1=shared/u1/h1"]);
    expect(readLocalLedger(db as never)).toBeNull();
  });

  it("rewrites the keys alone in a store that holds no files", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never, { migrations, objects: "none" });
    expect(keys(db)).toEqual(["r1=moved/u1/h1"]);
  });

  it("needs no file store for a new store, which names no files yet", () => {
    const db = new DatabaseSync(":memory:");
    expect(said(db, migrations)).toEqual(["data.db: created at 0002_move."]);
  });

  it("leaves the keys as they were when the files could not move, and finishes at the next open", () => {
    const db = preLedgerStore();
    const failing = {
      movePrefix: () => {
        throw new Error("disk full");
      },
    };
    expect(() => migrateLocalStore(db as never, { migrations, objects: failing })).toThrow(
      "Upgrade 0002_move failed: disk full.",
    );
    expect(keys(db)).toEqual(["r1=shared/u1/h1"]);
    const { moves, objects } = mover();
    migrateLocalStore(db as never, { migrations, objects });
    expect(moves).toEqual(["shared/→moved/"]);
    expect(keys(db)).toEqual(["r1=moved/u1/h1"]);
  });

  it("finishes at the next open after a stop between the move and the database", () => {
    const db = preLedgerStore();
    const { moves, objects } = mover();
    const stopped = defineMigration({
      ...MOVE,
      steps: [...MOVE.steps, { kind: "createTable", table: "x", sql: "CREATE TABLE ((" }],
    });
    expect(() =>
      migrateLocalStore(db as never, { migrations: [...RELEASE_1, stopped], objects }),
    ).toThrow(MigrationError);
    expect(keys(db)).toEqual(["r1=shared/u1/h1"]);
    migrateLocalStore(db as never, { migrations, objects });
    expect(moves).toEqual(["shared/→moved/", "shared/→moved/"]);
    expect(keys(db)).toEqual(["r1=moved/u1/h1"]);
  });
});

describe("a step only the cloud runs", () => {
  it.each([
    { kind: "renameSchema", from: "shared", to: "common_data" },
    { kind: "gatherAppTables", from: "app_", to: "app_data", via: "platform" },
  ] as const)("is refused before any change: $kind", (step) => {
    const db = preLedgerStore();
    const schema = defineMigration({
      id: "0002_schema",
      pendingChanges: "carried",
      steps: [{ kind: "addColumn", table: "shared_records", column: "note", type: "TEXT" }, step],
    });
    expect(() => migrateLocalStore(db as never, { migrations: [...RELEASE_1, schema] })).toThrow(
      `0002_schema holds a ${step.kind} step, which only the cloud database runs.`,
    );
    expect(readLocalLedger(db as never)).toBeNull();
  });
});

describe("a store that stopped during an upgrade", () => {
  it("finishes the upgrade at the next open with nothing lost or doubled (MIGRATE-010)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never, { migrations: [...RELEASE_1, ADDITIVE] });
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
      migrateLocalStore(db as never, { migrations: [...RELEASE_1, ADDITIVE, stopped] }),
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
      migrateLocalStore(db as never, { migrations: [...RELEASE_1, failing] });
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
    expect(said(db, [...RELEASE_1, failing])).toEqual([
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
    expect(() => migrateLocalStore(db as never, { migrations: RELEASE_1 })).toThrow(
      "data.db holds upgrade 0003_keys, which this build does not know. Run `starkeep update --platform`.",
    );
    expect(keys(db)).toEqual(before);
  });

  it("opens normally when the unknown upgrades only added (MIGRATE-013)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never, { migrations: [...RELEASE_1, ADDITIVE] });
    expect(said(db, [...RELEASE_1])).toEqual(["data.db: current, 0001_baseline."]);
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

describe("the column that holds the HLC of each field", () => {
  const T1 = "000000000001:0000:laptop";
  const T2 = "000000000002:0000:laptop";
  const SYSTEM = ["updated_at", "node_id", "deleted_at"];
  const text = (name: string, primaryKey = false) => ({
    name,
    type: "text",
    notNull: primaryKey,
    primaryKey,
  });

  /** A store of the release before, with an app's tables as that release created them. */
  function storeBefore(
    tables: Record<string, string[]>,
    migrations: readonly Migration[] = LOCAL_MIGRATIONS.slice(0, 2),
  ): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    migrateLocalStore(db as never, { migrations, objects: "none" });
    for (const [table, columns] of Object.entries(tables)) {
      db.exec(
        `CREATE TABLE todo_syncable_${table} (${["id", ...columns, ...SYSTEM]
          .map((c) => `"${c}" TEXT`)
          .join(", ")}, PRIMARY KEY (id))`,
      );
    }
    const infos = Object.entries(tables).map(([name, columns]) => ({
      name,
      pkColumns: ["id"],
      columns: [text("id", true), ...[...columns, ...SYSTEM].map((c) => text(c))],
    }));
    db.prepare(
      "INSERT INTO platform_app_syncable_namespaces (app_id, tables_json) VALUES (?, ?)",
    ).run("todo", JSON.stringify(infos));
    return db;
  }
  const upgrade = (db: DatabaseSync) =>
    migrateLocalStore(db as never, { migrations: LOCAL_MIGRATIONS.slice(0, 3), objects: "none" });
  const columnsOf = (db: DatabaseSync, table: string) =>
    (
      db.prepare("SELECT name FROM pragma_table_info(?)").all(`todo_syncable_${table}`) as {
        name: string;
      }[]
    ).map((c) => c.name);
  const marks = (db: DatabaseSync) =>
    Object.fromEntries(
      new SqliteAppSyncableNamespaceStore(db as never)
        .get("todo")!
        .tables.map((t) => [t.name, t.fieldHlcs]),
    );

  it("comes to every app's table, whose rows and unsynced changes stay (MIGRATE-578)", async () => {
    const db = storeBefore({ todos: ["title"], lists: ["name"] });
    const insert = db.prepare("INSERT INTO todo_syncable_todos VALUES (?, ?, ?, 'laptop', NULL)");
    insert.run("synced", "Old", T1);
    insert.run("offline", "Changed with no network", T2);
    const before = db.prepare("SELECT * FROM todo_syncable_todos ORDER BY id").all();

    expect(upgrade(db).ran).toEqual(["0003_field_hlcs"]);

    expect(db.prepare("SELECT * FROM todo_syncable_todos ORDER BY id").all()).toEqual(
      before.map((row) => ({ ...row, _starkeep_field_hlcs: null })),
    );
    expect(marks(db)).toEqual({ todos: true, lists: true });
    const applier = new SqliteAppSyncableApplier(
      db as never,
      new SqliteAppSyncableNamespaceStore(db as never),
    );
    const peer = { laptop: { wallTime: 1, counter: 0, nodeId: "laptop" } };
    const { rows } = await applier.scanSince("todo", "todos", peer, 10);
    expect(rows).toEqual([
      {
        timestamp: { wallTime: 2, counter: 0, nodeId: "laptop" },
        appId: "todo",
        table: "todos",
        op: "insert",
        row: {
          id: "offline",
          title: "Changed with no network",
          updated_at: T2,
          node_id: "laptop",
          deleted_at: null,
        },
      },
    ]);
  });

  it("comes to a store that already holds a later upgrade, and keeps what that one stored", () => {
    const later = LOCAL_MIGRATIONS.filter((m) => m.id !== "0003_field_hlcs");
    expect(later.at(-1)!.id > "0003_field_hlcs").toBe(true);
    const db = storeBefore({ todos: ["title"] }, later);
    db.prepare("INSERT INTO todo_syncable_todos VALUES ('t1', 'Old', ?, 'laptop', NULL)").run(T1);
    db.exec(`INSERT INTO common_data_records
        (id, type, created_at, updated_at, node_id, content_hash, object_storage_key, size_bytes,
         origin_app_id, live_since, live_since_as_of)
      VALUES ('r1', 'image/jpeg', '${T1}', '${T1}', 'laptop', 'h', 'common-data/h', 1, 'photos',
         '${T1}', '${T1}')`);
    const lines: string[] = [];
    const open = () =>
      migrateLocalStore(db as never, {
        objects: "none",
        onEvent: (e) => void (e.type === "line" && lines.push(e.message)),
      });

    expect(open().ran).toEqual(["0003_field_hlcs"]);
    expect(open().ran).toEqual([]);
    expect(lines).toEqual([
      "data.db: added upgrade 0003_field_hlcs.",
      `data.db: current, ${later.at(-1)!.id}.`,
    ]);
    expect(marks(db)).toEqual({ todos: true });
    expect(
      db.prepare("SELECT id, title, _starkeep_field_hlcs FROM todo_syncable_todos").all(),
    ).toEqual([{ id: "t1", title: "Old", _starkeep_field_hlcs: null }]);
    expect(
      db.prepare("SELECT live_since, live_since_as_of FROM common_data_records").all(),
    ).toEqual([{ live_since: T1, live_since_as_of: T1 }]);
  });

  it("gives one result when the upgrade runs a second time", () => {
    const db = storeBefore({ todos: ["title"] });
    upgrade(db);
    const state = () => [
      db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all(),
      db.prepare("SELECT * FROM platform_app_syncable_namespaces").all(),
    ];
    const once = state();
    db.exec("DELETE FROM platform_schema_migrations WHERE id = '0003_field_hlcs'");
    upgrade(db);
    expect(state()).toEqual(once);
  });

  it("leaves an entry from before typed columns to the app's next install", () => {
    const db = storeBefore({ todos: ["title"] });
    const entry = JSON.stringify([{ name: "todos", pkColumns: ["id"] }]);
    db.prepare("UPDATE platform_app_syncable_namespaces SET tables_json = ?").run(entry);
    upgrade(db);
    expect(columnsOf(db, "todos")).not.toContain("_starkeep_field_hlcs");
    expect(db.prepare("SELECT tables_json FROM platform_app_syncable_namespaces").get()).toEqual({
      tables_json: entry,
    });
  });

  it("stays away from the file index, from a table that declares the name and from a missing table", () => {
    const db = storeBefore({
      _starkeep_sync_records: ["object_storage_key"],
      own: ["_starkeep_field_hlcs"],
      gone: ["title"],
    });
    db.exec("DROP TABLE todo_syncable_gone");
    upgrade(db);
    expect(columnsOf(db, "_starkeep_sync_records")).not.toContain("_starkeep_field_hlcs");
    expect(marks(db)).toEqual({
      _starkeep_sync_records: undefined,
      own: undefined,
      gone: undefined,
    });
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
    migrateLocalStore(db as never, { migrations: RELEASE_1 });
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
      migrations: [...RELEASE_1, rewriteValues],
      appMigrations: [app],
    });
    expect(result.ran).toEqual(["0002_values", "example/0001"]);
    expect(db.prepare("SELECT id, type FROM example_seen").all()).toEqual([
      { id: "r1", type: "photo" },
    ]);
    const again = migrateLocalStore(db as never, {
      migrations: [...RELEASE_1, rewriteValues],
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
