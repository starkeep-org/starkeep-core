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
 *   `VACUUM INTO` when the caller names a path.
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
  newestKnown,
  recordedLine,
  unknownLayoutMessage,
  upgradedLine,
  type LedgerRow,
  type Migration,
  type MigrationStep,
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
import { BASELINE_SHAPE } from "./baseline-shape.js";
import { LOCAL_MIGRATIONS } from "./local.js";

/** The ledger table of every SQLite store. */
export const LEDGER_TABLE = "platform_schema_migrations";

export type LocalMigrationEvent =
  /** A migration starts; the store is upgrading until the next event or the end. */
  | { type: "upgrading"; migration: string }
  /** A line for the log, such as "data.db: recorded at 0001_baseline." */
  | { type: "line"; message: string };

export interface LocalMigrateOptions {
  /** The build that runs the migrations, recorded in the ledger. */
  build?: string;
  /** The platform's migrations. Defaults to {@link LOCAL_MIGRATIONS}; tests inject others. */
  migrations?: readonly Migration[];
  /** An app's own migrations, namespaced `<app>/NNNN`, run after the platform's. */
  appMigrations?: readonly Migration[];
  /**
   * Where to copy the store before a breaking migration, or null for no
   * copy. The copy keeps an earlier copy of the same migration, which a
   * stopped run left.
   */
  backupPath?: (migrationId: string) => string | null;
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

function backUp(db: RawDatabase, path: string): void {
  try {
    db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  } catch (err) {
    // A run that stopped during this migration left its copy, taken before
    // the migration started; the rollback left the store as it was then.
    if (/already exists/i.test(err instanceof Error ? err.message : String(err))) return;
    throw err;
  }
}

function runMigration(
  db: RawDatabase,
  migration: Migration,
  options: LocalMigrateOptions,
  adopt: boolean,
  backups: string[],
): void {
  options.onEvent?.({ type: "upgrading", migration: migration.id });
  const breaking = isBreaking(migration);
  if (breaking && options.backupPath) {
    const path = options.backupPath(migration.id);
    if (path) {
      try {
        backUp(db, path);
      } catch (err) {
        throw new MigrationError(
          "FAILED",
          failedMessage(migration.id, err instanceof Error ? err.message : String(err)),
          migration.id,
          { cause: err },
        );
      }
      backups.push(path);
    }
  }
  const startedAt = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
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
    throw new MigrationError(
      "FAILED",
      failedMessage(migration.id, err instanceof Error ? err.message : String(err)),
      migration.id,
      { cause: err },
    );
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
 * {@link MigrationError}: `UNKNOWN_LAYOUT` and `AHEAD_BREAKING` before any
 * change, `FAILED` after the failed migration rolled back.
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

  // After the refusals, which change nothing: journal_mode = WAL rewrites the
  // file's header, so a refused store would no longer match its bytes.
  applyLocalPragmas(db);
  const ran: string[] = [];
  const backups: string[] = [];
  const pending = comparison.pending.map((p) => platform.find((m) => m.id === p.id)!);
  for (const migration of pending) {
    runMigration(db, migration, options, adopt && migration.id === BASELINE_ID, backups);
    ran.push(migration.id);
  }
  apps.forEach((group, i) => {
    for (const p of appComparisons[i]!.pending) {
      runMigration(db, group.find((m) => m.id === p.id)!, options, false, backups);
      ran.push(p.id);
    }
  });

  const newest = newestKnown([...platform]) ?? BASELINE_ID;
  const head = pending.length > 0 ? newest : comparison.head;
  let outcome: LocalMigrateResult["outcome"];
  const line = (message: string) => options.onEvent?.({ type: "line", message });
  if (ledger === null && !adopt) {
    outcome = "created";
    line(createdLine(store, newest));
  } else if (adopt) {
    outcome = "recorded";
    line(recordedLine(store));
    if (newest !== BASELINE_ID) line(upgradedLine(store, BASELINE_ID, newest));
  } else if (pending.length > 0) {
    outcome = "upgraded";
    line(upgradedLine(store, comparison.head ?? "no upgrade", newest));
  } else {
    outcome = "current";
    line(currentLine(store, comparison.head ?? newest));
  }
  return { outcome, head, ran, backups };
}
