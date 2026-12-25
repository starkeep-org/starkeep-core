/**
 * The SQLite migration runner (STA-295, plan D4 to D6). Every SQLite store
 * opens through it: a computer's `data.db`, a phone's database and a
 * browser's offline copy.
 *
 * - A new store runs every migration in order, starting with
 *   `0001_baseline`.
 * - A store with tables and no ledger is adopted: the runner checks that its
 *   tables match a Starkeep layout, adds the columns earlier builds added
 *   with temporary guards, creates missing baseline tables, and stamps
 *   `0001_baseline`. The stamp changes no row. A store that matches no layout
 *   is refused before any change.
 * - A store whose ledger holds a breaking migration this build does not know
 *   is refused before any change.
 * - Each pending migration runs in one transaction, with its ledger row, so
 *   a crash rolls the whole migration back and the next open runs it again.
 *   No step deletes rows, so a migration discards none of a device's changes
 *   not yet synced unless it says so (R58).
 * - Before a breaking migration, the runner copies the store with
 *   `VACUUM INTO` when the caller names where copies go. A copy that fails
 *   stops the run before any change.
 * - A migration that moves stored files moves them first in its transaction,
 *   through the caller's mover, while the lock holds every other writer. A stop
 *   after the move leaves the old keys beside moved files until the next open,
 *   which finishes both.
 * - An app's own migrations, namespaced `<app>/NNNN`, run after the
 *   platform's, once each (R9).
 */
import {
  BASELINE_ID,
  LOCAL_STORE,
  MigrationError,
  aheadMessage,
  compareLedger,
  createdLine,
  currentLine,
  failedMessage,
  isBreaking,
  kindOf,
  namespaceOf,
  movesObjects,
  newestKnown,
  objectsNotMovedMessage,
  ranLine,
  recordedLine,
  refuseStepKinds,
  unknownLayoutMessage,
  upgradedLine,
  type LedgerRow,
  type Migration,
  type MigrationStep,
  type MigrationStepKind,
  type ObjectMover,
  type RawDatabase,
  type StoreLabel,
} from "@starkeep/storage-adapter";
import {
  LEGACY_GUARD_COLUMNS,
  applyBaselineDdl,
  applyLegacyGuards,
  applyLocalPragmas,
  tableColumns,
} from "../schema/bootstrap.js";
import type { AppSyncableTableInfo } from "@starkeep/common-data-api";
import { appSyncableTableName } from "../app-syncable/namespace.js";
import { BASELINE_SHAPE } from "./baseline-shape.js";
import { LOCAL_MIGRATIONS } from "./local.js";

/** The ledger table of every SQLite store. */
export const LEDGER_TABLE = "platform_schema_migrations";

export type LocalMigrationEvent =
  /** A migration starts; the store is upgrading until the next event or the end. */
  | { type: "upgrading"; migration: string }
  /** A line for the log, such as "data.db: recorded at 0001_baseline." */
  | { type: "line"; message: string };

/**
 * The copies of a store before its breaking migrations. The runner names no
 * file API, because each platform brings its own.
 */
export interface StoreCopies {
  /** Where the copy before a migration goes, or null for no copy. */
  path(migrationId: string): string | null;
  /**
   * Delete the unfinished copies for `path` that stopped runs left, and answer
   * the file where this run's copy grows until it is whole. No other process
   * that can open the store at the same time may get the same name.
   */
  begin(path: string): string;
  /** Delete a file, or do nothing when it does not exist. */
  remove(path: string): void;
  /** Rename a file in its folder, replacing one that holds the new name. */
  rename(from: string, to: string): void;
}

export interface LocalMigrateOptions {
  /** The build that runs the migrations, recorded in the ledger. */
  build?: string;
  /** The platform's migrations. Defaults to {@link LOCAL_MIGRATIONS}; tests inject others. */
  migrations?: readonly Migration[];
  /** An app's own migrations, namespaced `<app>/NNNN`, run after the platform's. */
  appMigrations?: readonly Migration[];
  /**
   * Where and how to copy the store before a breaking migration. Left out,
   * the runner makes no copy. On Node, `nodeStoreCopies` gives one.
   */
  copies?: StoreCopies;
  /**
   * How to move the store's files for a migration that moves them, or
   * `"none"` for a store that holds no files, such as a browser's offline
   * copy. An existing store whose caller names neither is refused before
   * such a migration, because rewritten keys would name missing files.
   */
  objects?: ObjectMover | "none";
  onEvent?: (event: LocalMigrationEvent) => void;
  /** How messages name the store. Defaults to `data.db`. */
  store?: StoreLabel;
}

