/**
 * The store-agnostic core of Starkeep's versioned migrations (STA-295).
 *
 * Every store keeps a ledger of the migrations it ran: the cloud database in
 * `platform.schema_migrations`, and each SQLite store (a computer's
 * `data.db`, a phone's database, a browser's offline copy) in
 * `platform_schema_migrations`. A migration is a list of typed steps, and a
 * runner per store kind applies them: `@starkeep/storage-sqlite` for SQLite,
 * `@starkeep/admin-installer` for the cloud database. Every step is
 * idempotent, so a run that stopped after any step finishes at the next run.
 *
 * A migration's ID is its file name without the extension, such as
 * `0001_baseline`. An app's own phone migrations carry the app's namespace,
 * such as `example/0001`, and run after the platform's.
 *
 * Released schemas change only through a new migration here; a migration
 * already released never changes.
 */

/** A migration that only adds is safe to run while the store serves. */
export type MigrationKind = "additive" | "breaking";

/**
 * One idempotent change to a store. A runner that cannot apply a kind, such
 * as `grant` on SQLite, skips it.
 */
export type MigrationStep =
  /** The store's full layout as of the first ledger: the runner's own DDL function. */
  | { kind: "baseline" }
  /** `sql` must be `CREATE TABLE IF NOT EXISTS`. */
  | { kind: "createTable"; table: string; sql: string }
  /** A non-unique index. */
  | { kind: "createIndex"; name: string; table: string; columns: string[] }
  /** A nullable column. */
  | { kind: "addColumn"; table: string; column: string; type: string }
  /**
   * `UPDATE <table> SET <set> WHERE <where>`; `where` must exclude rows
   * already done. The cloud runs it in batches keyed by the primary-key
   * column `key`, under DSQL's row limit per transaction, and needs `key`.
   */
  | { kind: "backfill"; table: string; set: string; where: string; key?: string }
  /**
   * A grant statement; the cloud only. `{installer}` and `{drive}` stand for
   * the stack's installer role and Starkeep Drive's. The cloud skips a grant to
   * Drive while Drive is not installed, and Drive's install repeats it.
   */
  | { kind: "grant"; sql: string }
  /** Rename a table in place, or move it into `toSchema` (the cloud only). */
  | { kind: "renameTable"; from: string; to: string; toSchema?: string }
  | { kind: "renameColumn"; table: string; from: string; to: string }
  /**
   * Rewrite every value of `column` that starts with `from` to start with
   * `to` instead, in batches keyed by the primary-key column `key`.
   */
  | {
      kind: "rewriteKeyPrefix";
      table: string;
      column: string;
      key: string;
      from: string;
      to: string;
    }
  /** Rename a schema with its tables and grants; the cloud only. */
  | { kind: "renameSchema"; from: string; to: string }
  /**
   * Move the tables of every schema whose name starts with `from` into the
   * schema `to`, each named after both, and drop the emptied schemas; the
   * cloud only. `via` names a schema that can hold tables on their way.
   */
  | { kind: "gatherAppTables"; from: string; to: string; via: string }
  /**
   * Add the nullable text column `column` to each app's table that the
   * table `registry` lists, and set the mark `fieldHlcs` on the table's entry
   * there. The step leaves out the tables named in `except`, a table that the
   * store lacks, and one whose app declares a column of that name.
   */
  | { kind: "addFieldHlcs"; registry: string; column: string; except: string[] }
  /** Rename an index, keeping its columns and its condition; SQLite only. */
  | { kind: "renameIndex"; from: string; to: string }
  /**
   * Move every stored file whose key starts with `from` to the same key
   * under `to`. A SQLite store's runner moves them through the caller's
   * {@link ObjectMover} inside the migration's transaction, before any
   * other step. A rollback leaves the files moved. The cloud's
   * runner only checks that its caller copied them.
   */
  | { kind: "moveObjects"; from: string; to: string };

/**
 * Moves stored files for a `moveObjects` step. `movePrefix` must finish what
 * an earlier, stopped call left, because a run that stopped repeats it.
 */
export interface ObjectMover {
  movePrefix(from: string, to: string): void;
}

export type MigrationStepKind = MigrationStep["kind"];

/** The step kinds that rename or rewrite stored data. */
export const BREAKING_STEP_KINDS: ReadonlySet<MigrationStepKind> = new Set([
  "renameTable",
  "gatherAppTables",
  "renameColumn",
  "rewriteKeyPrefix",
  "renameSchema",
  "renameIndex",
  "moveObjects",
]);

/** Refuse a migration that holds a step the store's runner cannot run, before any change. */
export function refuseStepKinds(
  migrations: readonly Migration[],
  kinds: ReadonlySet<MigrationStepKind>,
  runs: string,
): void {
  for (const migration of migrations) {
    const step = migration.steps.find((s) => kinds.has(s.kind));
    if (step) {
      throw new Error(`${migration.id} holds a ${step.kind} step, which only ${runs} runs.`);
    }
  }
}

export function movesObjects(migration: Pick<Migration, "steps">): boolean {
  return migration.steps.some((s) => s.kind === "moveObjects");
}

