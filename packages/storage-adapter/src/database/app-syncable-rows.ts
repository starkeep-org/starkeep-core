/**
 * Turning app-syncable table rows into wire entries, and refusing the ones that
 * would be interpreted as "every row".
 *
 * ## Why this is shared rather than duplicated
 *
 * Both backends' appliers (`storage-sqlite`, `storage-aurora-dsql`) built the
 * wire entry themselves, in byte-identical copies, and both copies emitted a
 * tombstone with **no `where`**. On the receiving side that degrades the
 * statement to
 *
 * ```sql
 * UPDATE <table> SET deleted_at = ?, updated_at = ? WHERE updated_at < ?
 * ```
 *
 * — no key predicate, so one deleted row soft-deletes the peer's entire table,
 * and since the wiped rows take the tombstone's `updated_at` the wipe then syncs
 * back to the node that authored the delete. It lives here now because a rule
 * about row identity is not a per-dialect concern, and because two copies of it
 * is how it stayed wrong in both.
 *
 * The types are structural on purpose. `AppSyncableRowEntry` is declared in
 * `@starkeep/sync-engine`, which depends on this package — so naming it here
 * would close a cycle. Everything below needs only the fields it names.
 */

import {
  FIELD_HLCS_COLUMN,
  pgColumnType,
  serializeHLC,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import { sql, type CompiledQuery, type Kysely, type SqlBool } from "kysely";
import {
  appRowFields,
  arrivedFieldHlcs,
  recordFieldHlcs,
  travellingVersion,
  type AppRowTable,
  type AppRowVersion,
} from "./app-row-merge.js";

/** The part of an app-syncable wire entry these helpers read. */
export interface KeyedRowEntry {
  readonly timestamp: HLCTimestamp;
  readonly appId: string;
  readonly table: string;
  readonly op: "insert" | "update" | "delete";
  readonly row?: Record<string, unknown>;
  readonly where?: Record<string, unknown>;
  readonly fieldHlcs?: string;
}

/**
 * The `where` clause an update or delete must carry, or an exception.
 *
 * A keyless `UPDATE`/`DELETE` is never something a caller means: the API takes
 * `where` as a required argument, and the wire form derives it from the table's
 * primary key. An empty one is therefore always a bug upstream — a wire entry
 * built without a key, or an app posting `{"where": {}}` to
 * `/app-data/{table}` — and the cost of guessing wrong is the whole table.
 *
 * Throwing (rather than skipping) is deliberate. On the inbound sync path the
 * engine treats a failed apply as a break in that author's contiguous run, so
 * the watermark holds and the entry is offered again instead of being silently
 * dropped; on the HTTP path it surfaces to the caller. Both are better than a
 * statement that quietly matches everything.
 *
 * `pkColumns`, when the caller knows them, makes the check the *whole* key
 * rather than any key at all. A `where` naming `tenant` and not `id` on a
 * `(tenant, id)` table matches every row of that tenant — quieter than the
 * keyless case above and worse to diagnose, because the damage is bounded and
 * reads as a legitimate bulk delete. {@link keyedWhereFor} refuses to *produce*
 * such a `where`; this refuses to act on one that arrives anyway, which is the
 * same rule from the other end.
 */
export function requireKeyedWhere(
  entry: KeyedRowEntry,
  op: "update" | "delete",
  pkColumns: readonly string[] = [],
): Record<string, unknown> {
  const where = entry.where ?? {};
  if (Object.keys(where).length === 0) {
    throw new Error(
      `app-syncable ${op} for ${entry.appId}.${entry.table} carries no "where" — ` +
        `a keyless ${op} would match every row in the table and is refused`,
    );
  }
  const missing = pkColumns.filter((column) => where[column] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `app-syncable ${op} for ${entry.appId}.${entry.table} names only part of the ` +
        `primary key (missing ${missing.join(", ")}) — a partial key matches more ` +
        `rows than the one it came from and is refused`,
    );
  }
  return where;
}

/**
 * The primary-key `where` identifying one row, or null when the table has no
 * usable key for it.
 *
 * Null rather than a partial key: a `where` covering some of a composite key
 * matches more rows than the one it came from, which is the failure this module
 * exists to prevent, only quieter.
 */
