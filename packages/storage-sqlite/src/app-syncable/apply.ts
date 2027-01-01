import type { RawDatabase } from "@starkeep/storage-adapter";
import { sql, type CompiledQuery } from "kysely";
import type { HLCTimestamp } from "@starkeep/protocol-primitives";
import { FIELD_HLCS_COLUMN, serializeHLC, deserializeHLC } from "@starkeep/protocol-primitives";
import type {
  AppSyncableApplier,
  AppSyncableApplyOutcome,
  AppSyncableMerge,
  AppSyncableRowEntry,
  AppSyncableTableInfo,
  AppSyncableWriteConditions,
  AppSyncableNamespaceStore,
  ScanCapableApplier,
  ScanSincePage,
} from "@starkeep/common-data-api";
import { requireWellFormedFileIndexRow } from "@starkeep/common-data-api";
import {
  buildAppAggregateQuery,
  buildAppRowQuery,
  outputColumns,
  collectAggregatePage,
  collectRowPage,
  SQLITE_APP_QUERY_DIALECT,
  type BuildOptions,
  type ParsedQuery,
  type ParsedQueryResult,
  arrivingRowOf,
  buildBucketDigest,
  buildNodeWatermarks,
  buildRowProbe,
  classifySkippedWrite,
  buildScanSinceForNode,
  buildStoredRowRead,
  collectSince,
  fieldHlcsToStore,
  keyedWhereFor,
  mergeAppRows,
  planNodeScans,
  probeKeyFor,
  requireInsertKey,
  requireKeyedWhere,
  requireOwnEntryFits,
  rowToWireEntry,
  storedRowOf,
  storedVersionOf,
  toDigestBuckets,
  withoutHiddenColumn,
  withoutUnknownFields,
  DEFAULT_BUCKET_PREFIX_LENGTH,
  type ArrivingRow,
  type DigestBucket,
  type StoredRow,
} from "@starkeep/storage-adapter";
import { compiler as qb } from "../query-builder.js";
import { tableColumns } from "../schema/bootstrap.js";
import { appSyncableTableName } from "./namespace.js";
import { booleanColumnNames, fromSqliteRows, toSqliteParam } from "../row-values.js";

/**
 * Run a write that ends in `RETURNING`, and count the rows it wrote. Counted
 * from the returned rows rather than from `run()`, whose report differs by
 * driver (see `RawStatement.run`).
 */
function countCompiled(db: RawDatabase, compiled: CompiledQuery): number {
  return allCompiled<unknown>(db, compiled).length;
}

/** The value of the hidden column beside a write's own columns; empty for a table without it. */
type RecordedHlcs = Readonly<Record<string, string | null>>;

/** Selected by every counted write, so the count is the number of rows written. */
const WRITTEN = sql<number>`1`.as("written");

// Parameters go through `toSqliteParam` for the reason the read path does:
// SQLite binds no boolean, and a declared `boolean` column reaches here as one
// from either writer — an app's own write, normalized by `validateRow`, or a
// peer's row off the sync wire, which Postgres returns as a real boolean.
function allCompiled<T>(db: RawDatabase, compiled: CompiledQuery): T[] {
  return db.prepare(compiled.sql).all(...compiled.parameters.map(toSqliteParam)) as T[];
}

/**
 * SQLite-backed implementation of `AppSyncableApplier`.
 *
 * All writes use the LWW (last-write-wins) rule based on the HLC-serialized
 * `updated_at` column: an incoming entry is only applied if its timestamp is
 * strictly greater than the row's current `updated_at`. This makes the applier
 * idempotent — replaying the same entry twice is a no-op. A peer's row merges
 * with the stored one field by field instead, when the caller asks for it and
 * the table records the HLC of each field.
 *
 * Delete is soft: the `deleted_at` column is set rather than removing the row
 * so that the inline-HLC pull path can propagate tombstones to other clients.
 */
export class SqliteAppSyncableApplier implements AppSyncableApplier, ScanCapableApplier {
  constructor(
    private readonly db: RawDatabase,
    private readonly namespace: AppSyncableNamespaceStore,
  ) {}