/**
 * What a breaking migration does with a device's changes not yet synced
 * (R58): it carries every one into the new layout, or it drops the named
 * kinds, whose labels the member reads.
 */
export type PendingChanges = "carried" | { drops: { kind: string; label: string }[] };

export interface Migration {
  id: string;
  steps: MigrationStep[];
  /** Required when any step is breaking. */
  pendingChanges?: PendingChanges;
  /**
   * The cloud runs the migration only once its new code serves, because the
   * code before it would mishandle the result. The new code serves without the
   * migration too. Never on a breaking one. A SQLite store has no deploy and
   * ignores it.
   */
  afterDeploy?: true;
}

/** What a consumer knows of a migration: enough to judge a ledger. */
export interface KnownMigration {
  id: string;
  kind: MigrationKind;
}

/** One row of a store's ledger. */
export interface LedgerRow {
  id: string;
  kind: MigrationKind;
  startedAt: string;
  /** Null while the migration runs, or after it stopped partway. */
  finishedAt: string | null;
  /** The build that ran it: `<commit>[-dirty]`, or a package version. */
  build: string;
}

const MIGRATION_ID = /^(?:[a-z0-9][a-z0-9-]*\/)?\d{4}(?:_[a-z0-9_]+)?$/;

export function isBreaking(migration: Pick<Migration, "steps">): boolean {
  return migration.steps.some((s) => BREAKING_STEP_KINDS.has(s.kind));
}

export function kindOf(migration: Pick<Migration, "steps">): MigrationKind {
  return isBreaking(migration) ? "breaking" : "additive";
}

/** The namespace of an ID, such as `example` for `example/0001`, or null for the platform's. */
export function namespaceOf(id: string): string | null {
  const slash = id.indexOf("/");
  return slash < 0 ? null : id.slice(0, slash);
}

/**
 * Check a migration's shape and return it. A breaking migration must state
 * what it does with changes not yet synced (R58, promise 3).
 */
export function defineMigration(migration: Migration): Migration {
  if (!MIGRATION_ID.test(migration.id)) {
    throw new Error(
      `${migration.id} is not a migration ID: use NNNN_name, or <app>/NNNN for an app's own.`,
    );
  }
  if (migration.steps.length === 0) throw new Error(`${migration.id} has no steps.`);
  if (isBreaking(migration) && migration.pendingChanges === undefined) {
    throw new Error(
      `${migration.id} changes stored data but does not declare pendingChanges: ` +
        `say whether it carries changes not yet synced, or which kinds it drops.`,
    );
  }
  if (isBreaking(migration) && migration.afterDeploy) {
    throw new Error(
      `${migration.id} changes stored data, so the code that reads the result cannot serve before it.`,
    );
  }
  return migration;
}

export function knownOf(migrations: Migration[]): KnownMigration[] {
  return migrations.map((m) => ({ id: m.id, kind: kindOf(m) }));
}

export type LedgerState = "current" | "behind" | "aheadAdditive" | "aheadBreaking";

export interface LedgerComparison {
  state: LedgerState;
  /** The newest finished migration of the compared namespace, or null for an empty ledger. */
  head: string | null;
  /** Known migrations the store lacks, in order, an unfinished one first. */
  pending: KnownMigration[];
  pendingBreaking: boolean;
  /** Ledger rows of the namespace that the consumer does not know. */
  unknown: LedgerRow[];
  /** The first unknown breaking row, which refuses the store. */
  unknownBreaking: LedgerRow | null;
  /** A known migration that started and never finished. */
  unfinished: LedgerRow | null;
}

/**
 * Judge a store's ledger against the migrations a consumer knows (plan
 * D10). Only the namespace of `known` counts: the platform's IDs, or one
 * app's. A store ahead by an unknown breaking migration is refused, even
 * when it is behind too, because the consumer cannot read its layout. A
 * store ahead by additive migrations only passes.
 */
export function compareLedger(
  consumer: Array<KnownMigration | Migration>,
  ledger: LedgerRow[],
): LedgerComparison {
  const known = consumer.map((m) =>
    "kind" in m ? { id: m.id, kind: m.kind } : { id: m.id, kind: kindOf(m) },
  );
  const ns = known.length > 0 ? namespaceOf(known[0]!.id) : null;
  const rows = ledger.filter((r) => namespaceOf(r.id) === ns);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const knownIds = new Set(known.map((k) => k.id));
  const sorted = [...known].sort((a, b) => a.id.localeCompare(b.id));
  const pending = sorted.filter((k) => !byId.get(k.id)?.finishedAt);
  const unknown = rows.filter((r) => !knownIds.has(r.id)).sort((a, b) => a.id.localeCompare(b.id));
  const unknownBreaking = unknown.find((r) => r.kind === "breaking") ?? null;
  const unfinished = rows.find((r) => r.finishedAt === null && knownIds.has(r.id)) ?? null;
  const finished = sorted.filter((k) => byId.get(k.id)?.finishedAt);
  const head = finished.length > 0 ? finished[finished.length - 1]!.id : null;
  let state: LedgerState;
  if (unknownBreaking) state = "aheadBreaking";
  else if (pending.length > 0) state = "behind";
  else if (unknown.length > 0) state = "aheadAdditive";
  else state = "current";
  return {
    state,
    head,
    pending,
    pendingBreaking: pending.some((p) => p.kind === "breaking"),
    unknown,
    unknownBreaking,
    unfinished,
  };
}

