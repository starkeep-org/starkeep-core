/** Stores one shared entry in the cloud, in the transaction that the caller has open. */
import {
  AUTHOR_COLUMN,
  cloudAppTable,
  sharedTableStoredAs,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import type { AppSyncableTableInfo } from "@starkeep/common-data-api";
import type { CompiledQuery } from "kysely";
import type { PostgresCompiler } from "../query-builder.js";
import { appSource, buildWatermarkRaises, writtenStamp } from "../node-watermarks.js";

/** Where the cloud stores a shared table. No personal table can have the name. */
export function sharedTableName(
  appId: string,
  table: Pick<AppSyncableTableInfo, "name" | "in">,
): string {
  return cloudAppTable(appId, sharedTableStoredAs(table.name, table.in));
}

/**
 * The entry changed between the read and the write. The code makes
 * `withOccRetry` run the block again, as for a conflict at `COMMIT`.
 */
export class ChangedSinceTheRead extends Error {
  readonly code = "OC000";
}

/** Sends one statement of the open transaction. */
export type RunCompiled = (
  compiled: CompiledQuery,
) => Promise<{ readonly rows: Record<string, unknown>[] }>;

/** One entry as a judged change leaves it. */
export interface EntryToStore {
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
}

/**
 * Write one entry inside the caller's transaction, on the condition that it is
 * still the one that the caller read, and raise the marks of its table. Answers
 * the entry as the table now holds it.
 */
export async function storeSharedEntry(
  qb: PostgresCompiler,
  run: RunCompiled,
  entry: EntryToStore,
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
