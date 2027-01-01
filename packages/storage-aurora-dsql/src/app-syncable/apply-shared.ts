/**
 * Writes and reads of the tables that all users of an app keep together
 * (STA-463).
 *
 * A write is one transaction. It reads the entry, decides by the rule of the
 * table, and writes on the condition that the entry is still the one it read.
 * DSQL takes its snapshot at `BEGIN` and refuses the later of two overlapping
 * commits on one row, so the whole block runs again and decides on the
 * winner's entry. A deletion that takes very many other entries along is several
 * transactions, and the last one deletes the entry that the person names.
 */
import {
  FIELD_HLCS_COLUMN,
  deserializeHLC,
  serializeHLC,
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
  buildStoredRowRead,
  fieldHlcsToStore,
  judgeSharedWrite,
  mayWriteAnyEntry,
  sharedEntryKey,
  sharedEntryValues,
  storedRowOf,
  type ParsedQuery,
  type ParsedQueryResult,
  type SharedEntryWriter,
  type StoredRow,
} from "@starkeep/storage-adapter";
import type { CompiledQuery } from "kysely";
import type { DatabaseClient } from "../types.js";
import { withOccRetry } from "../occ-retry.js";
import { ownerScopedCompiler, type PostgresCompiler } from "../query-builder.js";
import { runAppQuery } from "./run-query.js";
import { sharedTableName } from "./store-entry.js";
import { storeWholeAction, type StoredAction } from "./whole-action.js";

export { sharedTableName } from "./store-entry.js";

export {
  EntryTooLarge,
  NotTheAuthor,
  ParentDeleted,
  ReadOnly,
  UnknownChangeRule,
  type SharedEntryWriter,
} from "@starkeep/storage-adapter";

/** A write that changes nothing. */
type Skipped = AppSyncableApplyOutcome & Required<Pick<AppSyncableApplyOutcome, "skipped">>;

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
    /** Gets the files that went along with a deletion, after the commit. */
    private readonly filesGone: (ids: readonly string[]) => void = () => {},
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
    // First, because nobody can judge a write under a rule that this code does not know.
    const anyAuthor = mayWriteAnyEntry(table, entry.op, this.writer);
    const key = sharedEntryKey(entry, table);
    for (;;) {
      const outcome = await withOccRetry(`shared.apply(${entry.op})`, async () => {
        await this.client.query("BEGIN");
        try {
          const written = await this.write(table, entry, key, conditions, anyAuthor);
          await this.client.query("skipped" in written ? "ROLLBACK" : "COMMIT");
          return written;
        } catch (error) {
          // The caller and the retry need the first error, also when the
          // connection is gone and the ROLLBACK fails as well.
          await this.client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      });
      if ("skipped" in outcome) return outcome;
      if (outcome.files.length > 0) this.filesGone(outcome.files);
      if (outcome.entry !== null) return { changes: 1 };
    }
  }

  private async write(
    table: AppSyncableTableInfo,
    entry: AppSyncableRowEntry,
    key: Record<string, unknown>,
    conditions: AppSyncableWriteConditions,
    anyAuthor: boolean,
  ): Promise<StoredAction | Skipped> {
    const { appId, op } = entry;
    const { personId } = this.writer;
    const schemaTable = sharedTableName(appId, table);
    const stored = storedRowOf(
      (await this.run(buildStoredRowRead(this.qb, schemaTable, key))).rows[0],
    );
    const held = stored.row;

    const values = sharedEntryValues(entry, key, table);
    const skipped = judgeSharedWrite(table, { op, key, values, conditions }, this.writer, stored);
    if (skipped !== null) return { changes: 0, skipped };

    const time = held
      ? this.clock.receive(deserializeHLC(held["updated_at"] as string))
      : this.clock.now();
    const columns = this.columnsOf(table, entry, key, serializeHLC(time), stored);

    return storeWholeAction(
      this.qb,
      (compiled) => this.run(compiled),
      { appId, table, key, held, columns, time, personId, anyAuthor },
      { tables: this.namespace.tables, clock: this.clock },
    );
  }

  /** What the write sets beside the key, the device and the author, which no update sets. */
  private columnsOf(
    table: AppSyncableTableInfo,
    entry: AppSyncableRowEntry,
    key: Record<string, unknown>,
    updatedAt: string,
    stored: StoredRow,
  ): Record<string, unknown> {
    const row =
      entry.op === "delete"
        ? { deleted_at: updatedAt, updated_at: updatedAt }
        : { ...sharedEntryValues(entry, key, table), updated_at: updatedAt };
    const hlcs = fieldHlcsToStore({ ...entry, row }, table, { own: true, stored });
    return { ...row, [FIELD_HLCS_COLUMN]: hlcs };
  }

  async runQuery(appId: string, table: string, query: ParsedQuery): Promise<ParsedQueryResult> {
    return runAppQuery(
      {
        qb: this.qb,
        run: (compiled) => withOccRetry("shared.read", () => this.run(compiled)),
        physicalName: (name) => sharedTableName(appId, this.tableNamed(name)),
        columnsOf: (name) => this.namespace.tables.find((t) => t.name === name)?.columns,
      },
      table,
      query,
    );
  }

  private tableOf(entry: AppSyncableRowEntry): AppSyncableTableInfo {
    if (entry.appId !== this.namespace.appId) {
      throw new Error(`App "${entry.appId}" keeps no shared table "${entry.table}"`);
    }
    return this.tableNamed(entry.table);
  }

  private tableNamed(name: string): AppSyncableTableInfo {
    const table = this.namespace.tables.find((t) => t.name === name);
    if (!table) throw new Error(`App "${this.namespace.appId}" keeps no shared table "${name}"`);
    return table;
  }

  private async run(compiled: CompiledQuery): Promise<{ rows: Record<string, unknown>[] }> {
    return (await this.client.query(compiled.sql, [...compiled.parameters])) as {
      rows: Record<string, unknown>[];
    };
  }
}