export function keyedWhereFor(
  row: Record<string, unknown>,
  pkColumns: readonly string[],
): Record<string, unknown> | null {
  if (pkColumns.length === 0) return null;
  const where: Record<string, unknown> = {};
  for (const column of pkColumns) {
    const value = row[column];
    if (value === undefined) return null;
    where[column] = value;
  }
  return where;
}

/**
 * A stored row as the entry the peer will apply.
 *
 * Live rows go out as `op: "insert"` — an upsert — because the receiver may not
 * have the row yet and `op: "update"` only touches rows that already exist,
 * which would silently drop every new row during a first sync.
 *
 * Tombstones ride the soft-delete path and carry the primary key in `where`.
 * A table with no primary key (or a row missing part of one) cannot name the row
 * it is retracting, so it emits nothing at all and says so: propagating a
 * keyless tombstone is what wiped the peer's table, and propagating a partial
 * one would wipe part of it.
 *
 * The HLCs of the fields go beside the row: a peer without the column would
 * refuse a row that names it. `info` says which fields the table gained later:
 * one that nobody has set stays out of the row (see {@link travellingVersion}).
 */
export function rowToWireEntry(
  appId: string,
  table: string,
  storedRow: Record<string, unknown>,
  pkColumns: readonly string[],
  deserializeTimestamp: (serialized: string) => HLCTimestamp,
  info?: AppRowTable,
): KeyedRowEntry | null {
  const { [FIELD_HLCS_COLUMN]: storedHlcs, ...whole } = storedRow;
  const updatedAt = whole["updated_at"] as string;
  const { row, fieldHlcs: hlcs } = travellingVersion(
    { row: whole, updatedAt, fieldHlcs: storedHlcs },
    info,
    `${appId}.${table}`,
  );
  const deletedAt = row["deleted_at"] as string | null | undefined;
  const timestamp = deserializeTimestamp(updatedAt);
  const beside = hlcs === null ? {} : { fieldHlcs: hlcs };

  if (!deletedAt) {
    return { timestamp, appId, table, op: "insert", row, ...beside };
  }

  const where = keyedWhereFor(row, pkColumns);
  if (!where) {
    console.warn(
      `[app-syncable] cannot propagate a tombstone for ${appId}.${table}: ` +
        `the table declares no usable primary key, so the retraction has no way ` +
        `to name its row. The deletion stays local.`,
    );
    return null;
  }
  return { timestamp, appId, table, op: "delete", row, where, ...beside };
}

/**
 * The entry without a value of `FIELD_HLCS_COLUMN` inside its row. The value
 * travels beside the row, and a table may lack the column.
 */
export function withoutHiddenColumn<E extends KeyedRowEntry>(entry: E): E {
  if (entry.row === undefined || !(FIELD_HLCS_COLUMN in entry.row)) return entry;
  const { [FIELD_HLCS_COLUMN]: _hidden, ...row } = entry.row;
  return { ...entry, row };
}

/**
 * A peer sent a value for a field that this store's table lacks, because the
 * app here is older. The row waits: sync offers it again, and it lands once an
 * update of the app has added the field.
 */
export class MissingFieldError extends Error {
  override readonly name = "MissingFieldError";
  constructor(
    readonly appId: string,
    readonly table: string,
    readonly field: string,
  ) {
    super(
      `the table "${table}" of ${appId} has no field "${field}" here, ` +
        `so the row waits for an update of the app`,
    );
  }
}

/**
 * A peer's entry without the empty values for fields that are not among
 * `columns`, the columns of the table here. A value for such a field has no
 * place, and dropping it would lose it, so the function throws.
 */
export function withoutUnknownFields<E extends KeyedRowEntry>(
  entry: E,
  columns: readonly string[],
): E {
  const { appId, table, row = {} } = entry;
  const unknown = Object.keys(row).filter((field) => !columns.includes(field));
  if (unknown.length === 0) return entry;
  const field = unknown.find((name) => (row[name] ?? null) !== null);
  if (field !== undefined) throw new MissingFieldError(appId, table, field);
  const known = Object.entries(row).filter(([name]) => !unknown.includes(name));
  return { ...entry, row: Object.fromEntries(known) };
}

/**
 * What a write stores in `FIELD_HLCS_COLUMN`, for a table that has the column.
 *
 * An arriving row brings its own value, and `columns` names the table's columns
 * where the caller knows them. An app's own write records its change
 * time for the fields that it names, and needs `stored`, which
 * {@link buildStoredRowRead} read before the write. `deleted_at` changes with a
 * delete and with an insert that starts or restores a row. A null in it over a
 * live row, from any insert or from a patch of the whole row that the app read,
 * says nothing about a deletion that the app did not know.
 */
