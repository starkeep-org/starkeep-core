/**
 * What `installLocal` actually creates, read back out of SQLite.
 *
 * The DSQL side has `dsql-ddl.test.ts`, which pins statement *shapes* against a
 * fake pool. This runs the real installer against a real (in-memory) database
 * and asks the schema what happened, which is the only way to catch the two
 * things that matter here and are invisible in a statement list: that the
 * declared index exists under the name both backends agree on, and that the
 * namespace registry row carries the column types the query parser reads.
 */

import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { initializeLocalSchema } from "@starkeep/storage-sqlite";
import {
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  appSyncableTableName,
  getAppSyncableNamespace,
  getSharedNamespace,
  sharedCopyTableName,
  registerAppSyncableNamespace,
} from "@starkeep/storage-sqlite";
import { TableChangeError, installLocal, uninstallLocal } from "../src/local/installer.js";
import {
  FILE_RECORDS_COLUMNS,
  FILE_RECORDS_TABLE,
  createAppSpecificFactory,
} from "@starkeep/common-data-api";
import { createHLCClock, sqliteColumnType } from "@starkeep/protocol-primitives";

const MANIFEST = {
  id: "notes",
  name: "Notes",
  version: "1.0.0",
  tier: "community",
  infraRequirements: {
    appSpecificSyncable: {
      files: false,
      tables: [
        {
          name: "tasks",
          columns: [
            { name: "id", type: "text", primaryKey: true, notNull: true },
            { name: "project_id", type: "text" },
            { name: "due", type: "timestamp" },
            { name: "minutes", type: "integer" },
          ],
          indexes: [{ columns: ["project_id", "due"] }],
        },
      ],
    },
  },
};

function install(manifest: unknown = MANIFEST) {
  const db = new DatabaseSync(":memory:") as never;
  initializeLocalSchema(db);
  installLocal(db, manifest as never);
  return db;
}

/** The same manifest with files sync on, so the reserved table gets created. */
const MANIFEST_WITH_FILES = {
  ...MANIFEST,
  infraRequirements: {
    appSpecificSyncable: {
      ...MANIFEST.infraRequirements.appSpecificSyncable,
      files: true,
    },
  },
};

describe("installLocal — app-syncable schema", () => {
  it("creates the index a manifest declares, over the columns it names", () => {
    const db = install();
    const table = appSyncableTableName("notes", "tasks");
    const indexes = (db as unknown as DatabaseSync)
      .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`)
      .all(table) as Array<{ name: string; sql: string | null }>;

    const declared = indexes.find((i) => i.name.endsWith("_project_id_due"));
    expect(declared, JSON.stringify(indexes.map((i) => i.name))).toBeDefined();
    expect(declared!.sql).toContain('"project_id"');
    expect(declared!.sql).toContain('"due"');
    // No uniqueness: a unique index over existing duplicates fails or corrupts,
    // and nothing in the query grammar needs one.
    expect(declared!.sql?.toLowerCase()).not.toContain("unique");
    // No partial index either — a predicate over app data would be a second
    // grammar to validate.
    expect(declared!.sql?.toLowerCase()).not.toContain("where");
  });

  it("keeps the sync runtime's own indexes alongside the declared one", () => {
    const db = install();
    const table = appSyncableTableName("notes", "tasks");
    const names = (
      (db as unknown as DatabaseSync)
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`)
        .all(table) as Array<{ name: string }>
    ).map((i) => i.name);
    // The delta scan seeks `updated_at`, and the responder's per-node coverage
    // watermark seeks `(node_id, updated_at)`. An app's index must not displace
    // either of them.
    expect(names).toContain(`idx_${table}_updated_at`);
    expect(names).toContain(`idx_${table}_node_watermark`);
  });

  it("records column types in the namespace registry, protocol columns included", () => {
    const db = install();
    const ns = getAppSyncableNamespace(db, "notes");
    const table = ns?.tables.find((t) => t.name === "tasks");
    expect(table?.pkColumns).toEqual(["id"]);

    const types = Object.fromEntries((table?.columns ?? []).map((c) => [c.name, c.type]));
    // The query parser validates a filter value against its column and runs in
    // the data server, which never sees a manifest. This row is where it reads
    // the types from.
    expect(types).toMatchObject({
      id: "text",
      project_id: "text",
      due: "timestamp",
      minutes: "integer",
    });
    // The protocol's own columns are described too, because `order=updated_at.desc`
    // is a question about a real column.
    expect(types).toMatchObject({ updated_at: "text", node_id: "text", deleted_at: "text" });
  });

  it("types the reserved file-records table from the one mapping", () => {
    const db = install(MANIFEST_WITH_FILES);
    const columns = (db as unknown as DatabaseSync)
      .prepare(`SELECT name, type FROM pragma_table_info(?)`)
      .all(appSyncableTableName("notes", FILE_RECORDS_TABLE)) as Array<{
      name: string;
      type: string;
    }>;
    expect(columns.length).toBeGreaterThan(0);

    // Every column's physical type is whatever `sqliteColumnType` says for its
    // declared type, so this table cannot differ from the DSQL side by a
    // translation of its own.
    const emitted = Object.fromEntries(columns.map((c) => [c.name, c.type.toUpperCase()]));
    for (const column of FILE_RECORDS_COLUMNS) {
      expect(emitted[column.name]).toBe(sqliteColumnType(column.type).toUpperCase());
    }
    // SQLite's INTEGER is 64-bit either way, so `bigint` and `integer` land in
    // the same affinity here. The declaration is what the Postgres side and the
    // read-path conversion both key off, which is why it has to be true rather
    // than merely harmless locally.
    expect(emitted["size_bytes"]).toBe("INTEGER");
  });

  it("stores a `timestamp` column as text, so no conversion layer exists", () => {
    const db = install();
    const table = appSyncableTableName("notes", "tasks");
    const columns = (db as unknown as DatabaseSync)
      .prepare(`SELECT name, type FROM pragma_table_info(?)`)
      .all(table) as Array<{ name: string; type: string }>;
    const due = columns.find((c) => c.name === "due");
    // A logical type over a physical text column. SQLite has no native
    // timestamp, so a physical type would mean two representations; canonical
    // ISO-8601 text makes lexical comparison a time comparison on both engines.
    expect(due?.type.toUpperCase()).toBe("TEXT");
  });
});

