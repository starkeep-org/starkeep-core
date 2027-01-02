/**
 * Stores one change of a shared entry with everything that belongs to it
 * (STA-679). The app sends one change, and the cloud finishes the action:
 *
 * - An entry whose table has `numberedBy` gets the next number of its group.
 * - An entry that belongs to a deleted one is refused.
 * - The deletion of an entry deletes the entries that belong to it.
 * - The deletion of an entry whose table has `holdsFiles` removes its file.
 *
 * All of it lands in the caller's transaction, so nobody sees half of an action.
 * `specs/shared-copy/OneAction.tla` models the rules and the order of the steps.
 */
import {
  FIELD_HLCS_COLUMN,
  NUMBER_INDEX_SUFFIX,
  deserializeHLC,
  pgColumnType,
  serializeHLC,
  sharedTableStoredAs,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import type { AppSyncableTableInfo } from "@starkeep/common-data-api";
import {
  ParentDeleted,
  buildStoredRowsRead,
  fieldHlcsToStore,
  fieldHlcsWith,
  storedRowKey,
} from "@starkeep/storage-adapter";
import { sql, type SqlBool } from "kysely";
import type { PostgresCompiler } from "../query-builder.js";
import { appSource, buildWatermarkRaises, writtenStamp } from "../node-watermarks.js";
import {
  ChangedSinceTheRead,
  sharedTableName,
  storeSharedEntry,
  type EntryToStore,
  type RunCompiled,
} from "./store-entry.js";
import { removedNow, sharedFilesTable } from "./shared-files.js";

type Row = Record<string, unknown>;

/**
 * How many entries one transaction deletes beside the one that the person names.
 * DSQL changes at most 10 MB in a transaction, which leaves 40,000 bytes for each of
 * them: up to 16 KiB of values, the time of each field, and an entry in each index.
 */
export const PARTS_AT_ONCE = 250;

/** What one transaction stored. */
export interface StoredAction {
  /**
   * The entry as the table now holds it. It is null when the entry has more parts
   * than one transaction takes: this one deleted some of them and left the entry as
   * it is. The caller commits, and judges and stores the same change again.
   */
  readonly entry: Row | null;
  /** The files that went along. The caller deletes their bytes after the commit. */
  readonly files: readonly string[];
}

/** Store the change with everything that belongs to it. */
export async function storeWholeAction(
  qb: PostgresCompiler,
  run: RunCompiled,
  change: EntryToStore,
  around: {
    /** Every shared table of the app that holds entries of the same kind of set. */
    readonly tables: readonly AppSyncableTableInfo[];
    /** The clock of the set. */
    readonly clock: HLCClock;
  },
): Promise<StoredAction> {
  const { appId, table, held, key } = change;
  const after = { ...held, ...key, ...change.columns };
  if ((after["deleted_at"] ?? null) !== null) {
    // Also for an entry that arrives deleted. Its parts can arrive before it.
    const parts = await findParts(qb, run, change, around.tables);
    if (parts.length > PARTS_AT_ONCE) {
      const some = parts.slice(0, PARTS_AT_ONCE);
      await deleteParts(qb, run, appId, some, around.clock);
      return { entry: null, files: await removeFiles(qb, run, appId, some) };
    }
    const entry = await storeSharedEntry(qb, run, change);
    await deleteParts(qb, run, appId, parts, around.clock);
    const files = await removeFiles(qb, run, appId, [{ table, key }, ...parts]);
    return { entry, files };
  }
  for (const link of table.belongsTo ?? []) {
    const parent = around.tables.find(({ name }) => name === link.table);
    const id = after[link.field] ?? null;
    if (parent && id !== null) await requireParent(qb, run, appId, parent, id);
  }
  const field = table.numberedBy;
  if (field === undefined || (held?.[field] ?? null) !== null) {
    return { entry: await storeSharedEntry(qb, run, change), files: [] };
  }
  const columns = {
    ...change.columns,
    [field]: (await highestNumber(qb, run, sharedTableName(appId, table), field)) + 1,
    [FIELD_HLCS_COLUMN]: fieldHlcsWith(
      change.columns[FIELD_HLCS_COLUMN],
      field,
      serializeHLC(change.time),
      `${appId}.${table.name}`,
    ),
  };
  try {
    return { entry: await storeSharedEntry(qb, run, { ...change, columns }), files: [] };
  } catch (error) {
    if (!isTakenNumber(error)) throw error;
    throw new ChangedSinceTheRead("Another entry got the number");
  }
}

/**
 * Refuse an entry that belongs to a deleted one. An entry that is not there counts
 * as one that another browser still has to send.
 *
 * `FOR UPDATE` makes this write meet a deletion of the same entry at `COMMIT`. A
 * plain read would let both land, and the deletion would miss the new part.
 */
async function requireParent(
  qb: PostgresCompiler,
  run: RunCompiled,
  appId: string,
  parent: AppSyncableTableInfo,
  id: unknown,
): Promise<void> {
  const { rows } = await run(
    qb
      .selectFrom(sharedTableName(appId, parent))
      .select("deleted_at")
      .where(parent.pkColumns[0]!, "=", id)
      .forUpdate()
      .compile(),
  );
  if (rows[0] && rows[0]["deleted_at"] !== null) throw new ParentDeleted();
}

/** The highest number of the set. A deleted entry keeps its number, so nobody gets it again. */
async function highestNumber(
  qb: PostgresCompiler,
  run: RunCompiled,
  table: string,
  field: string,
): Promise<number> {
  const { rows } = await run(
    qb
      .selectFrom(table)
      .select(field)
      .where(field, "is not", null)
      .orderBy(field, "desc")
      .limit(1)
      .compile(),
  );
  return Number(rows[0]?.[field] ?? 0);
}

/** Whether the unique index of the numbers refused the write. */
function isTakenNumber(error: unknown): boolean {
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  return (
    code === "23505" && typeof constraint === "string" && constraint.endsWith(NUMBER_INDEX_SUFFIX)
  );
}

/** An entry that goes with the one to which it belongs. */
interface Part {
  readonly table: AppSyncableTableInfo;
  /** Its whole primary key, without the set. */
  readonly key: Row;
}

/**
 * What belongs to the entry and is not deleted, or more than {@link PARTS_AT_ONCE}
 * of it. Each question asks for keys alone, which the index of its link holds
 * (`indexLinks` of the installer). Aurora DSQL answers a question for whole entries
 * with a read of every entry of the set, unless the set is large.
 */
async function findParts(
  qb: PostgresCompiler,
  run: RunCompiled,
  { appId, table: { name, pkColumns }, key }: EntryToStore,
  tables: readonly AppSyncableTableInfo[],
): Promise<Part[]> {
  const id = key[pkColumns[0]!];
  const parts: Part[] = [];
  for (const table of tables) {
    const room = PARTS_AT_ONCE + 1 - parts.length;
    if (room <= 0) break;
    // One entry can name the other one in two fields, and it counts once. So each
    // question has the whole room, or the limit would cut off an entry that no
    // question has found.
    const found = new Map<string, Part>();
    for (const link of table.belongsTo ?? []) {
      if (link.table !== name) continue;
      const { rows } = await run(
        qb
          .selectFrom(sharedTableName(appId, table))
          .select([...table.pkColumns])
          .where(link.field, "=", id)
          .where("deleted_at", "is", null)
          .limit(room)
          .compile(),
      );
      for (const row of rows) {
        found.set(storedRowKey(appId, table.name, table.pkColumns, row), { table, key: row });
      }
    }
    parts.push(...found.values());
  }
  return parts;
}

/**
 * Mark the files of these deleted entries as removed, whoever added them, and
 * answer the IDs of those that were not removed before. Nobody gets a link to them
 * from the commit on. Everybody who can write in a group may remove its files.
 */
async function removeFiles(
  qb: PostgresCompiler,
  run: RunCompiled,
  appId: string,
  deleted: readonly Part[],
): Promise<string[]> {
  const ids = deleted
    .filter(({ table }) => table.holdsFiles === true)
    .map(({ table, key }) => String(key[table.pkColumns[0]!]));
  if (ids.length === 0) return [];
  const { rows } = await run(
    qb
      .updateTable(sharedFilesTable(appId))
      .set(removedNow)
      .where("id", "in", ids)
      .where("removed_at", "is", null)
      .returning("id")
      .compile(),
  );
  return rows.map((row) => String(row["id"]));
}

/**
 * Delete these entries, whoever added them. Each one gets a time of its own,
 * because a browser reads the news in the order of these times and continues
 * after the last one that it got.
 */
async function deleteParts(
  qb: PostgresCompiler,
  run: RunCompiled,
  appId: string,
  parts: readonly Part[],
  clock: HLCClock,
): Promise<void> {
  for (const table of new Set(parts.map((part) => part.table))) {
    const name = sharedTableName(appId, table);
    const wanted = parts.filter((part) => part.table === table).map(({ key }) => key);
    const { rows } = await run(buildStoredRowsRead(qb, name, table, wanted, "all"));
    // Both reads belong to one transaction, which the database answers from one moment.
    if (rows.length !== wanted.length) {
      throw new Error(`two reads of ${name} in one transaction differ`);
    }
    const gone = rows.map((row) => {
      const time = clock.receive(deserializeHLC(String(row["updated_at"])));
      const at = serializeHLC(time);
      const entry = { timestamp: time, appId, table: table.name, op: "delete" } as const;
      const hlcs = fieldHlcsToStore(
        { ...entry, where: {}, row: { deleted_at: at, updated_at: at } },
        table,
        { own: true, stored: { columns: Object.keys(row), row } },
      );
      return { row, time, at, hlcs };
    });
    const keys = table.pkColumns.map((column) => {
      const { type } = table.columns.find((c) => c.name === column)!;
      const values = gone.map(({ row }) => row[column]);
      return { column, array: sql`${values}::${sql.raw(pgColumnType(type))}[]` };
    });
    const arrays = [
      ...keys.map(({ array }) => array),
      sql`${gone.map(({ at }) => at)}::text[]`,
      sql`${gone.map(({ hlcs }) => hlcs)}::text[]`,
    ];
    const names = [...keys.map((_, i) => `key_${i}`), "at", "hlcs"];
    const alias = sql`"gone"(${sql.join(names.map((n) => sql.ref(n)))})`;
    // The list beside the join keeps DSQL from reading every entry of the set.
    const matches = [
      sql`${sql.ref(`${name}.${keys[0]!.column}`)} = any(${keys[0]!.array})`,
      ...keys.map(
        ({ column }, i) => sql`${sql.ref(`${name}.${column}`)} = ${sql.ref(`gone.key_${i}`)}`,
      ),
    ];
    await run(
      qb
        .updateTable(name)
        .from(sql`unnest(${sql.join(arrays)})`.as<"gone">(alias))
        .set({
          deleted_at: sql.ref("gone.at"),
          updated_at: sql.ref("gone.at"),
          node_id: gone[0]!.time.nodeId,
          [FIELD_HLCS_COLUMN]: sql.ref("gone.hlcs"),
        })
        .where(sql<SqlBool>`${sql.join(matches, sql` and `)}`)
        .compile(),
    );
    const source = appSource(appId, sharedTableStoredAs(table.name, table.in));
    const stamps = gone.map(({ time }) => writtenStamp(time));
    for (const raise of buildWatermarkRaises(qb, source, stamps)) await run(raise);
  }
}