export interface LocalMigrateResult {
  outcome: "created" | "recorded" | "upgraded" | "current";
  /** The newest platform migration the store holds afterwards. */
  head: string | null;
  /** Every migration this run applied, the stamp included. */
  ran: string[];
  /** The copies made before breaking migrations. */
  backups: string[];
}

const CLOUD_ONLY: ReadonlySet<MigrationStepKind> = new Set(["renameSchema", "gatherAppTables"]);

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function ident(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`${name} is not a plain SQL identifier.`);
  return `"${name}"`;
}

function userTables(db: RawDatabase): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
  ).map((t) => t.name);
}

function readLedger(db: RawDatabase): LedgerRow[] {
  const rows = db
    .prepare(`SELECT id, kind, started_at, finished_at, build FROM ${LEDGER_TABLE} ORDER BY id`)
    .all() as Array<{
    id: string;
    kind: string;
    started_at: string;
    finished_at: string | null;
    build: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind === "breaking" ? "breaking" : "additive",
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    build: r.build,
  }));
}

/** The store's ledger, or null when it has none. */
export function readLocalLedger(db: RawDatabase): LedgerRow[] | null {
  return tableColumns(db, LEDGER_TABLE).length > 0 ? readLedger(db) : null;
}

function ensureLedger(db: RawDatabase): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('additive', 'breaking')),
      started_at TEXT NOT NULL,
      finished_at TEXT,
      build TEXT NOT NULL
    )`,
  );
}

/**
 * Refuse a store whose tables match no Starkeep layout: one without
 * `shared_records`, or one whose baseline table lacks a column that no
 * legacy guard adds. Extra tables pass, because modules and apps create
 * their own, and a missing baseline table passes, because the baseline
 * creates it empty.
 */
function assertAdoptable(db: RawDatabase, tables: string[], store: StoreLabel): void {
  if (!tables.includes("shared_records")) {
    throw new MigrationError("UNKNOWN_LAYOUT", unknownLayoutMessage(store));
  }
  for (const [table, expected] of Object.entries(BASELINE_SHAPE)) {
    const have = tableColumns(db, table);
    if (have.length === 0) continue;
    const guarded = LEGACY_GUARD_COLUMNS[table] ?? [];
    if (expected.some((c) => !have.includes(c) && !guarded.includes(c))) {
      throw new MigrationError("UNKNOWN_LAYOUT", unknownLayoutMessage(store));
    }
  }
}

function indexSql(db: RawDatabase, name: string): string | undefined {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(name) as { sql: string } | undefined;
  return row?.sql;
}

function addFieldHlcs(
  db: RawDatabase,
  step: Extract<MigrationStep, { kind: "addFieldHlcs" }>,
): void {
  if (tableColumns(db, step.registry).length === 0) return;
  const registry = ident(step.registry);
  const apps = db.prepare(`SELECT app_id, tables_json FROM ${registry}`).all() as Array<{
    app_id: string;
    tables_json: string;
  }>;
  for (const app of apps) {
    const tables = (JSON.parse(app.tables_json) as AppSyncableTableInfo[]).map((info) => {
      if (step.except.includes(info.name)) return info;
      // An entry from before typed columns names none. Its app's next install
      // rewrites it, and adds the column.
      if (!info.columns || info.columns.some((c) => c.name === step.column)) return info;
      const table = appSyncableTableName(app.app_id, info.name);
      const have = tableColumns(db, table);
      if (have.length === 0) return info;
      if (!have.includes(step.column)) {
        db.exec(`ALTER TABLE ${ident(table)} ADD COLUMN ${ident(step.column)} TEXT`);
      }
      return { ...info, fieldHlcs: true as const };
    });
    db.prepare(`UPDATE ${registry} SET tables_json = ? WHERE app_id = ?`).run(
      JSON.stringify(tables),
      app.app_id,
    );
  }
}

function applyStep(db: RawDatabase, step: MigrationStep, adopt: boolean): void {
  switch (step.kind) {
    case "baseline":
      if (adopt) applyLegacyGuards(db);
      applyBaselineDdl(db);
      return;
    case "createTable":
      db.exec(step.sql);
      return;
    case "createIndex":
      if (tableColumns(db, step.table).length === 0) return;
      db.exec(
        `CREATE INDEX IF NOT EXISTS ${ident(step.name)} ON ${ident(step.table)} (${step.columns
          .map(ident)
          .join(", ")})`,
      );
      return;
    case "addColumn": {
      const have = tableColumns(db, step.table);
      if (have.length === 0 || have.includes(step.column)) return;
      db.exec(`ALTER TABLE ${ident(step.table)} ADD COLUMN ${ident(step.column)} ${step.type}`);
      return;
    }
    case "backfill":
      if (tableColumns(db, step.table).length === 0) return;
      db.exec(`UPDATE ${ident(step.table)} SET ${step.set} WHERE ${step.where}`);
      return;
    case "grant":
      // SQLite has no roles.
      return;
    case "moveObjects":
      // `runMigration` moved the files before the first step.
      return;
    case "renameSchema":
    case "gatherAppTables":
      throw new Error("SQLite has no schemas.");
    case "addFieldHlcs":
      addFieldHlcs(db, step);
      return;
    case "renameIndex": {
      const sql = indexSql(db, step.from);
      if (sql === undefined || indexSql(db, step.to) !== undefined) return;
      // SQLite renames no index, and keeps the statement that made it.
      const head = /^CREATE\s+(UNIQUE\s+)?INDEX\s+("[^"]+"|\S+)\s+ON\s/i.exec(sql);
      if (!head) throw new Error(`the index ${step.from} has no readable definition`);
      db.exec(`DROP INDEX ${ident(step.from)}`);
      db.exec(
        `CREATE ${head[1] ? "UNIQUE " : ""}INDEX ${ident(step.to)} ON ${sql.slice(head[0].length)}`,
      );
      return;
    }
    case "renameTable":
      if (tableColumns(db, step.from).length === 0 || tableColumns(db, step.to).length > 0) return;
      db.exec(`ALTER TABLE ${ident(step.from)} RENAME TO ${ident(step.to)}`);
      return;
    case "renameColumn": {
      const have = tableColumns(db, step.table);
      if (!have.includes(step.from) || have.includes(step.to)) return;
      db.exec(
        `ALTER TABLE ${ident(step.table)} RENAME COLUMN ${ident(step.from)} TO ${ident(step.to)}`,
      );
      return;
    }
    case "rewriteKeyPrefix":
      if (!tableColumns(db, step.table).includes(step.column)) return;
      // One statement: SQLite holds the whole migration in one transaction.
      db.prepare(
        `UPDATE ${ident(step.table)} SET ${ident(step.column)} = ? || substr(${ident(
          step.column,
        )}, ?) WHERE substr(${ident(step.column)}, 1, ?) = ?`,
      ).run(step.to, step.from.length + 1, step.from.length, step.from);
      return;
  }
}

/**
 * Copy the store to `path` before `migrationId` changes it.
 *
 * A kill or a full disk during the copy leaves part of a file, so the copy
 * gets its name only once it is whole, and an earlier run's copy is replaced,
 * never trusted. Replacing it loses nothing while the ledger lacks the
 * migration, because the store still holds all that the earlier copy held.
 * Once the ledger holds it, only the earlier copy shows the old data. Another
 * process can finish the migration during the copy, so the ledger is read
 * again before the rename: while it lacks the migration, the copy made before
 * that read holds the old data.
 */
function backUp(db: RawDatabase, copies: StoreCopies, path: string, migrationId: string): void {
  const finished = () =>
    readLocalLedger(db)?.some((row) => row.id === migrationId && row.finishedAt !== null) ?? false;
  if (finished()) return;
  const partial = copies.begin(path);
  try {
    db.exec(`VACUUM INTO '${partial.replace(/'/g, "''")}'`);
    if (finished()) copies.remove(partial);
    else copies.rename(partial, path);
  } catch (err) {
    try {
      copies.remove(partial);
    } catch {
      // The next run removes it, and nothing reads a file of that name.
    }
    throw err;
  }
}