  apply(
    received: AppSyncableRowEntry,
    conditions?: AppSyncableWriteConditions,
    merge?: AppSyncableMerge,
  ): AppSyncableApplyOutcome {
    let entry = withoutHiddenColumn(received);
    const ns = this.namespace.get(entry.appId);
    if (!ns) {
      throw new Error(`SqliteAppSyncableApplier: app "${entry.appId}" not installed`);
    }
    const tableInfo = ns.tables.find((t) => t.name === entry.table);
    if (!tableInfo) {
      throw new Error(
        `SqliteAppSyncableApplier: table "${entry.table}" not declared for app "${entry.appId}"`,
      );
    }
    requireWellFormedFileIndexRow(entry);

    const fullName = appSyncableTableName(entry.appId, entry.table);
    const { pkColumns } = tableInfo;

    // The read, the decision and the write are one synchronous step here, so
    // no other write lands in between.
    const own = conditions !== undefined;
    const columns = own ? [] : tableColumns(this.db, fullName);
    // A table that is missing altogether has no columns, and its write says so.
    if (columns.length > 0) entry = withoutUnknownFields(entry, columns);
    const arriving = merge && !own && tableInfo.fieldHlcs ? arrivingRowOf(entry, pkColumns) : null;
    if (merge && arriving) {
      const merged = this.mergeStored(fullName, tableInfo, arriving, merge);
      if (merged) return merged;
    }
    const stored = own ? this.readBeforeWrite(fullName, tableInfo, entry) : undefined;
    const recorded: RecordedHlcs = tableInfo.fieldHlcs
      ? { [FIELD_HLCS_COLUMN]: fieldHlcsToStore(entry, tableInfo, { own, stored, columns }) }
      : {};
    if (own) requireOwnEntryFits(entry, conditions, stored, recorded);

    let changes: number;
    if (entry.op === "insert") {
      changes = this.applyInsert(fullName, pkColumns, entry, conditions, recorded);
    } else if (entry.op === "update") {
      changes = this.applyUpdate(fullName, pkColumns, entry, conditions, recorded);
    } else {
      changes = this.applyDelete(fullName, pkColumns, entry, conditions, recorded);
    }
    if (changes > 0 || conditions === undefined) return { changes };

    // An app's own write that changed nothing: say why. node:sqlite is
    // synchronous, so no other write lands between the statement and this read.
    const probe = this.selectRows(buildRowProbe(qb, fullName, probeKeyFor(entry, pkColumns)))[0];
    return { changes: 0, skipped: classifySkippedWrite(entry.op, probe, conditions) };
  }

  /**
   * Merge a peer's row into the stored one, or answer null when the peer's row
   * lands as it is: no row has its key, or it holds everything that the stored
   * one holds under a later change.
   */
  private mergeStored(
    fullName: string,
    table: AppSyncableTableInfo,
    { key, version }: ArrivingRow,
    { clock }: AppSyncableMerge,
  ): AppSyncableApplyOutcome | null {
    const held = storedRowOf(this.selectRows(buildStoredRowRead(qb, fullName, key))[0]).row;
    if (held === undefined) return null;
    const context = { info: table, clock, table: fullName };
    const result = mergeAppRows(storedVersionOf(held), version, context);
    if (result.outcome === "keep") return { changes: 0 };
    if (result.outcome === "take") return null;
    let query = qb
      .updateTable(fullName)
      .set({ ...result.changes, [FIELD_HLCS_COLUMN]: result.fieldHlcs });
    for (const [column, value] of Object.entries(key)) query = query.where(column, "=", value);
    const changes = countCompiled(this.db, query.returning(WRITTEN).compile());
    return { changes, timestamp: result.timestamp };
  }

  /** What the table holds before an app's own write: the HLCs and the size after it depend on that. */
  private readBeforeWrite(
    fullName: string,
    table: AppSyncableTableInfo,
    entry: AppSyncableRowEntry,
  ): StoredRow | undefined {
    if (!table.fieldHlcs && entry.op === "delete") return undefined;
    const source = entry.op === "insert" ? (entry.row ?? {}) : (entry.where ?? {});
    // SQLite finds the row by the key `id` for the name `Id` too.
    const byName = new Map(Object.entries(source).map(([k, v]) => [k.toLowerCase(), v]));
    const named = Object.fromEntries(
      table.pkColumns.map((column) => [column, byName.get(column.toLowerCase())]),
    );
    const key = keyedWhereFor(named, table.pkColumns);
    if (key === null) return undefined;
    return storedRowOf(this.selectRows(buildStoredRowRead(qb, fullName, key))[0]);
  }

