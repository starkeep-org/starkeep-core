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
  cloudAppTable,
  deserializeHLC,
  serializeHLC,
  sharedTableStoredAs,
  type HLCClock,
  type HLCTimestamp,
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
import { appSource, buildWatermarkRaises, writtenStamp } from "../node-watermarks.js";
import { runAppQuery } from "./run-query.js";

export {
  EntryTooLarge,
  NotTheAuthor,
  ReadOnly,
  UnknownChangeRule,
  type SharedEntryWriter,
} from "@starkeep/storage-adapter";

/**
 * The entry changed between the read and the write. The code makes
 * `withOccRetry` run the block again, as for a conflict at `COMMIT`.
 */
class ChangedSinceTheRead extends Error {
  readonly code = "OC000";
}

/**
 * Write one entry inside the caller's transaction, on the condition that it is
 * still the one that the caller read, and raise the marks of its table. Answers
 * the entry as the table now holds it.
 */
export async function storeSharedEntry(
  qb: PostgresCompiler,
  run: (compiled: CompiledQuery) => Promise<{ rows: Record<string, unknown>[] }>,
  entry: {
    readonly appId: string;
    readonly table: AppSyncableTableInfo;
    readonly key: Readonly<Record<string, unknown>>;
    /** The entry that the caller read, or undefined for a new one. */
    readonly held: Readonly<Record<string, unknown>> | undefined;
    /** Every other column that the write sets, `updated_at` with the value of `time` included. */
    readonly columns: Readonly<Record<string, unknown>>;
    readonly time: HLCTimestamp;
    readonly personId: string;
    readonly anyAuthor: boolean;
  },
): Promise<Record<string, unknown>> {
  const { appId, table, key, held, columns, time, personId, anyAuthor } = entry;
  const schemaTable = sharedTableName(appId, table);
  const written = held
    ? qb
        .updateTable(schemaTable)
        .set({ ...columns, node_id: time.nodeId })
        .where((eb) => eb.and(key))
        .where("updated_at", "=", held["updated_at"])
        .$if(!anyAuthor, (update) => update.where(AUTHOR_COLUMN, "=", personId))
        .returningAll()
        .compile()
    : qb
        .insertInto(schemaTable)
        .values({ ...key, ...columns, node_id: time.nodeId, [AUTHOR_COLUMN]: personId })
        .onConflict((oc) => oc.columns(table.pkColumns as never[]).doNothing())
        .returningAll()
        .compile();
  const row = (await run(written)).rows[0];
  if (row === undefined) throw new ChangedSinceTheRead("The entry changed since the read");
  const source = appSource(appId, sharedTableStoredAs(table.name, table.in));
  for (const raise of buildWatermarkRaises(qb, source, [writtenStamp(time)])) await run(raise);
  return row;
}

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
    // First, because nobody can judge a write under a rule that this code does not know.
    const anyAuthor = mayWriteAnyEntry(table, entry.op, this.writer);
    const key = sharedEntryKey(entry, table);
    return withOccRetry(`shared.apply(${entry.op})`, async () => {
      await this.client.query("BEGIN");
      try {
        const outcome = await this.write(table, entry, key, conditions, anyAuthor);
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
    anyAuthor: boolean,
  ): Promise<AppSyncableApplyOutcome> {
    const { appId, op } = entry;
    const { personId } = this.writer;
    const schemaTable = sharedTableName(appId, table);
    const stored = storedRowOf(
      (await this.run(buildStoredRowRead(this.qb, schemaTable, key))).rows[0],
    );
    const held = stored.row;

    const values = sharedEntryValues(entry, key);
    const skipped = judgeSharedWrite(table, { op, key, values, conditions }, this.writer, stored);
    if (skipped !== null) return { changes: 0, skipped };

    const time = held
      ? this.clock.receive(deserializeHLC(held["updated_at"] as string))
      : this.clock.now();
    const columns = this.columnsOf(table, entry, key, serializeHLC(time), stored);

    await storeSharedEntry(this.qb, (compiled) => this.run(compiled), {
      appId,
      table,
      key,
      held,
      columns,
      time,
      personId,
      anyAuthor,
    });
    return { changes: 1 };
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
        : { ...sharedEntryValues(entry, key), updated_at: updatedAt };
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

/** Where the cloud stores a shared table. No personal table can have the name. */
export function sharedTableName(
  appId: string,
  table: Pick<AppSyncableTableInfo, "name" | "in">,
): string {
  return cloudAppTable(appId, sharedTableStoredAs(table.name, table.in));
}
