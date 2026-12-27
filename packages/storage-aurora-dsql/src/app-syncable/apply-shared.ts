/**
 * Writes and reads of the tables that all users of an app keep together
 * (STA-463).
 *
 * A write is one transaction. It reads the entry, decides by the rule of the
 * table, and writes on the condition that the entry is still the one it read.
 * DSQL takes its snapshot at `BEGIN` and refuses the later of two overlapping
 * commits on one row, so the whole block runs again and decides on the
 * winner's entry.
 */
import {
  AUTHOR_COLUMN,
  FIELD_HLCS_COLUMN,
  SHARED_ENTRY_MAX_BYTES,
  cloudAppTable,
  deserializeHLC,
  serializeHLC,
  sharedEntryBytes,
  sharedTableStoredAs,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import type {
  AppSyncableApplier,
  AppSyncableApplyOutcome,
  AppSyncableNamespace,
  AppSyncableRowEntry,
  AppSyncableTableInfo,
  AppSyncableWriteConditions,
} from "@starkeep/common-data-api";
import {
  appRowFields,
  buildStoredRowRead,
  classifySkippedWrite,
  fieldHlcsToStore,
  keyedWhereFor,
  storedRowOf,
  type ParsedQuery,
  type ParsedQueryResult,
  type StoredRow,
} from "@starkeep/storage-adapter";
import { sql, type CompiledQuery } from "kysely";
import type { DatabaseClient } from "../types.js";
import { withOccRetry } from "../occ-retry.js";
import { ownerScopedCompiler, type PostgresCompiler } from "../query-builder.js";
import { appSource, buildWatermarkRaises, writtenStamp } from "../node-watermarks.js";
import { runAppQuery } from "./run-query.js";

/** The person tried to change an entry of another person, and the rule is "author". */
export class NotTheAuthor extends Error {
  override readonly name = "NotTheAuthor";
  constructor() {
    super("Only the person who added the entry may change it");
  }
}

/** The write would make the entry larger than one entry may be. */
export class EntryTooLarge extends Error {
  override readonly name = "EntryTooLarge";
  constructor() {
    super(`An entry may hold at most ${SHARED_ENTRY_MAX_BYTES / 1024} KiB`);
  }
}

/** The registry holds a rule from a later installer, so nobody can judge a write. */
export class UnknownChangeRule extends Error {
  override readonly name = "UnknownChangeRule";
  constructor(table: string) {
    super(`This cloud does not know who may change "${table}". Update Starkeep.`);
  }
}

/**
 * The entry changed between the read and the write. The code makes
 * `withOccRetry` run the block again, as for a conflict at `COMMIT`.
 */
class ChangedSinceTheRead extends Error {
  readonly code = "OC000";
}

/** The person that a write acts for. */
export interface SharedEntryWriter {
  readonly personId: string;
  /** An admin may delete every entry, and still changes only the own ones. */
  readonly mayDeleteAny: boolean;
}

const WRITTEN = sql<number>`1`.as("written");

export class DsqlSharedEntryApplier implements AppSyncableApplier {
  private readonly qb: PostgresCompiler;

  constructor(
    private readonly client: DatabaseClient,
    /** The app's shared tables, and no personal one. */
    private readonly namespace: AppSyncableNamespace,
    setId: string,
    private readonly writer: SharedEntryWriter,
    /** The clock of the set. It follows the stamps of the set's entries alone. */
    private readonly clock: HLCClock,
  ) {
    this.qb = ownerScopedCompiler(setId);
  }

  /**
   * One write of the person. The entry's own time counts for nothing: each
   * attempt takes a new one from the clock of the set, after the stamp of the
   * entry that it read, so a container with a slow clock loses to no older write.
   */
  async apply(
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions = {},
  ): Promise<AppSyncableApplyOutcome> {
    const table = this.tableOf(entry);
    const { changeBy } = table;
    if (changeBy !== "author" && changeBy !== "everyone") throw new UnknownChangeRule(table.name);
    const key = keyOf(entry, table);
    return withOccRetry(`shared.apply(${entry.op})`, async () => {
      await this.client.query("BEGIN");
      try {
        const outcome = await this.write(table, entry, key, conditions);
        await this.client.query(outcome.changes > 0 ? "COMMIT" : "ROLLBACK");
        return outcome;
      } catch (error) {
        // The caller and the retry need the first error, also when the
        // connection is gone and the ROLLBACK fails as well.
        await this.client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    });
  }

  private async write(
    table: AppSyncableTableInfo,
    entry: AppSyncableRowEntry,
    key: Record<string, unknown>,
    conditions: AppSyncableWriteConditions,
  ): Promise<AppSyncableApplyOutcome> {
    const { appId, op } = entry;
    const { personId, mayDeleteAny } = this.writer;
    const schemaTable = physicalName(appId, table.name);
    const stored = storedRowOf(
      (await this.run(buildStoredRowRead(this.qb, schemaTable, key))).rows[0],
    );
    const held = stored.row;

    const anyAuthor = table.changeBy === "everyone" || (op === "delete" && mayDeleteAny);
    // First, so that no other answer tells about an entry that the person may not change.
    if (held && !anyAuthor && held[AUTHOR_COLUMN] !== personId) throw new NotTheAuthor();
    const skipped = classifySkippedWrite(op, held, conditions);
    // "superseded" says that no condition stands in the way, because the new
    // time is always the later one.
    const goesOn = skipped === "superseded" || (op === "insert" && skipped === "missing");
    if (!goesOn) return { changes: 0, skipped };
    if (op !== "delete") {
      // The whole entry counts, because small changes can add up.
      const after = new Map(Object.entries({ ...held, ...key, ...sentValues(entry, key) }));
      const columns = [...table.pkColumns, ...appRowFields(table, stored.columns)];
      const size = sharedEntryBytes(columns.map((column) => after.get(column)));
      if (size > SHARED_ENTRY_MAX_BYTES) throw new EntryTooLarge();
    }

    const time = held
      ? this.clock.receive(deserializeHLC(held["updated_at"] as string))
      : this.clock.now();
    const values = this.valuesOf(table, entry, key, serializeHLC(time), stored);

    const written = held
      ? this.qb
          .updateTable(schemaTable)
          .set({ ...values, node_id: time.nodeId })
          .where((eb) => eb.and(key))
          .where("updated_at", "=", held["updated_at"])
          .$if(!anyAuthor, (update) => update.where(AUTHOR_COLUMN, "=", personId))
          .returning(WRITTEN)
          .compile()
      : this.qb
          .insertInto(schemaTable)
          .values({ ...key, ...values, node_id: time.nodeId, [AUTHOR_COLUMN]: personId })
          .onConflict((oc) => oc.columns(table.pkColumns as never[]).doNothing())
          .returning(WRITTEN)
          .compile();
    const changes = (await this.run(written)).rows.length;
    if (changes === 0) throw new ChangedSinceTheRead("The entry changed since the read");

    const source = appSource(appId, sharedTableStoredAs(table.name));
    for (const raise of buildWatermarkRaises(this.qb, source, [writtenStamp(time)])) {
      await this.run(raise);
    }
    return { changes };
  }

  /** What the write sets beside the key, the device and the author, which no update sets. */
  private valuesOf(
    table: AppSyncableTableInfo,
    entry: AppSyncableRowEntry,
    key: Record<string, unknown>,
    updatedAt: string,
    stored: StoredRow,
  ): Record<string, unknown> {
    const row =
      entry.op === "delete"
        ? { deleted_at: updatedAt, updated_at: updatedAt }
        : { ...sentValues(entry, key), updated_at: updatedAt };
    const hlcs = fieldHlcsToStore({ ...entry, row }, table, { own: true, stored });
    return { ...row, [FIELD_HLCS_COLUMN]: hlcs };
  }

  async runQuery(appId: string, table: string, query: ParsedQuery): Promise<ParsedQueryResult> {
    return runAppQuery(
      {
        qb: this.qb,
        run: (compiled) => withOccRetry("shared.read", () => this.run(compiled)),
        physicalName: (name) => physicalName(appId, name),
        columnsOf: (name) => this.namespace.tables.find((t) => t.name === name)?.columns,
      },
      table,
      query,
    );
  }

  private tableOf(entry: AppSyncableRowEntry): AppSyncableTableInfo {
    const table = this.namespace.tables.find((t) => t.name === entry.table);
    if (entry.appId !== this.namespace.appId || !table) {
      throw new Error(`App "${entry.appId}" keeps no shared table "${entry.table}"`);
    }
    return table;
  }

  private async run(compiled: CompiledQuery): Promise<{ rows: Record<string, unknown>[] }> {
    return (await this.client.query(compiled.sql, [...compiled.parameters])) as {
      rows: Record<string, unknown>[];
    };
  }
}

/** The columns that a write names, without the key and the author. An app may name one `constructor`. */
function sentValues(entry: AppSyncableRowEntry, key: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(entry.row ?? {}).filter(
      ([column]) => column !== AUTHOR_COLUMN && !Object.hasOwn(key, column),
    ),
  );
}

/** The table behind a shared table's name. No personal table can have it. */
function physicalName(appId: string, table: string): string {
  return cloudAppTable(appId, sharedTableStoredAs(table));
}

/**
 * The whole key that a write names. A change names its key and nothing else,
 * because the rule judges one entry, and it leaves the key as it is.
 */
function keyOf(entry: AppSyncableRowEntry, table: AppSyncableTableInfo): Record<string, unknown> {
  const { pkColumns, name } = table;
  const source = (entry.op === "insert" ? entry.row : entry.where) ?? {};
  const key = keyedWhereFor(source, pkColumns);
  const columns = pkColumns.join(", ");
  if (key === null) throw new Error(`A write to "${name}" names the whole key: ${columns}`);
  if (entry.op === "insert") return key;
  if (Object.keys(source).length > pkColumns.length) {
    throw new Error(`A change of an entry in "${name}" names the key alone: ${columns}`);
  }
  if (pkColumns.some((c) => entry.row?.[c] !== undefined && entry.row[c] !== key[c])) {
    throw new Error(`The key of an entry in "${name}" never changes: ${columns}`);
  }
  return key;
}