  private applyInsert(
    fullName: string,
    pkColumns: string[],
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions | undefined,
    recorded: RecordedHlcs,
  ): number {
    const row = { ...withNodeId(entry.row ?? {}, entry), ...recorded };
    const cols = Object.keys(row);
    if (cols.length === 0) return 0;

    if (conditions?.ifAbsent) {
      // Any row holding the key stops the insert, a tombstone included: the
      // point is to tell "deleted" from "never written", which the LWW upsert
      // below cannot, since it revives a tombstone it outranks.
      requireInsertKey(entry, pkColumns);
      return countCompiled(
        this.db,
        qb
          .insertInto(fullName)
          .values({ ...row })
          .onConflict((oc) => oc.columns(pkColumns as never[]).doNothing())
          .returning(WRITTEN)
          .compile(),
      );
    }

    const updateCols = cols.filter((c) => !pkColumns.includes(c));
    if (pkColumns.length === 0 || updateCols.length === 0) {
      // No PK declared (or nothing beyond it) — just insert, ignoring duplicates.
      return countCompiled(
        this.db,
        qb
          .insertInto(fullName)
          .orIgnore()
          .values({ ...row })
          .returning(WRITTEN)
          .compile(),
      );
    }

    // UPSERT with LWW: only overwrite if the incoming updated_at is newer.
    return countCompiled(
      this.db,
      qb
        .insertInto(fullName)
        .values({ ...row })
        .onConflict((oc) =>
          oc
            .columns(pkColumns as never[])
            .doUpdateSet((eb) =>
              Object.fromEntries(updateCols.map((c) => [c, eb.ref(`excluded.${c}`)])),
            )
            .where(sql.ref("excluded.updated_at"), ">", sql.ref(`${fullName}.updated_at`)),
        )
        .returning(WRITTEN)
        .compile(),
    );
  }

  private applyUpdate(
    fullName: string,
    pkColumns: readonly string[],
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions | undefined,
    recorded: RecordedHlcs,
  ): number {
    // node_id rides along whenever updated_at changes (it's derived from it).
    const rawPatch = entry.row ?? {};
    const patch = rawPatch["updated_at"] ? withNodeId(rawPatch, entry) : rawPatch;
    const where = requireKeyedWhere(entry, "update", pkColumns);
    const patchCols = Object.keys(patch);
    const whereCols = Object.keys(where);
    if (patchCols.length === 0) return 0;

    // Only apply if the incoming updated_at is strictly newer (LWW).
    const incomingUpdatedAt = patch["updated_at"] as string | undefined;
    let query = qb.updateTable(fullName).set({ ...patch, ...recorded });
    for (const c of whereCols) {
      query = query.where(c, "=", where[c]);
    }
    if (incomingUpdatedAt) {
      // `updated_at IS NULL OR updated_at < ?`, matching `applyDelete`. A bare
      // `<` is unknown against NULL, so a row with no position would refuse every
      // update while it accepts every tombstone. The column is NOT NULL
      // wherever the installer created the table.
      query = query.where((eb) =>
        eb.or([eb("updated_at", "is", null), eb("updated_at", "<", incomingUpdatedAt)]),
      );
    }
    // Live rows only. A patch that landed on a tombstone would write its values,
    // bump the stamp and re-ship the deletion, while the row stayed deleted
    // and the caller heard "1 change". Sync never sends an update
    // (`rowToWireEntry` ships live rows as inserts), so this binds only an
    // app's own writes.
    query = query.where("deleted_at", "is", null);
    if (conditions?.ifUpdatedAt !== undefined) {
      query = query.where("updated_at", "=", conditions.ifUpdatedAt);
    }
    return countCompiled(this.db, query.returning(WRITTEN).compile());
  }