/** The failure as the operator reads it (MIGRATE-014). Only a full disk names its own remedy. */
function failed(migrationId: string, err: unknown): MigrationError {
  const reason = err instanceof Error ? err.message : String(err);
  const full = /\bdisk is full\b|\bENOSPC\b/.test(reason);
  return new MigrationError(
    "FAILED",
    failedMessage(migrationId, reason) +
      (full ? " Free some space, then start Starkeep again." : ""),
    migrationId,
    { cause: err },
  );
}

function runMigration(
  db: RawDatabase,
  migration: Migration,
  options: LocalMigrateOptions,
  adopt: boolean,
  created: boolean,
  backups: string[],
): void {
  options.onEvent?.({ type: "upgrading", migration: migration.id });
  const breaking = isBreaking(migration);
  // A store this run creates holds nothing to copy.
  if (breaking && !created && options.copies) {
    const path = options.copies.path(migration.id);
    if (path) {
      try {
        backUp(db, options.copies, path, migration.id);
      } catch (err) {
        throw failed(migration.id, err);
      }
      backups.push(path);
    }
  }
  const startedAt = new Date().toISOString();
  const { objects } = options;
  try {
    db.exec("BEGIN IMMEDIATE");
    // Inside the transaction, whose lock holds every other writer: an older
    // server that saved a file after the move would leave it in the old folder
    // while the rewrite below changes its key. A rollback leaves the files
    // moved, and the next start finishes the upgrade.
    if (objects && objects !== "none") {
      for (const step of migration.steps) {
        if (step.kind === "moveObjects") objects.movePrefix(step.from, step.to);
      }
    }
    // Inside the transaction: a stamp that rolls back leaves no empty ledger,
    // so the next open still adopts the store (R5).
    ensureLedger(db);
    for (const step of migration.steps) applyStep(db, step, adopt);
    db.prepare(
      `INSERT OR REPLACE INTO ${LEDGER_TABLE} (id, kind, started_at, finished_at, build) VALUES (?, ?, ?, ?, ?)`,
    ).run(
      migration.id,
      kindOf(migration),
      startedAt,
      new Date().toISOString(),
      options.build ?? "unknown",
    );
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The failure already ended the transaction.
    }
    throw failed(migration.id, err);
  }
}