export function fieldHlcsToStore(
  entry: KeyedRowEntry,
  table: AppRowTable,
  write: {
    readonly own: boolean;
    readonly stored?: StoredRow | undefined;
    readonly columns?: readonly string[] | undefined;
  },
): string | null {
  const updatedAt = (entry.row?.["updated_at"] as string) ?? serializeHLC(entry.timestamp);
  const name = `${entry.appId}.${entry.table}`;
  const row = entry.row ?? {};
  if (!write.own) {
    const arrived = { row, updatedAt, fieldHlcs: entry.fieldHlcs };
    return arrivedFieldHlcs(arrived, table, name, write.columns);
  }
  const held = write.stored?.row;
  const overLiveRow = held !== undefined && held["deleted_at"] === null;
  const staysLive = (field: string) =>
    overLiveRow && field.toLowerCase() === "deleted_at" && row[field] === null;
  const named =
    entry.op === "delete" ? ["deleted_at"] : Object.keys(row).filter((field) => !staysLive(field));
  // SQLite writes the column `title` for the name `Title` too.
  const written = new Set(named.map((field) => field.toLowerCase()));
  const fields = appRowFields(table, write.stored?.columns);
  return recordFieldHlcs({
    fields,
    named: fields.filter((field) => written.has(field.toLowerCase())),
    held:
      held === undefined
        ? null
        : {
            updatedAt: String(held["updated_at"] ?? ""),
            fieldHlcs: held[FIELD_HLCS_COLUMN],
            row: held,
          },
    updatedAt,
    table: name,
    added: table.added,
  });
}

/** A row that a peer sent, ready to meet the stored one. */
export interface ArrivingRow {
  /** The row's whole primary key. */
  readonly key: Record<string, unknown>;
  readonly version: AppRowVersion;
}

/**
 * The version of its row that an entry from a peer carries, or null for an
 * entry that does not carry the whole row. A peer sends whole rows, deleted
 * ones included (see {@link rowToWireEntry}).
 */
export function arrivingRowOf(
  entry: KeyedRowEntry,
  pkColumns: readonly string[],
): ArrivingRow | null {
  if (entry.op === "update" || entry.row === undefined) return null;
  const key = keyedWhereFor(entry.row, pkColumns);
  if (key === null) return null;
  const updatedAt = (entry.row["updated_at"] as string) ?? serializeHLC(entry.timestamp);
  const row =
    entry.op === "delete"
      ? { ...entry.row, deleted_at: entry.row["deleted_at"] ?? updatedAt }
      : entry.row;
  return { key, version: { row, updatedAt, fieldHlcs: entry.fieldHlcs } };
}

/** A stored row as a version to merge. */
export function storedVersionOf(row: Record<string, unknown>): AppRowVersion {
  return { row, updatedAt: String(row["updated_at"]), fieldHlcs: row[FIELD_HLCS_COLUMN] };
}

/** Why an app's own write changed nothing. Mirrors `AppSyncableSkipReason`. */
export type RowSkipReason = "live" | "deleted" | "missing" | "stale" | "superseded";

/** The conditions an app's own write carried. Mirrors `AppSyncableWriteConditions`. */
export interface RowWriteConditions {
  readonly ifAbsent?: boolean;
  readonly ifUpdatedAt?: string;
}

/**
 * An `ifAbsent` insert needs the whole primary key in its row: without a key
 * there is nothing for a row to be absent by.
 */
export function requireInsertKey(entry: KeyedRowEntry, pkColumns: readonly string[]): void {
  if (keyedWhereFor(entry.row ?? {}, pkColumns) === null) {
    throw new Error(
      `ifAbsent insert for ${entry.appId}.${entry.table} needs the table's whole primary key in the row`,
    );
  }
}

/**
 * The key {@link buildRowProbe} reads by: the primary key from an insert's row
 * or from an update's or delete's `where`, else the `where` as the caller gave
 * it.
 */
export function probeKeyFor(
  entry: KeyedRowEntry,
  pkColumns: readonly string[],
): Record<string, unknown> {
  const source = entry.op === "insert" ? (entry.row ?? {}) : (entry.where ?? {});
  return keyedWhereFor(source, pkColumns) ?? entry.where ?? {};
}