  private applyDelete(
    fullName: string,
    pkColumns: readonly string[],
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions | undefined,
    recorded: RecordedHlcs,
  ): number {
    const where = requireKeyedWhere(entry, "delete", pkColumns);
    const whereCols = Object.keys(where);
    // Soft-delete: set deleted_at and updated_at (and node_id with it).
    const incomingUpdatedAt = entry.row?.["updated_at"] as string | undefined;
    const ts = incomingUpdatedAt ?? serializeHLC(entry.timestamp);

    // A tombstone that arrived over sync carries the whole row (see
    // `rowToWireEntry`), and it has to *land* even on a node that never held
    // the row it retracts.
    //
    // An UPDATE alone would match nothing there and lose the deletion. Both
    // sides would then hold different numbers of rows for the same author
    // bucket — tombstones are counted, deliberately, because a deletion is a
    // row the peer must also hold — so `verify()` would report a permanent hole
    // and arm a repair, whose re-shipped tombstone matches nothing either. The
    // nodes at risk are exactly the ones repair exists for: one that joined
    // after the delete, or one that lost the row and is being filled back in.
    //
    // Upserting is safe precisely because the wire form carries every column,
    // so nothing has to be invented for a NOT NULL the app declared. A delete
    // issued locally through the API carries only its key and its timestamp,
    // and that one still goes through the UPDATE below — the row is here by
    // construction, and inventing a half-empty row for it would be wrong.
    const carriesFullRow =
      entry.row !== undefined &&
      pkColumns.length > 0 &&
      pkColumns.every((column) => entry.row?.[column] !== undefined);
    if (carriesFullRow) {
      // A merged deletion was made before its row's last change, and says so.
      const deletedAt = entry.row["deleted_at"] ?? ts;
      const row = {
        ...withNodeId({ ...entry.row, updated_at: ts, deleted_at: deletedAt }, entry),
        ...recorded,
      };
      const updateCols = Object.keys(row).filter((c) => !pkColumns.includes(c));
      return countCompiled(
        this.db,
        qb
          .insertInto(fullName)
          .values({ ...row })
          .onConflict((oc) =>
            oc
              .columns(pkColumns as never[])
              .doUpdateSet((eb) =>
                Object.fromEntries(updateCols.map((c) => [c, eb.ref(`excluded.${c}`)])),
              )
              // The same LWW guard the UPDATE path carries, and for the same
              // reason: a replayed tombstone must not move a newer row back.
              .where(sql.ref("excluded.updated_at"), ">", sql.ref(`${fullName}.updated_at`)),
          )
          .returning(WRITTEN)
          .compile(),
      );
    }

    let query = qb
      .updateTable(fullName)
      .set({ deleted_at: ts, updated_at: ts, node_id: nodeIdOf(ts, entry), ...recorded });
    for (const c of whereCols) {
      query = query.where(c, "=", where[c]);
    }
    // LWW guard: tombstone only rows the incoming timestamp supersedes.
    query = query.where((eb) => eb.or([eb("updated_at", "is", null), eb("updated_at", "<", ts)]));
    // Live rows only: deleting a tombstone again writes nothing, so the
    // deletion keeps its stamp and a retried delete re-ships nothing.
    query = query.where("deleted_at", "is", null);
    if (conditions?.ifUpdatedAt !== undefined) {
      query = query.where("updated_at", "=", conditions.ifUpdatedAt);
    }
    return countCompiled(this.db, query.returning(WRITTEN).compile());
  }

  /**
   * Whether this table exists in *this* database.
   *
   * Asked before the digest rather than inferred from a failed read, because
   * those are two different answers and only one of them is `[]`. An app that
   * is not installed here genuinely holds nothing; a table that is locked,
   * corrupt or unreadable holds an unknown number of rows, and reporting zero
   * for it is the loudest possible false alarm — every bucket in it reads as a
   * hole, in whichever direction the comparison runs.
   *
   * `sqlite_master` is the cheapest question that separates them, and asking it
   * cannot itself fail for a reason worth swallowing: a database whose schema
   * table will not read is not one whose app tables are merely absent.
   */
  private tableExists(fullName: string): boolean {
    const row = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .all(fullName);
    return row.length > 0;
  }

  /**
   * See `ScanCapableApplier.bucketDigest`. Missing table → `[]`; a table that
   * exists and will not read **throws**, so the caller's `supported: false`
   * path can do its job.
   *
   * This used to be `try { … } catch { return [] }`, which is the same mistake
   * `scanSince` made: `[]` is the wire value for "this table holds nothing", not
   * for "I could not count it". It made both engine-side "could not count ⇒
   * supported: false" guards unreachable on every production path, because no
   * real applier ever threw.
   */
  async bucketDigest(
    appId: string,
    table: string,
    prefixLength: number = DEFAULT_BUCKET_PREFIX_LENGTH,
  ): Promise<DigestBucket[]> {
    const fullName = appSyncableTableName(appId, table);
    if (!this.tableExists(fullName)) return [];
    const compiled = buildBucketDigest(qb, fullName, prefixLength);
    return toDigestBuckets(allCompiled<Record<string, unknown>>(this.db, compiled));
  }