/**
 * Installing over an installed app, which is the only route a manifest change
 * has to reach one.
 *
 * `installLocal` runs its schema steps again for an app that is already active,
 * so a new index, a new table or a new label key reaches the app, and the
 * registry row holds the manifest of the last install. The app's existing rows
 * stay.
 */
describe("reapplying an install upgrades it", () => {
  /** `MANIFEST` a version later: a new index and a new table. */
  const UPGRADED = {
    ...MANIFEST,
    version: "1.1.0",
    name: "Notes Renamed",
    infraRequirements: {
      appSpecificSyncable: {
        files: false,
        tables: [
          {
            name: "tasks",
            columns: [
              { name: "id", type: "text", primaryKey: true, notNull: true },
              { name: "project_id", type: "text" },
              { name: "due", type: "timestamp" },
              { name: "minutes", type: "integer" },
            ],
            indexes: [{ columns: ["project_id", "due"] }, { columns: ["project_id", "minutes"] }],
          },
          {
            name: "task_log",
            columns: [{ name: "id", type: "text", primaryKey: true, notNull: true }],
          },
        ],
      },
    },
  };

  function reapply(db: unknown, manifest: unknown = UPGRADED) {
    installLocal(db as never, manifest as never);
    return db as DatabaseSync;
  }

  function rowOf(db: DatabaseSync, appId = "notes") {
    return db.prepare(`SELECT * FROM platform_app_registry WHERE app_id = ?`).get(appId) as Record<
      string,
      string
    >;
  }

  it("refreshes the stored manifest, which nothing else can do", () => {
    const db = install() as unknown as DatabaseSync;
    expect(JSON.parse(rowOf(db).manifest!).version).toBe("1.0.0");

    reapply(db);

    const row = rowOf(db);
    expect(row.version).toBe("1.1.0");
    expect(row.name).toBe("Notes Renamed");
    expect(JSON.parse(row.manifest!).version).toBe("1.1.0");
  });

  it("keeps the HMAC secret, so every signer holding it stays valid", () => {
    const db = install() as unknown as DatabaseSync;
    const before = rowOf(db).hmac_secret;

    const result = installLocal(db as never, UPGRADED as never);

    expect(rowOf(db).hmac_secret).toBe(before);
    // And hands it back, so a caller rewiring the app's identity gets the
    // secret the data server will actually verify against.
    expect(result.hmacSecret).toBe(before);
  });

  it("records when the app arrived, not when it was last reconciled", () => {
    const db = install() as unknown as DatabaseSync;
    const before = rowOf(db).installed_at;
    reapply(db);
    expect(rowOf(db).installed_at).toBe(before);
  });

  it("adds a newly declared index and a newly declared table", () => {
    const db = install() as unknown as DatabaseSync;
    const tasksTable = appSyncableTableName("notes", "tasks");

    const indexesBefore = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`)
      .all(tasksTable) as Array<{ name: string }>;
    expect(indexesBefore.map((i) => i.name)).not.toContain(`idx_${tasksTable}_project_id_minutes`);

    reapply(db);

    const indexesAfter = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`)
      .all(tasksTable) as Array<{ name: string }>;
    expect(indexesAfter.map((i) => i.name)).toContain(`idx_${tasksTable}_project_id_minutes`);

    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .all(appSyncableTableName("notes", "task_log")) as Array<{ name: string }>;
    expect(tables).toHaveLength(1);
  });

  it("rewrites the namespace row the query parser validates against", () => {
    const db = install() as unknown as DatabaseSync;
    reapply(db);

    const ns = getAppSyncableNamespace(db as never, "notes");
    expect(ns?.tableNames).toContain("task_log");
    const tasksTable = ns?.tables.find((t) => t.name === "tasks");
    expect(tasksTable?.columns?.find((c) => c.name === "due")?.type).toBe("timestamp");
  });

  it("leaves every existing row alone", () => {
    const db = install() as unknown as DatabaseSync;
    const table = appSyncableTableName("notes", "tasks");
    db.prepare(
      `INSERT INTO ${table} (id, project_id, due, minutes, updated_at, node_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("task-1", "project-1", "2026-09-13T00:00:00Z", 3, "2026-09-13T00:00:00Z", "node-1");

    reapply(db);

    const rows = db.prepare(`SELECT id, project_id, minutes FROM ${table}`).all() as Array<{
      id: string;
      project_id: string;
      minutes: number;
    }>;
    expect(rows).toEqual([{ id: "task-1", project_id: "project-1", minutes: 3 }]);
  });

  it("[APP-LIFE-750] adds a new optional field and an index over it, and keeps every row", async () => {
    const db = install() as unknown as DatabaseSync;
    const table = appSyncableTableName("notes", "tasks");
    db.prepare(`INSERT INTO ${table} (id, minutes, updated_at, node_id) VALUES (?, ?, ?, ?)`).run(
      "task-1",
      3,
      "000000000001:0000:node-1",
      "node-1",
    );
    const [tasks] = MANIFEST.infraRequirements.appSpecificSyncable.tables;

    reapply(db, {
      ...MANIFEST,
      infraRequirements: {
        appSpecificSyncable: {
          files: false,
          tables: [
            {
              ...tasks,
              columns: [...tasks!.columns, { name: "priority", type: "text" }],
              indexes: [...tasks!.indexes, { columns: ["minutes", "priority"] }],
            },
          ],
        },
      },
    });

    const namespace = new SqliteAppSyncableNamespaceStore(db);
    const app = createAppSpecificFactory({
      namespace,
      applier: new SqliteAppSyncableApplier(db, namespace),
      clock: createHLCClock({ nodeId: "node-1" }),
      fileStorage: {} as never,
      userId: () => "local",
    })({ subjectType: "app", subjectId: "notes" } as never)!;
    await app.insertRow("tasks", { id: "task-2", minutes: 3, priority: "high" });
    const { rows } = (await app.query("tasks", {
      order: "priority.desc,id.asc",
    } as never)) as unknown as { rows: Record<string, unknown>[] };
    expect(rows.map(({ id, priority }) => ({ id, priority }))).toEqual([
      { id: "task-2", priority: "high" },
      { id: "task-1", priority: null },
    ]);
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE minutes = 3 ORDER BY priority`)
      .all();
    expect(JSON.stringify(plan)).toContain("_minutes_priority");
  });

  describe("an update that a table cannot follow", () => {
    const withColumns = (...columns: object[]) => ({
      ...MANIFEST,
      infraRequirements: {
        appSpecificSyncable: { files: false, tables: [{ name: "tasks", columns }] },
      },
    });
    const ID = { name: "id", type: "text", primaryKey: true, notNull: true };
    const TITLE = { name: "project_id", type: "text" };
    /** Everything that the database holds, so that a refusal shows any trace that it left. */
    const contentOf = (db: DatabaseSync) =>
      db
        .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name`)
        .all()
        .map((t) => [t["sql"], db.prepare(`SELECT * FROM "${String(t["name"])}"`).all()]);

    it.each([
      [
        "[APP-LIFE-751] with another type",
        withColumns(ID, TITLE, { name: "minutes", type: "text" }),
        'cannot change the type of "minutes" in "tasks" from integer to text',
      ],
      [
        "[APP-LIFE-751] with another key",
        withColumns(ID, { ...TITLE, primaryKey: true, notNull: true }),
        'cannot change the key of "tasks"',
      ],
      [
        "[APP-LIFE-753] with a new required field",
        withColumns(ID, TITLE, { name: "priority", type: "integer", notNull: true }),
        'cannot add the required field "priority" to "tasks", because the entries that exist have no value. Make the field optional.',
      ],
      [
        "with a new field that has a name of the platform",
        withColumns(ID, TITLE, { name: "node_id", type: "text" }),
        'cannot add the field "node_id" to "tasks", because Starkeep keeps a value of its own under this name. Choose another name.',
      ],
    ])("stops before it changes anything: %s", (_, manifest, message) => {
      for (const kept of [false, true]) {
        const db = install() as unknown as DatabaseSync;
        db.exec(
          `INSERT INTO "${appSyncableTableName("notes", "tasks")}" (id, updated_at, node_id) VALUES ('1', 't', 'n')`,
        );
        if (kept) uninstallLocal(db as never, "notes");
        const before = contentOf(db);
        expect(() => reapply(db, manifest)).toThrow(message);
        expect(contentOf(db)).toEqual(before);
      }
    });

    it("[APP-LIFE-755] stops before a later version without a field, and changes nothing", () => {
      const db = install() as unknown as DatabaseSync;
      const before = contentOf(db);
      const later = { ...withColumns(ID, TITLE), version: "1.0.1" };
      expect(() => reapply(db, later)).toThrow(
        'cannot leave out the field "minutes" of "tasks", because a new device could not store the entries that have a value in it. Keep the field in the manifest.',
      );
      expect(contentOf(db)).toEqual(before);
    });

    it("takes an app again whose installed version already has a field with a name of the platform", () => {
      const db = install() as unknown as DatabaseSync;
      const manifest = withColumns(ID, TITLE, { name: "user_id", type: "text" });
      const { tables } = manifest.infraRequirements.appSpecificSyncable;
      // The part of an install behind the check, as an older platform ran it.
      registerAppSyncableNamespace(db as never, "notes", { tables, files: false } as never);
      const more = { name: "color", type: "text" };
      reapply(db, withColumns(ID, TITLE, { name: "user_id", type: "text" }, more));
    });

    it("[APP-LIFE-752] keeps a field that a step back leaves out, and its values", () => {
      const db = install() as unknown as DatabaseSync;
      const table = appSyncableTableName("notes", "tasks");
      db.exec(
        `INSERT INTO "${table}" (id, minutes, updated_at, node_id) VALUES ('1', 5, 't', 'n')`,
      );
      reapply(db, withColumns(ID, TITLE));
      const entry = getAppSyncableNamespace(db as never, "notes")!.tables[0]!;
      expect(entry.columns.map((c) => c.name)).not.toContain("minutes");
      reapply(db, withColumns(ID, TITLE, { name: "minutes", type: "integer" }));
      expect(db.prepare(`SELECT id, minutes FROM "${table}"`).all()).toEqual([
        { id: "1", minutes: 5 },
      ]);
    });

    it("stores a wrong value in a left-out field that comes back with another type, without the check", async () => {
      const db = reapply(install(), withColumns(ID));
      const { tables } = withColumns(ID, { name: "minutes", type: "text" }).infraRequirements
        .appSpecificSyncable;
      // The part of an install behind the check. It goes through.
      registerAppSyncableNamespace(db as never, "notes", { tables, files: false } as never);
      const namespace = new SqliteAppSyncableNamespaceStore(db as never);
      const app = createAppSpecificFactory({
        namespace,
        applier: new SqliteAppSyncableApplier(db as never, namespace),
        clock: createHLCClock({ nodeId: "node-1" }),
        fileStorage: {} as never,
        userId: () => "local",
      })({ subjectType: "app", subjectId: "notes" } as never)!;
      await app.insertRow("tasks", { id: "1", minutes: "007" });
      const { rows } = (await app.query("tasks", {} as never)) as unknown as { rows: object[] };
      expect(rows).toMatchObject([{ id: "1", minutes: 7 }]);
    });

    it("takes an unchanged manifest over a table whose stored types have other names", () => {
      const db = install() as unknown as DatabaseSync;
      const table = appSyncableTableName("notes", "tasks");
      db.exec(`ALTER TABLE "${table}" RENAME COLUMN minutes TO old_minutes`);
      db.exec(`ALTER TABLE "${table}" ADD COLUMN minutes NUMERIC(10)`);
      reapply(db, MANIFEST);
      // Also when a version in between left the field out.
      reapply(db, withColumns(ID, TITLE));
      reapply(db, withColumns(ID, TITLE, { name: "minutes", type: "integer" }));
    });

    it("takes a reinstall over a registry entry from before column types, which needs one", () => {
      for (const kept of [false, true]) {
        const db = install() as unknown as DatabaseSync;
        if (kept) uninstallLocal(db as never, "notes");
        const from = kept ? "platform_retained_app_data" : "platform_app_syncable_namespaces";
        db.prepare(`UPDATE ${from} SET tables_json = ?`).run(
          JSON.stringify([{ name: "tasks", pkColumns: ["id"] }]),
        );
        reapply(db, MANIFEST);
        expect(getAppSyncableNamespace(db as never, "notes")!.tables[0]!.columns).not.toEqual([]);
      }
    });

    it("holds a field that an earlier version left out to its stored type", () => {
      const db = reapply(install(), withColumns(ID));
      const back = (type: string) => withColumns(ID, { name: "minutes", type });
      expect(() => reapply(db, back("text"))).toThrow('"minutes" in "tasks" from integer to text');
      reapply(db, back("integer"));
    });
  });
});

describe("the copy of a shared table that an app marks for computers", () => {
  const withShared = (offline: boolean | undefined, size = "integer") => ({
    ...MANIFEST,
    protocolMinVersion: "1.7.0",
    targets: ["local", "cloud"],
    infraRequirements: {
      ...MANIFEST.infraRequirements,
      appSharedData: {
        tables: [
          {
            name: "todos",
            changeBy: "everyone",
            ...(offline === undefined ? {} : { offline }),
            columns: [
              { name: "id", type: "text", primaryKey: true, notNull: true },
              { name: "size", type: size },
            ],
          },
        ],
      },
    },
  });
  const columns = (db: never) =>
    (db as DatabaseSync)
      .prepare("SELECT name FROM pragma_table_info(?)")
      .all(sharedCopyTableName("notes", "todos"))
      .map((row) => row["name"]);

  it("comes with an update that adds the mark, and stays beside the person's own rows (APP-LIFE-1002)", () => {
    const db = install(withShared(undefined));
    expect(columns(db)).toEqual([]);
    expect(getSharedNamespace(db, "notes")!.tables[0]!.offline).toBeUndefined();
    installLocal(db, withShared(true) as never);
    expect(columns(db)).toEqual(expect.arrayContaining(["id", "size", "created_by", "deleted_at"]));
    expect(getSharedNamespace(db, "notes")!.tables[0]!.offline).toBe(true);
    // The list of the person's own tables, which sync reads, never names it.
    expect(getAppSyncableNamespace(db, "notes")!.tableNames).toEqual(["tasks"]);
    // A second reconcile finds nothing to change.
    const before = columns(db);
    installLocal(db, withShared(true) as never);
    expect(columns(db)).toEqual(before);
  });

  it("follows an update as a personal table does, and refuses another type", () => {
    const db = install(withShared(true));
    expect(() => installLocal(db, withShared(true, "text") as never)).toThrow(TableChangeError);
    expect(getSharedNamespace(db, "notes")!.tables[0]!.columns).toContainEqual(
      expect.objectContaining({ name: "size", type: "integer" }),
    );
  });
});

describe("the folder an app was installed from", () => {
  function sourceDirOf(db: DatabaseSync): string | null {
    return (
      db.prepare(`SELECT source_dir FROM platform_app_registry WHERE app_id = 'notes'`).get() as {
        source_dir: string | null;
      }
    ).source_dir;
  }

  it("is stored at install, and null when the caller names none", () => {
    const pinned = new DatabaseSync(":memory:");
    initializeLocalSchema(pinned as never);
    installLocal(pinned as never, MANIFEST as never, { sourceDir: "/apps/notes" });
    expect(sourceDirOf(pinned)).toBe("/apps/notes");

    expect(sourceDirOf(install() as unknown as DatabaseSync)).toBeNull();
  });

  it("moves when a reinstall names a folder, and stays when it names none", () => {
    const db = new DatabaseSync(":memory:");
    initializeLocalSchema(db as never);
    installLocal(db as never, MANIFEST as never, { sourceDir: "/apps/notes" });

    installLocal(db as never, MANIFEST as never);
    expect(sourceDirOf(db)).toBe("/apps/notes");

    installLocal(db as never, MANIFEST as never, { sourceDir: "/apps/notes-2" });
    expect(sourceDirOf(db)).toBe("/apps/notes-2");
  });
});