/**
 * The read of a row's tombstone and stamp, by its full key, tombstones
 * included. It explains a write that changed nothing.
 *
 * On DSQL it runs inside the write's transaction, so the answer describes the
 * state the write saw.
 */
export function buildRowProbe(
  k: Kysely<Record<string, Record<string, unknown>>>,
  table: string,
  where: Record<string, unknown>,
): CompiledQuery {
  let query = k.selectFrom(table).select(["deleted_at", "updated_at"]);
  for (const [column, value] of Object.entries(where)) {
    query = query.where(column, "=", value);
  }
  return query.limit(1).compile();
}

/** What a table holds under a key before an app's own write. */
export interface StoredRow {
  /** Every column of the table, also one that the app declares no longer. */
  readonly columns: readonly string[];
  /** The stored row, deleted or not, or undefined when no row has the key. */
  readonly row: Record<string, unknown> | undefined;
}

/**
 * The read before an app's own write to a table with the HLC of each field, by
 * the row's full key. The left join answers one row also when no row has the
 * key, so {@link storedRowOf} learns the table's columns in every case. An
 * upgrade can change the table at any time, so nobody keeps the names.
 */
export function buildStoredRowRead(
  k: Kysely<Record<string, Record<string, unknown>>>,
  table: string,
  key: Record<string, unknown>,
): CompiledQuery {
  return k
    .selectFrom(sql<Record<string, unknown>>`(select 1)`.as("one"))
    .leftJoin(table, (join) =>
      Object.entries(key).reduce(
        (on, [column, value]) => on.on(`${table}.${column}`, "=", value as never),
        join,
      ),
    )
    .selectAll(table)
    .compile();
}

/** The answer of {@link buildStoredRowRead}. Every stored row has an `updated_at`. */
export function storedRowOf(answer: Record<string, unknown> | undefined): StoredRow {
  const row = answer?.["updated_at"] == null ? undefined : answer;
  return { columns: Object.keys(answer ?? {}), row };
}

/**
 * Stored rows by {@link storedRowKey}, read before a peer's rows land. `null`
 * says that no row had the key; a key that is missing here was not read. A row
 * has every column of its table, with the values that {@link buildStoredRowsRead}
 * reads, `true` for a later field that has a value, and undefined in the others,
 * whose values the store did not read.
 */
export type StoredAppRows = ReadonlyMap<string, Record<string, unknown> | null>;

/** The name of one row in {@link StoredAppRows}. The stores return some numbers as text. */
export function storedRowKey(
  appId: string,
  table: string,
  pkColumns: readonly string[],
  row: Record<string, unknown>,
): string {
  return JSON.stringify([appId, table, ...pkColumns.map((column) => String(row[column]))]);
}

/** The name of a row's size in {@link rowBytes}. */
export const ROW_BYTES = "_starkeep_row_bytes";

/**
 * The bytes of a row's JSON, under {@link ROW_BYTES}. The values stay in the
 * store. The size takes the row whole, because a table and its registry entry
 * can name different columns while an update of the app adds a field. Only the
 * cloud measures, because only its function has so little memory.
 */
export function rowBytes(table: string) {
  const json = sql`row_to_json(${sql.table(table)}.*)::text`;
  return sql<number>`octet_length(${json})`.as(ROW_BYTES);
}

/**
 * The most keys whose read has a condition on every key column. With 1,000 keys
 * those conditions cost Aurora DSQL 20 times as much as one on the first column.
 */
export const KEYS_WITH_EVERY_CONDITION = 100;

/**
 * The read of every stored row with one of `keys`, each a whole primary key:
 * the key and `read`. Without `read`, it brings what decides a merge: the
 * `updated_at`, the HLCs, and of each field in `added` whether it is empty (see
 * {@link AppRowTable.added}). The app's values stay in the store unless `read`
 * is `"all"`, because a stored row can be far larger than the arriving one, and
 * the function holds all rows of an exchange at once. Only the cloud uses this,
 * because SQLite has no arrays.
 *
 * Keys of several columns come as one array for each column. For a list of
 * 1,000 tuples, Aurora DSQL reads the member's whole table. The table stands in
 * the statement as a table and never in raw text, because the owner scope only
 * sees tables there. Two spellings of one key bring its row twice.
 *
 * With `measured`, each row also has its size ({@link rowBytes}).
 */