  /**
   * See `ScanCapableApplier.getNodeWatermarks`. Missing table → `{}`; a table
   * that exists and will not read **throws**.
   *
   * The distinction matters more here than the `{}` return suggests, because
   * `scanSince` plans its authors from this map: an unreadable table that
   * answered `{}` produced no scans, and the scan then reported "nothing owed,
   * every author complete" — the exact silent-loss shape `scanSince`'s own catch
   * was written to prevent, reached one frame earlier.
   */
  async getNodeWatermarks(appId: string, table: string): Promise<Record<string, HLCTimestamp>> {
    const fullName = appSyncableTableName(appId, table);
    // Table might not exist yet (app not installed locally).
    if (!this.tableExists(fullName)) return {};
    const rows = allCompiled<{ node_id: string; max_updated_at: string }>(
      this.db,
      buildNodeWatermarks(qb, fullName),
    );
    const out: Record<string, HLCTimestamp> = {};
    for (const row of rows) {
      out[row.node_id] = deserializeHLC(row.max_updated_at);
    }
    return out;
  }

  /**
   * Pull-side synthesis: rows the peer hasn't seen, per author, seeking the
   * `(node_id, updated_at)` index rather than reading the table and filtering.
   * See `ScanCapableApplier.scanSince` for the contract and
   * `storage-adapter/src/database/since-queries.ts` for why it is a loop.
   */
  async scanSince(
    appId: string,
    table: string,
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
  ): Promise<ScanSincePage> {
    const fullName = appSyncableTableName(appId, table);
    // A missing table (app not installed locally) reads as "nothing owed"
    // rather than an error, the same fail-safe direction getNodeWatermarks
    // takes: understating only causes a re-ship. That case is settled *here*,
    // by getNodeWatermarks returning {} so no author is planned — which is why
    // nothing below needs a catch for it.
    const scans = planNodeScans(await this.getNodeWatermarks(appId, table), peerWatermarks);
    try {
      const { rows, hasMore, truncated } = await collectSince<Record<string, unknown>>(
        scans,
        limit,
        async (scan, remaining) => {
          const compiled = buildScanSinceForNode(qb, fullName, scan, remaining);
          return allCompiled<Record<string, unknown>>(this.db, compiled);
        },
        (row) => deserializeHLC(row["updated_at"] as string),
      );
      // After the rows, so that an update of the app in between is no surprise.
      const info = this.namespace.get(appId)?.tables.find((t) => t.name === table);
      const pkColumns = info?.pkColumns ?? [];
      return {
        // Converted before the row becomes a wire entry: what goes on the wire
        // is what the app sees, and a peer's applier binds a boolean it can.
        rows: fromSqliteRows(rows, this.booleanColumnsOf(appId, table))
          .map((row) => rowToWireEntry(appId, table, row, pkColumns, deserializeHLC, info))
          .filter((entry): entry is AppSyncableRowEntry => entry !== null),
        hasMore,
        truncated,
      };
    } catch (err) {
      // A read that failed part-way has enumerated *nothing it can vouch for*,
      // and `truncated: {}` is the wire value for the opposite — "every author
      // complete, no ceiling". Returning that lets the round ship rows whose
      // HLCs sit above the ones this scan never reached, which is the exact
      // silent-loss shape `round-cut.ts` exists to prevent.
      //
      // So every planned author gets a `null` ceiling: nothing is safe to ship
      // for any of them, and `hasMore` asks for the round to be retried.
      console.warn(
        `[app-syncable] scanSince failed for ${appId}.${table}: ${(err as Error).message}`,
      );
      const truncated: Record<string, HLCTimestamp | null> = {};
      for (const scan of scans) truncated[scan.nodeId] = null;
      return { rows: [], hasMore: true, truncated };
    }
  }

