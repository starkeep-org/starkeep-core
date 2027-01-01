/**
 * Reads and writes of the copy of an app's shared entries on a computer
 * (STA-463). A write judges by the same function as the cloud, and stores the
 * new values and which of them wait for the cloud's answer in one statement.
 */
import {
  AUTHOR_COLUMN,
  COPY_SET_COLUMN,
  COPY_WAITING_COLUMN,
  FIELD_HLCS_COLUMN,
  GROUP_COLUMN,
  deserializeHLC,
  serializeHLC,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import type {
  AppSyncableApplier,
  AppSyncableApplyOutcome,
  AppSyncableRowEntry,
  AppSyncableWriteConditions,
} from "@starkeep/common-data-api";
import {
  buildStoredRowRead,
  fieldHlcsToStore,
  hlcOfEachField,
  judgeSharedWrite,
  sharedEntryKey,
  sharedEntryValues,
  storedRowOf,
  type ParsedQuery,
  type ParsedQueryResult,
  type RawDatabase,
  type StoredRow,
} from "@starkeep/storage-adapter";
import { compiler as qb } from "../query-builder.js";
import { booleanColumnNames, fromSqliteRows } from "../row-values.js";
import { runSqliteAppQuery } from "./apply.js";
import {
  copiedTables,
  readCopiedGroups,
  readSharedCopy,
  run,
  runAll,
  sharedCopyAccess,
  sharedCopyTableName,
  whole,
  type SharedCopy,
  type SharedCopyAccess,
} from "./shared-copy.js";

/** The changes of one entry for which no answer of the cloud has arrived. */
export interface WaitingChanges {
  /** Whether the entry is new here, and the cloud has not answered yet. */
  readonly added: boolean;
  /** The serialized HLC of each changed field. */
  readonly fields: ReadonlyMap<string, string>;
}

export const NOTHING_WAITS: WaitingChanges = { added: false, fields: new Map() };

export function readWaiting(value: unknown): WaitingChanges {
  if (typeof value !== "string") return NOTHING_WAITS;
  const { added, fields } = JSON.parse(value) as {
    added: boolean;
    fields: Record<string, string>;
  };
  return { added, fields: new Map(Object.entries(fields)) };
}

export function writeWaiting({ added, fields }: WaitingChanges): string | null {
  if (fields.size === 0) return null;
  return JSON.stringify({ added, fields: Object.fromEntries(fields) });
}

/** An entry of the copy, without the columns that the copy alone has. */
export interface HeldEntry extends StoredRow {
  readonly waiting: WaitingChanges;
}

export function readHeldEntry(
  db: RawDatabase,
  table: string,
  setId: string,
  key: Readonly<Record<string, unknown>>,
): HeldEntry {
  const read = buildStoredRowRead(qb, table, { [COPY_SET_COLUMN]: setId, ...key });
  const { row, columns } = storedRowOf(runAll(db, read)[0]);
  const names = columns.filter((name) => name !== COPY_SET_COLUMN && name !== COPY_WAITING_COLUMN);
  if (row === undefined) return { row, columns: names, waiting: NOTHING_WAITS };
  const { [COPY_SET_COLUMN]: _set, [COPY_WAITING_COLUMN]: waiting, ...rest } = row;
  return { row: rest, columns: names, waiting: readWaiting(waiting) };
}

/** Store columns of one entry in one statement. A new entry names all that it needs. */
export function storeHeldEntry(
  db: RawDatabase,
  table: string,
  setId: string,
  key: Readonly<Record<string, unknown>>,
  isNew: boolean,
  columns: Readonly<Record<string, unknown>>,
): void {
  const whole = { [COPY_SET_COLUMN]: setId, ...key };
  run(
    db,
    isNew
      ? qb
          .insertInto(table)
          .values({ ...whole, ...columns })
          .compile()
      : qb
          .updateTable(table)
          .set(columns)
          .where((eb) => eb.and(whole))
          .compile(),
  );
}

/** The copy of a table is closed to the person. `access` says why. */
export class SharedCopyClosedError extends Error {
  constructor(
    readonly access: Exclude<SharedCopyAccess, "open">,
    table: string,
  ) {
    super(`The copy of the shared table "${table}" is closed: ${access}`);
    this.name = "SharedCopyClosedError";
  }
}

/**
 * The four functions of an app on the copy. Each one first asks whether the copy
 * is open for the person, in the same turn as its statements, so that none lands
 * on a copy that a sync has just removed.
 */
export class SqliteSharedEntryApplier implements AppSyncableApplier {
  constructor(
    private readonly db: RawDatabase,
    private readonly setId: string,
    /** The signed-in person, or null, for whom every copy is closed. */
    private readonly writer: { readonly personId: string | null },
    /** A clock for shared entries alone, because their times come from other people. */
    private readonly clock: HLCClock,
  ) {}

  /**
   * One write of the person. It takes a time after the entry's last change, so a
   * computer with a slow clock loses to no change that the person has seen. When
   * another process changes the entry between the read and the write, SQLite
   * refuses the write, and that process's waiting change stays.
   */
  apply(
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions = {},
  ): AppSyncableApplyOutcome {
    return whole(this.db, () => this.write(entry, conditions));
  }

  private write(
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions,
  ): AppSyncableApplyOutcome {
    const { personId, mayDeleteAny } = this.openCopy(entry.appId, entry.table);
    const table = copiedTables(this.db, entry.appId).find(({ name }) => name === entry.table)!;
    const key = sharedEntryKey(entry, table);
    const values = sharedEntryValues(entry, key);
    // SQLite takes `Title` for `title`, and the cloud does not.
    const unknown = Object.keys(values).find((n) => !table.columns.some((c) => c.name === n));
    if (unknown !== undefined) throw new Error(`"${unknown}" is not a column of "${table.name}"`);

    const name = sharedCopyTableName(entry.appId, table.name);
    const stored = readHeldEntry(this.db, name, this.setId, key);
    const held = stored.row;
    const { op } = entry;
    const skipped = judgeSharedWrite(
      table,
      { op, key, values, conditions },
      { personId, mayWrite: this.mayWrite(entry.appId, personId), mayDeleteAny },
      stored,
    );
    if (skipped !== null) return { changes: 0, skipped };

    const time = held
      ? this.clock.receive(deserializeHLC(held["updated_at"] as string))
      : this.clock.now();
    const updatedAt = serializeHLC(time);
    const row =
      op === "delete"
        ? { deleted_at: updatedAt, updated_at: updatedAt }
        : { ...values, updated_at: updatedAt };
    const hlcs = fieldHlcsToStore({ ...entry, row }, table, { own: true, stored });
    // No other write has this time, so it marks the fields of this one.
    const changed = [
      ...hlcOfEachField({ row: { ...held, ...row }, updatedAt, fieldHlcs: hlcs }, table, name),
    ].filter(([, at]) => at === updatedAt);
    storeHeldEntry(this.db, name, this.setId, key, !held, {
      ...row,
      ...(held ? {} : { [AUTHOR_COLUMN]: personId }),
      node_id: time.nodeId,
      [FIELD_HLCS_COLUMN]: hlcs,
      [COPY_WAITING_COLUMN]: writeWaiting({
        added: held ? stored.waiting.added : true,
        fields: new Map([...stored.waiting.fields, ...changed]),
      }),
    });
    return { changes: 1 };
  }

  async runQuery(appId: string, table: string, query: ParsedQuery): Promise<ParsedQueryResult> {
    this.openCopy(appId, table);
    const tables = copiedTables(this.db, appId);
    const result = await runSqliteAppQuery(
      this.db,
      {
        physicalName: (name) => sharedCopyTableName(appId, name),
        columnsOf: (name) => tables.find((t) => t.name === name)?.columns,
      },
      table,
      query,
      // All sets of a table stand in one table of the copy.
      { serverWhere: [{ column: COPY_SET_COLUMN, predicate: { op: "eq", value: this.setId } }] },
    );
    if (result.mode !== "rows") return result;
    const rows = result.rows.map(
      ({ [COPY_SET_COLUMN]: _set, [COPY_WAITING_COLUMN]: _waiting, ...row }) => row,
    );
    return { ...result, rows };
  }

  /**
   * By the right of the cloud's last answer. Every user of the app writes in the
   * set of all, and a set outside the list has no copy soon.
   */
  private mayWrite(appId: string, personId: string): boolean {
    const group = readCopiedGroups(this.db, { appId, personId })?.find((g) => g.id === this.setId);
    return group?.can !== "read";
  }

  private openCopy(appId: string, table: string): SharedCopy {
    const owner = { appId, setId: this.setId, personId: this.writer.personId };
    const access = sharedCopyAccess(this.db, owner, table);
    if (access !== "open") throw new SharedCopyClosedError(access, table);
    return readSharedCopy(this.db, appId, this.setId)!;
  }
}

/**
 * The entries of one table in every group of the person, each with its group, as
 * the cloud answers a read over all groups. The place of a page is a number of
 * entries, and the order is the one of the groups and the keys.
 */
export function readCopiedEntriesOfGroups(
  db: RawDatabase,
  owner: { readonly appId: string; readonly personId: string },
  table: string,
  { where, limit, offset }: { where: Record<string, unknown>; limit: number; offset: number },
): { readonly rows: Record<string, unknown>[]; readonly more: boolean } {
  const info = copiedTables(db, owner.appId).find((t) => t.name === table && t.in === "groups");
  const ids = (readCopiedGroups(db, owner) ?? []).map(({ id }) => id);
  if (!info || ids.length === 0) return { rows: [], more: false };
  let query = qb
    .selectFrom(sharedCopyTableName(owner.appId, table))
    .select([...info.columns.map(({ name }) => name), "updated_at", COPY_SET_COLUMN])
    .where(COPY_SET_COLUMN, "in", ids)
    .where("deleted_at", "is", null)
    .orderBy(COPY_SET_COLUMN);
  for (const column of info.pkColumns) query = query.orderBy(column);
  for (const [column, value] of Object.entries(where)) {
    if (!info.columns.some(({ name }) => name === column)) throw new Error(`No column "${column}"`);
    query = query.where(column, "=", value);
  }
  const found = runAll(
    db,
    query
      .limit(limit + 1)
      .offset(offset)
      .compile(),
  );
  const rows = fromSqliteRows(found.slice(0, limit), booleanColumnNames(info.columns)).map(
    ({ [COPY_SET_COLUMN]: id, ...row }) => ({ ...row, [GROUP_COLUMN]: id }),
  );
  return { rows, more: found.length > limit };
}
