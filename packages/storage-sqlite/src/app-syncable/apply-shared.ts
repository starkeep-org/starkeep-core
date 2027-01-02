/**
 * Reads and writes of the copy of an app's shared entries in a browser
 * (STA-463). A write judges by the same function as the cloud, and stores the
 * new values and which of them wait for the cloud's answer in one statement.
 */
import {
  AUTHOR_COLUMN,
  COPY_SET_COLUMN,
  COPY_WAITING_COLUMN,
  EVERYONE_SET_ID,
  FIELD_HLCS_COLUMN,
  GROUP_COLUMN,
  deserializeHLC,
  serializeHLC,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import {
  parseQueryOverGroups,
  type AppSyncableApplier,
  type AppSyncableApplyOutcome,
  type AppSyncableRowEntry,
  type AppSyncableWriteConditions,
} from "@starkeep/common-data-api";
import {
  ParentDeleted,
  buildStoredRowRead,
  fieldHlcsToStore,
  hlcOfEachField,
  judgeSharedWrite,
  sharedEntryKey,
  sharedEntryValues,
  storedRowOf,
  writerInGroup,
  type ParsedQuery,
  type ParsedQueryResult,
  type QueryParams,
  type RawDatabase,
  type RowQueryResult,
  type SharedEntryWriter,
  type StoredRow,
} from "@starkeep/storage-adapter";
import { compiler as qb, setsReadCompiler } from "../query-builder.js";
import { runSqliteAppQuery } from "./apply.js";
import {
  belongsToDeleted,
  copiedTables,
  groupsInCopy,
  loadedGroups,
  readSharedCopy,
  run,
  runAll,
  sharedCopyAccess,
  sharedCopyReadName,
  sharedCopyTableName,
  whole,
  type SharedCopyAccess,
  type SharedCopyOwner,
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
   * browser with a slow clock loses to no change that the person has seen. When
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
    const writer = this.openCopy(entry.appId, entry.table);
    const table = copiedTables(this.db, entry.appId).find(({ name }) => name === entry.table)!;
    const key = sharedEntryKey(entry, table);
    const values = sharedEntryValues(entry, key, table);
    // SQLite takes `Title` for `title`, and the cloud does not.
    const unknown = Object.keys(values).find((n) => !table.columns.some((c) => c.name === n));
    if (unknown !== undefined) throw new Error(`"${unknown}" is not a column of "${table.name}"`);

    const name = sharedCopyTableName(entry.appId, table.name);
    const stored = readHeldEntry(this.db, name, this.setId, key);
    const held = stored.row;
    const { op } = entry;
    const skipped = judgeSharedWrite(table, { op, key, values, conditions }, writer, stored);
    if (skipped !== null) return { changes: 0, skipped };
    const after: Record<string, unknown> = { ...held, ...key, ...values };
    const lives = op !== "delete" && (after["deleted_at"] ?? null) === null;
    if (lives && belongsToDeleted(this.db, entry.appId, this.setId, table, after)) {
      throw new ParentDeleted();
    }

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
      ...(held ? {} : { [AUTHOR_COLUMN]: writer.personId }),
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
    const result = await runSharedQuery(this.db, appId, [this.setId], table, query);
    if (result.mode !== "rows") return result;
    return { ...result, rows: result.rows.map(withoutCopyColumns) };
  }

  /** The person with the right of the cloud's last answer. */
  private openCopy(appId: string, table: string): SharedEntryWriter {
    const owner = { appId, setId: this.setId, personId: this.writer.personId };
    const access = sharedCopyAccess(this.db, owner, table);
    if (access !== "open") throw new SharedCopyClosedError(access, table);
    const { personId, mayDeleteAny } = readSharedCopy(this.db, appId, this.setId)!;
    if (this.setId === EVERYONE_SET_ID) return { personId, mayWrite: true, mayDeleteAny };
    const group = groupsInCopy(this.db, appId)?.find(({ id }) => id === this.setId);
    if (group === undefined) throw new SharedCopyClosedError("not-loaded", table);
    return writerInGroup(personId, group.can);
  }
}

function withoutCopyColumns(row: Record<string, unknown>): Record<string, unknown> {
  const { [COPY_SET_COLUMN]: _set, [COPY_WAITING_COLUMN]: _waiting, ...rest } = row;
  return rest;
}

/**
 * Run a query over the entries of some sets. The rows keep the columns of the copy.
 * Only the cloud can answer a query that also names a table without a copy, or one
 * whose entries have not arrived for each set.
 */
async function runSharedQuery(
  db: RawDatabase,
  appId: string,
  setIds: readonly string[],
  table: string,
  query: ParsedQuery,
): Promise<ParsedQueryResult> {
  const tables = copiedTables(db, appId);
  return runSqliteAppQuery(
    db,
    {
      physicalName(name) {
        if (!tables.some((t) => t.name === name)) {
          throw new SharedCopyClosedError("cloud-required", name);
        }
        // An update of the app can mark a table whose entries have not arrived yet.
        if (!setIds.every((id) => readSharedCopy(db, appId, id)?.loaded.includes(name))) {
          throw new SharedCopyClosedError("not-loaded", name);
        }
        return sharedCopyReadName(appId, name, tables);
      },
      columnsOf: (name) => tables.find((t) => t.name === name)?.columns,
      compiler: setsReadCompiler(setIds),
    },
    table,
    query,
  );
}

/**
 * One table with groups over every group whose entries have arrived, as the
 * cloud's address for all groups answers. Null for a table without a copy here.
 */
export async function readGroupsInCopy(
  db: RawDatabase,
  { appId, personId }: Omit<SharedCopyOwner, "setId">,
  table: string,
  params: QueryParams,
): Promise<RowQueryResult | null> {
  const groups = loadedGroups(db, { appId, personId });
  const tables = copiedTables(db, appId).filter((one) => one.in === "groups");
  if (groups === null || !tables.some(({ name }) => name === table)) return null;
  const query = parseQueryOverGroups({ appId, tables }, table, COPY_SET_COLUMN, params);
  const ids = groups.map(({ id }) => id);
  const result = (await runSharedQuery(db, appId, ids, table, query)) as RowQueryResult;
  const rows = result.rows.map((row) => ({
    ...withoutCopyColumns(row),
    [GROUP_COLUMN]: row[COPY_SET_COLUMN],
  }));
  return { ...result, rows };
}