  /** Run a parsed query over the person's own rows. */
  async runQuery(
    appId: string,
    table: string,
    query: ParsedQuery,
    options: BuildOptions = {},
  ): Promise<ParsedQueryResult> {
    return runSqliteAppQuery(
      this.db,
      {
        physicalName: (name) => appSyncableTableName(appId, name),
        columnsOf: (name) => this.columnsOf(appId, name),
      },
      table,
      query,
      options,
    );
  }

  /** The names of a declared table's `boolean` columns, or null when it has none. */
  private booleanColumnsOf(appId: string, table: string): Set<string> | null {
    return booleanColumnNames(this.columnsOf(appId, table));
  }

  /** A declared table's columns, or undefined when the namespace does not hold it. */
  private columnsOf(appId: string, table: string) {
    return this.namespace.get(appId)?.tables.find((t) => t.name === table)?.columns;
  }

  /** Bind and run a compiled SELECT, adapting values SQLite cannot bind. */
  private selectRows(compiled: CompiledQuery): Record<string, unknown>[] {
    return this.db.prepare(compiled.sql).all(...compiled.parameters.map(toSqliteParam)) as Record<
      string,
      unknown
    >[];
  }
}

/**
 * Run a parsed query over an app's tables, personal or shared. The read half of
 * the app-data plane.
 *
 * Compiled by the shared builder rather than here, so the SQL this emits and
 * the SQL the DSQL applier emits come from one piece of code and cannot drift,
 * for example on their limit defaults.
 */
export async function runSqliteAppQuery(
  db: RawDatabase,
  tables: {
    /** Where a table of the manifest lives, also for a joined one. */
    physicalName(table: string): string;
    columnsOf(table: string): AppSyncableTableInfo["columns"] | undefined;
    /** The compiler of the statement. A read of shared entries has one of its own. */
    compiler?: typeof qb;
  },
  table: string,
  query: ParsedQuery,
  options: BuildOptions = {},
): Promise<ParsedQueryResult> {
  const select = tables.compiler ?? qb;
  const fullName = tables.physicalName(table);
  // Joins and subqueries name the app's other tables by manifest name.
  const build: BuildOptions = { ...options, physicalName: (other) => tables.physicalName(other) };
  const booleanColumns = booleanColumnNames(outputColumns(query, (name) => tables.columnsOf(name)));

  if (query.mode === "aggregate") {
    const compiled = buildAppAggregateQuery(
      select,
      fullName,
      query,
      SQLITE_APP_QUERY_DIALECT,
      build,
    );
    return collectAggregatePage(query, fromSqliteRows(allCompiled(db, compiled), booleanColumns));
  }

  const compiled = buildAppRowQuery(select, fullName, query, build);
  // `node:sqlite` has no streaming cursor, so the fetch budget is applied
  // over an array rather than over an iterator here. The row limit bounds what
  // that array can hold, and the response budget engages only on pathological
  // rows — so what is given up is that a page of 1 MiB text values is
  // materialized before being cut, on a server running on the operator's own
  // machine.
  // Converted before the page is collected rather than after, so the token
  // and the rows are computed from one representation.
  return collectRowPage(query, fromSqliteRows(allCompiled(db, compiled), booleanColumns));
}

/**
 * Return `row` with `node_id` set from its `updated_at` (falling back to the
 * entry timestamp). Writers can't be trusted to carry the column — locally
 * authored entries and older wire rows don't — so the applier derives it at
 * write time, keeping the NOT NULL invariant without touching every producer.
 */
function withNodeId(
  row: Record<string, unknown>,
  entry: AppSyncableRowEntry,
): Record<string, unknown> {
  return { ...row, node_id: nodeIdOf(row["updated_at"], entry) };
}

/** nodeId from a serialized-HLC `updated_at`, or the entry timestamp's. */
function nodeIdOf(updatedAt: unknown, entry: AppSyncableRowEntry): string {
  if (typeof updatedAt === "string") {
    try {
      return deserializeHLC(updatedAt).nodeId;
    } catch {
      // Not a serialized HLC — fall through to the entry timestamp.
    }
  }
  return entry.timestamp.nodeId;
}

// The wire-entry shape is shared with the DSQL applier — see
// `storage-adapter/src/database/app-syncable-rows.ts`. It was duplicated here,
// and both copies emitted keyless tombstones.