export function buildStoredRowsRead(
  k: Kysely<Record<string, Record<string, unknown>>>,
  table: string,
  { pkColumns, columns, added = [] }: AppRowTable,
  keys: readonly Record<string, unknown>[],
  read?: readonly string[] | "all",
  measured = false,
): CompiledQuery {
  const from = k.selectFrom(table);
  // The join has a second column of each key column's name.
  const several = pkColumns.length > 1;
  const named = (name: string) => (several ? `${table}.${name}` : name);
  let query =
    read !== "all"
      ? from.select([...pkColumns, ...(read ?? ["updated_at", FIELD_HLCS_COLUMN])].map(named))
      : several
        ? from.selectAll(table)
        : from.selectAll();
  if (!read) {
    query = query.select(
      added.map((name) => sql<boolean>`${sql.ref(named(name))} is null`.as(name)),
    );
  }
  if (measured) query = query.select(rowBytes(table));
  const first = pkColumns[0]!;
  if (!several) {
    return query.where(first, "in", [...new Set(keys.map((key) => key[first]))]).compile();
  }
  const array = (name: string, values: unknown[]) => {
    const column = columns.find((c) => c.name === name);
    if (!column) throw new Error(`the key column "${name}" of ${table} has no type`);
    return sql`${values}::${sql.raw(pgColumnType(column.type))}[]`;
  };
  // JSON keeps the text "null" apart from a missing value, which matches no row.
  const wanted = [
    ...new Map(keys.map((key) => [JSON.stringify(pkColumns.map((c) => key[c])), key])).values(),
  ];
  const arrays = pkColumns.map((name) =>
    array(
      name,
      wanted.map((key) => key[name]),
    ),
  );
  const matches = pkColumns.map(
    (name) => sql`${sql.ref(`wanted.${name}`)} = ${sql.ref(`${table}.${name}`)}`,
  );
  const alias = sql`"wanted"(${sql.join(pkColumns.map((name) => sql.ref(name)))})`;
  // The join alone would read the member's whole table, and the first column
  // alone every row that shares its value, such as a whole album for one photo.
  const limited = wanted.length <= KEYS_WITH_EVERY_CONDITION ? pkColumns : [first];
  const conditions = limited.map((name) => {
    const values = array(name, [...new Set(wanted.map((key) => key[name]))]);
    return sql`${sql.ref(`${table}.${name}`)} = any(${values})`;
  });
  return query
    .innerJoin(sql`unnest(${sql.join(arrays)})`.as<"wanted">(alias), (join) =>
      join.on(sql<SqlBool>`${sql.join(matches, sql` and `)}`),
    )
    .where(sql<SqlBool>`${sql.join(conditions, sql` and `)}`)
    .compile();
}

/**
 * The reason a write changed nothing, from the probe's row and the write's
 * conditions.
 *
 * A plain insert comes first. It upserts, and it revives a tombstone it
 * outranks, so it changes nothing only when a newer stamp holds the key: it
 * lost LWW, whether that stamp is a live row's or a deletion's.
 *
 * Deleted wins over the rest: a row deleted since the caller read it is gone,
 * and a compare-and-set against it has nothing left to compare.
 *
 * A live row leaves three causes, and the conditions tell them apart:
 *
 * - `live`: an `ifAbsent` insert found the key held.
 * - `stale`: the row's stamp no longer equals `ifUpdatedAt`.
 * - `superseded`: the row carries a stamp at or above the write's own, so LWW
 *   refused the write. A write with no condition can lose only this way, and so
 *   can a compare-and-set whose stamp still matched.
 */
export function classifySkippedWrite(
  op: "insert" | "update" | "delete",
  probe: { readonly deleted_at?: unknown; readonly updated_at?: unknown } | undefined,
  conditions: RowWriteConditions = {},
): RowSkipReason {
  if (probe === undefined) return "missing";
  if (op === "insert" && !conditions.ifAbsent) return "superseded";
  if (probe.deleted_at !== null && probe.deleted_at !== undefined) return "deleted";
  if (op === "insert") return "live";
  if (conditions.ifUpdatedAt !== undefined && probe.updated_at !== conditions.ifUpdatedAt) {
    return "stale";
  }
  return "superseded";
}
