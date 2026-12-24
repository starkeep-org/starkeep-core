/**
 * Migration `0001_baseline` of a SQLite store, and the adoption of a store
 * from before the ledger (STA-295, plan D4, further tests F3 and F4).
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { kindOf, MigrationError } from "@starkeep/storage-adapter";
import { BASELINE_SHAPE } from "../src/migrations/baseline-shape.js";
import { LOCAL_MIGRATIONS } from "../src/migrations/local.js";
import { LEDGER_TABLE, migrateLocalStore, readLocalLedger } from "../src/migrations/runner.js";
import { applyBaselineDdl, applyLocalPragmas } from "../src/schema/bootstrap.js";
import { PRE_LEDGER_SCHEMA, preLedgerStore } from "./helpers/pre-ledger.js";
import { RELEASE_1 } from "./helpers/test-migrations.js";

/** Every table, index and trigger with its DDL, apart from the ledger. */
function schemaOf(db: DatabaseSync): unknown[] {
  return db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '${LEDGER_TABLE}%' ORDER BY type, name`,
    )
    .all();
}

/** Every row of every table: the whole content of a store. */
function contentOf(db: DatabaseSync): Record<string, unknown[]> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  return Object.fromEntries(
    tables.map((t) => [t.name, db.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]),
  );
}

function lines(run: (onEvent: (e: { type: string; message?: string }) => void) => void): string[] {
  const out: string[] = [];
  run((e) => {
    if (e.type === "line" && e.message) out.push(e.message);
  });
  return out;
}

describe("the baseline of a new store", () => {
  it("creates exactly the tables and columns of the checked-in shape (F3)", () => {
    const db = new DatabaseSync(":memory:");
    applyBaselineDdl(db as never);
    const tables = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((t) => t.name);
    const shape = Object.fromEntries(
      tables.map((t) => [
        t,
        (db.prepare("SELECT name FROM pragma_table_info(?)").all(t) as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      ]),
    );
    expect(shape).toEqual(BASELINE_SHAPE);
  });

  it("matches the schema of the build before the ledger, index for index (F3)", () => {
    const fresh = new DatabaseSync(":memory:");
    migrateLocalStore(fresh as never, { migrations: RELEASE_1 });
    const old = new DatabaseSync(":memory:");
    old.exec(PRE_LEDGER_SCHEMA);
    expect(schemaOf(fresh)).toEqual(schemaOf(old));
  });

  it("starts a new computer at the newest upgrade and says so (MIGRATE-002)", () => {
    const db = new DatabaseSync(":memory:");
    const said = lines((onEvent) => migrateLocalStore(db as never, { onEvent, build: "abc" }));
    expect(said).toEqual([`data.db: created at ${LOCAL_MIGRATIONS.at(-1)!.id}.`]);
    expect(readLocalLedger(db as never)).toEqual(
      LOCAL_MIGRATIONS.map((m) =>
        expect.objectContaining({ id: m.id, kind: kindOf(m), build: "abc" }),
      ),
    );
  });
});

describe("a store from before the ledger", () => {
  it("is stamped at the baseline with every row intact (MIGRATE-001)", () => {
    const db = preLedgerStore();
    const before = contentOf(db);
    const said = lines((onEvent) =>
      migrateLocalStore(db as never, { migrations: RELEASE_1, onEvent }),
    );
    expect(said).toEqual(["data.db: recorded at 0001_baseline."]);
    const after = contentOf(db);
    delete after[LEDGER_TABLE];
    expect(after).toEqual(before);
    expect(readLocalLedger(db as never)?.map((r) => r.id)).toEqual(["0001_baseline"]);
  });

  it("gains each column an earlier build added with a temporary guard (F4)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      PRE_LEDGER_SCHEMA.replace(/,\s*"?original_created_at"? text/, "")
        .replace(/,\s*"?original_updated_at"? text/, "")
        .replace(/,\s*"?source_dir"? text/, ""),
    );
    const cols = (t: string) =>
      (db.prepare("SELECT name FROM pragma_table_info(?)").all(t) as Array<{ name: string }>).map(
        (c) => c.name,
      );
    expect(cols("shared_records")).not.toContain("original_created_at");
    expect(cols("shared_app_registry")).not.toContain("source_dir");
    db.exec(`INSERT INTO shared_app_registry (app_id, name, version, manifest, status, hmac_secret)
             VALUES ('photos', 'Photos', '1.0.0', '{}', 'active', 'secret')`);
    migrateLocalStore(db as never, { migrations: RELEASE_1 });
    expect(cols("shared_records")).toEqual(
      expect.arrayContaining(["original_created_at", "original_updated_at"]),
    );
    expect(cols("shared_app_registry")).toContain("source_dir");
    expect(db.prepare("SELECT app_id, source_dir FROM shared_app_registry").all()).toEqual([
      { app_id: "photos", source_dir: null },
    ]);
  });

  it("is adopted at the next open after a stamp that stopped partway (R5)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(PRE_LEDGER_SCHEMA.replace(/,\s*"?original_created_at"? text/, ""));
    const stopping = {
      id: "0001_baseline",
      steps: [
        { kind: "baseline" as const },
        { kind: "createTable" as const, table: "stop", sql: "CREATE TABLE stop (" },
      ],
    };
    expect(() => migrateLocalStore(db as never, { migrations: [stopping] })).toThrow(
      MigrationError,
    );
    const said = lines((onEvent) =>
      migrateLocalStore(db as never, { migrations: RELEASE_1, onEvent }),
    );
    expect(said).toEqual(["data.db: recorded at 0001_baseline."]);
    expect(
      (
        db.prepare("SELECT name FROM pragma_table_info('shared_records')").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    ).toContain("original_created_at");
  });

  it("gains a baseline table it lacks, empty (F4)", () => {
    const db = preLedgerStore();
    db.exec("DROP TABLE retained_app_data");
    migrateLocalStore(db as never, { migrations: RELEASE_1 });
    expect(db.prepare("SELECT count(*) AS n FROM retained_app_data").get()).toEqual({ n: 0 });
  });

  it("is not adopted again once it has a ledger (F4)", () => {
    const db = preLedgerStore();
    migrateLocalStore(db as never, { migrations: RELEASE_1 });
    const said = lines((onEvent) =>
      migrateLocalStore(db as never, { migrations: RELEASE_1, onEvent }),
    );
    expect(said).toEqual(["data.db: current, 0001_baseline."]);
  });
});

describe("a store that matches no Starkeep layout", () => {
  function refusedUnchanged(db: DatabaseSync): void {
    const before = { schema: schemaOf(db), content: contentOf(db) };
    let thrown: unknown;
    try {
      migrateLocalStore(db as never);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(MigrationError);
    expect((thrown as MigrationError).code).toBe("UNKNOWN_LAYOUT");
    expect((thrown as MigrationError).message).toBe(
      "data.db matches no known Starkeep layout. Nothing was changed.",
    );
    expect({ schema: schemaOf(db), content: contentOf(db) }).toEqual(before);
    expect(readLocalLedger(db as never)).toBeNull();
  }

  it("is refused unchanged when it holds tables but no records table (MIGRATE-005)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)");
    db.exec("INSERT INTO notes VALUES ('n1', 'hello')");
    refusedUnchanged(db);
  });

  it("is refused unchanged when a table lacks a column that no guard adds (MIGRATE-005)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      PRE_LEDGER_SCHEMA.replace(/,\s*"?stand_in_slot"? text/, "").replace(
        /^CREATE UNIQUE INDEX "uq_shared_records_stand_in_slot".*$/m,
        "",
      ),
    );
    refusedUnchanged(db);
  });
});

describe("pragmas", () => {
  it("leave the baseline DDL free of statements a transaction refuses", () => {
    const db = new DatabaseSync(":memory:");
    applyLocalPragmas(db as never);
    db.exec("BEGIN IMMEDIATE");
    applyBaselineDdl(db as never);
    db.exec("COMMIT");
    expect(schemaOf(db).length).toBeGreaterThan(10);
  });
});