/** The newest migration a consumer knows, or null for none. */
export function newestKnown(known: Array<{ id: string }>): string | null {
  const ids = known.map((k) => k.id).sort();
  return ids.length > 0 ? ids[ids.length - 1]! : null;
}

/** How messages name a store: as a sentence's subject and as a line's prefix. */
export interface StoreLabel {
  subject: string;
  prefix: string;
}

export const LOCAL_STORE: StoreLabel = { subject: "data.db", prefix: "data.db" };
export const CLOUD_STORE: StoreLabel = { subject: "The cloud database", prefix: "Cloud database" };

const UPDATE_COMMAND = "Run `starkeep update --platform`.";

/** A store behind its code (MIGRATE-019, MIGRATE-021, R16). */
export function behindMessage(store: StoreLabel, at: string | null, needs: string): string {
  // A store from before the ledger, as every deployment is until its first
  // update with this build: the command stamps it and changes no data.
  if (at === null) return `${store.subject} needs its first upgrade. ${UPDATE_COMMAND}`;
  return `${store.subject} is at ${at} and this build needs ${needs}. ${UPDATE_COMMAND}`;
}

/** A store ahead of its code by a breaking migration (MIGRATE-012, MIGRATE-018, R17). */
export function aheadMessage(store: StoreLabel, upgrade: string, reader: string): string {
  return `${store.subject} holds upgrade ${upgrade}, which ${reader} does not know. ${UPDATE_COMMAND}`;
}

/** A store whose tables match no layout any Starkeep build wrote (MIGRATE-005, MIGRATE-006). */
export function unknownLayoutMessage(store: StoreLabel): string {
  return `${store.subject} matches no known Starkeep layout. Nothing was changed.`;
}

export const BASELINE_ID = "0001_baseline";

/** An existing store stamped at the baseline (MIGRATE-001, MIGRATE-004). */
export function recordedLine(store: StoreLabel): string {
  return `${store.prefix}: recorded at ${BASELINE_ID}.`;
}

/** A new store created at its newest migration (MIGRATE-002). */
export function createdLine(store: StoreLabel, newest: string): string {
  return `${store.prefix}: created at ${newest}.`;
}

/** A store upgraded across one or more migrations (MIGRATE-007, CLOUD-SETUP-211). */
export function upgradedLine(store: StoreLabel, from: string, to: string): string {
  return `${store.prefix}: upgraded ${from} → ${to}.`;
}

/**
 * What a run did to a store that held `from`, or no migration, before it. A
 * migration can reach a store that already holds a later one, because two
 * releases are built side by side and one of the cloud's waits for the deploy.
 * The newest migration then stays the same, so the line names what came.
 */
export function ranLine(
  store: StoreLabel,
  from: string | null,
  to: string,
  ran: readonly string[],
): string {
  return from === to
    ? `${store.prefix}: added upgrade ${ran.join(", ")}.`
    : upgradedLine(store, from ?? "no upgrade", to);
}

/** A store that holds every migration of the build (CLOUD-SETUP-212). */
export function currentLine(store: StoreLabel, newest: string): string {
  return `${store.prefix}: current, ${newest}.`;
}

/**
 * A pending breaking migration that the caller may not run, such as
 * admin-web's redeploy: only `starkeep update --platform` asks first and
 * holds the cloud upgrading (CLOUD-SETUP-218).
 */
export const NEEDS_UPDATE_COMMAND_MESSAGE =
  "This update changes stored data. Run `starkeep update --platform`.";

/** A migration that failed (MIGRATE-014). */
export function failedMessage(upgrade: string, reason: string): string {
  return `Upgrade ${upgrade} failed: ${reason.replace(/\.$/, "")}.`;
}

/** A migration that a check before its first change refuses (MIGRATE-035). */
export function cannotRunMessage(upgrade: string, reason: string): string {
  return `Upgrade ${upgrade} cannot run: ${reason}. Nothing was changed.`;
}

/** A migration that moves files, run by a caller that moved none and named no way to. */
export function objectsNotMovedMessage(upgrade: string): string {
  return `Upgrade ${upgrade} moves stored files, and nothing here can move them.`;
}

export type MigrationErrorCode =
  | "UNKNOWN_LAYOUT"
  | "AHEAD_BREAKING"
  | "NEEDS_CONFIRMATION"
  | "OBJECTS_NOT_MOVED"
  | "CANNOT_RUN"
  | "FAILED";

/** A refusal or failure of a runner, with the message a person reads. */
export class MigrationError extends Error {
  constructor(
    readonly code: MigrationErrorCode,
    message: string,
    readonly migrationId?: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "MigrationError";
  }
}