/** Group an app's migrations by namespace, in registration order. */
function byNamespace(migrations: readonly Migration[]): Migration[][] {
  const groups = new Map<string, Migration[]>();
  for (const m of migrations) {
    const ns = namespaceOf(m.id);
    if (ns === null)
      throw new Error(`App migration ${m.id} needs a namespace, such as example/0001.`);
    const group = groups.get(ns) ?? [];
    group.push(m);
    groups.set(ns, group);
  }
  return [...groups.values()];
}

/**
 * Bring a SQLite store to the newest migration this build knows. Throws a
 * {@link MigrationError}: `UNKNOWN_LAYOUT`, `AHEAD_BREAKING` and
 * `OBJECTS_NOT_MOVED` before any change, `FAILED` after the failed migration rolled back.
 */
export function migrateLocalStore(
  db: RawDatabase,
  options: LocalMigrateOptions = {},
): LocalMigrateResult {
  const store = options.store ?? LOCAL_STORE;
  const platform = options.migrations ?? LOCAL_MIGRATIONS;
  const ledger = readLocalLedger(db);
  let adopt = false;
  if (ledger === null) {
    const tables = userTables(db);
    if (tables.length > 0) {
      assertAdoptable(db, tables, store);
      adopt = true;
    }
  }
  const rows = ledger ?? [];
  const comparison = compareLedger([...platform], rows);
  if (comparison.unknownBreaking) {
    throw new MigrationError(
      "AHEAD_BREAKING",
      aheadMessage(store, comparison.unknownBreaking.id, "this build"),
    );
  }
  const apps = byNamespace(options.appMigrations ?? []);
  const appComparisons = apps.map((group) => compareLedger(group, rows));
  for (const c of appComparisons) {
    if (c.unknownBreaking) {
      throw new MigrationError(
        "AHEAD_BREAKING",
        aheadMessage(store, c.unknownBreaking.id, "this build"),
      );
    }
  }
  const pending = comparison.pending.map((p) => platform.find((m) => m.id === p.id)!);
  const pendingOfApps = apps.flatMap((group, i) =>
    appComparisons[i]!.pending.map((p) => group.find((m) => m.id === p.id)!),
  );
  refuseStepKinds([...pending, ...pendingOfApps], CLOUD_ONLY, "the cloud database");
  // A new store names no files yet, so it needs no mover.
  const created = ledger === null && !adopt;
  if (!created && options.objects === undefined) {
    const moving = [...pending, ...pendingOfApps].find(movesObjects);
    if (moving) {
      throw new MigrationError("OBJECTS_NOT_MOVED", objectsNotMovedMessage(moving.id), moving.id);
    }
  }

  // After the refusals, which change nothing: journal_mode = WAL rewrites the
  // file's header, so a refused store would no longer match its bytes.
  applyLocalPragmas(db);
  const ran: string[] = [];
  const backups: string[] = [];
  for (const migration of pending) {
    runMigration(db, migration, options, adopt && migration.id === BASELINE_ID, created, backups);
    ran.push(migration.id);
  }
  for (const migration of pendingOfApps) {
    runMigration(db, migration, options, false, created, backups);
    ran.push(migration.id);
  }

  const newest = newestKnown([...platform]) ?? BASELINE_ID;
  const head = pending.length > 0 ? newest : comparison.head;
  let outcome: LocalMigrateResult["outcome"];
  const line = (message: string) => options.onEvent?.({ type: "line", message });
  if (created) {
    outcome = "created";
    line(createdLine(store, newest));
  } else if (adopt) {
    outcome = "recorded";
    line(recordedLine(store));
    if (newest !== BASELINE_ID) line(upgradedLine(store, BASELINE_ID, newest));
  } else if (pending.length > 0) {
    outcome = "upgraded";
    const ids = pending.map((m) => m.id);
    line(ranLine(store, comparison.head, newest, ids));
  } else {
    outcome = "current";
    line(currentLine(store, comparison.head ?? newest));
  }
  return { outcome, head, ran, backups };
}
