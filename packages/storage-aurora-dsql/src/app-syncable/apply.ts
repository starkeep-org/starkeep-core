import type { HLCTimestamp } from "@starkeep/protocol-primitives";
import {
  FIELD_HLCS_COLUMN,
  OWNER_COLUMN,
  cloudAppTable,
  serializeHLC,
  deserializeHLC,
} from "@starkeep/protocol-primitives";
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
  type BuildOptions,
  type ParsedQuery,
  type ParsedQueryResult,
  GUARDED_WRITE_ATTEMPTS,
  ROW_BYTES,
  arrivingRowOf,
  buildBucketDigest,
  buildMeasureSinceForNode,
  buildReadThroughForNode,
  buildRowProbe,
  buildScanSinceForNode,
  buildStoredRowRead,
  buildStoredRowsRead,
  classifySkippedWrite,
  collectSince,
  fieldHlcsToStore,
  keyedWhereFor,
  measureSince,
  mergeAppRows,
  planNodeScans,
  probeKeyFor,
  requireInsertKey,
  requireKeyedWhere,
  requireOwnEntryFits,
  rowToWireEntry,
  storedRowKey,
  storedRowOf,
  storedVersionOf,
  toDigestBuckets,
  withoutHiddenColumn,
  withoutUnknownFields,
  DEFAULT_BUCKET_PREFIX_LENGTH,
  type DigestBucket,
  type MeasuredPage,
  type NodeScan,
  type StoredAppRows,
  type StoredRow,
} from "@starkeep/storage-adapter";
import { sql, type CompiledQuery } from "kysely";
import type { DatabaseClient } from "../types.js";
import { withOccRetry } from "../occ-retry.js";
import { isMissingRelation } from "../missing-relation.js";
import { ownerScopedCompiler, type PostgresCompiler } from "../query-builder.js";
import {
  NODE_WATERMARKS_TABLE,
  appSource,
  buildWatermarkRaises,
  readAppWatermarks,
  writtenStamp,
  type WrittenStamp,
} from "../node-watermarks.js";
import { fromPgRows, pgConvertersFor } from "../pg-timestamps.js";
import { runAppQuery } from "./run-query.js";

/** The value of the hidden column beside a write's own columns; empty for a table without it. */
type RecordedHlcs = Readonly<Record<string, string | null>>;

/** The write that lands a peer's row, and the stamp that the row then has. */
interface Landing {
  readonly write: CompiledQuery;
  readonly stamp: WrittenStamp;
  /** The HLC of a merged row. */
  readonly timestamp?: HLCTimestamp;
}

/**
 * The most rows that one read of {@link DsqlAppSyncableApplier.readRows} takes.
 * Large rows come fewer at a time, by their size.
 */
const ROWS_PER_READ = 25;

/** Selected by every counted write, so the count is the number of rows written. */
const WRITTEN = sql<number>`1`.as("written");

/**
 * DSQL-backed implementation of `AppSyncableApplier`.
 *
 * Tables live in `app_data.<app>__<table>` (see `cloudAppTable`).
 * All writes use LWW based on the HLC-serialized `updated_at` column, except a
 * peer's row that {@link DsqlAppSyncableApplier.merge} merges field by field.
 * Deletes are soft: `deleted_at` and `updated_at` are set rather than removing
 * the row so that tombstones propagate to other clients via pull.
 *
 * Every write raises the table's node watermark in its own transaction, and
 * coverage reads come from the app's `_starkeep_node_watermarks`; see
 * `node-watermarks.ts`.
 */
export class DsqlAppSyncableApplier implements AppSyncableApplier, ScanCapableApplier {
  private readonly qb: PostgresCompiler;
  /**
   * Each channel's node watermarks, by table, as last read: one statement
   * serves every table's delta scan and coverage in an exchange. Every write
   * to the channel through this instance clears its entry. The broker builds
   * an applier per request, so nothing here outlives one exchange. `null`
   * means the app is not installed.
   */
  private readonly watermarks = new Map<string, Map<string, Record<string, HLCTimestamp>> | null>();
  /** The columns of each table, by its name in the database, as last read. */
  private readonly columns = new Map<string, readonly string[]>();
  /** The columns of {@link knowing} that no entry names. */
  private readonly unlisted = new Set<string>();

  constructor(
    private readonly client: DatabaseClient,
    private readonly namespace: AppSyncableNamespaceStore,
    /** The user whose rows this applier reads and writes. See `owner-scope.ts`. */
    readonly ownerId: string,
  ) {
    this.qb = ownerScopedCompiler(ownerId);
  }

  /**
   * Run one statement. A read of its own retries on a conflict, which DSQL
   * answers after an upgrade or an install changed a table (see
   * `isRetryableDsqlConflict`). A statement of {@link apply} leaves the
   * conflict to the retry of its whole transaction.
   */
  private async run(compiled: CompiledQuery): Promise<{ rows: Record<string, unknown>[] }> {
    return (await withOccRetry("applier.run", () =>
      this.client.query(compiled.sql, [...compiled.parameters]),
    )) as { rows: Record<string, unknown>[] };
  }

  /**
   * Run a write that ends in `RETURNING`, and count the rows it wrote.
   * `DatabaseClient` reports rows only, so the count comes from them.
   */
  private async count(compiled: CompiledQuery): Promise<number> {
    return (await this.run(compiled)).rows.length;
  }

  /**
   * The registry's entry of a table that has `columns`. An update of the app can
   * add a field after this request read the registry, and it changes the entry
   * before the table. So a column that the entry does not name calls for one
   * more read. A field that the app dropped stays unnamed, and is read for once.
   */
  private async knowing(
    appId: string,
    table: AppSyncableTableInfo,
    columns: Iterable<string>,
  ): Promise<AppSyncableTableInfo> {
    if (!table.fieldHlcs) return table;
    const unnamed = (info: AppSyncableTableInfo) =>
      [...columns].filter(
        (name) =>
          name !== FIELD_HLCS_COLUMN &&
          name !== OWNER_COLUMN &&
          !info.columns.some((c) => c.name === name) &&
          !info.added?.includes(name) &&
          !this.unlisted.has(`${appId}.${table.name}.${name}`),
      );
    if (unnamed(table).length === 0) return table;
    await this.namespace.load?.();
    const now = this.namespace.get(appId)?.tables.find((t) => t.name === table.name) ?? table;
    for (const name of unnamed(now)) this.unlisted.add(`${appId}.${table.name}.${name}`);
    return now;
  }

  // Each branch is a single LWW-guarded statement (upsert / conditional
  // update / soft-delete keyed on `updated_at`), and the raise after it is
  // monotonic, so replaying the whole transaction on an OCC conflict is
  // idempotent. DSQL reports the conflict at COMMIT, so the transaction is the
  // retry unit.
  async apply(
    received: AppSyncableRowEntry,
    conditions?: AppSyncableWriteConditions,
    merge?: AppSyncableMerge,
  ): Promise<AppSyncableApplyOutcome> {
    const entry = withoutHiddenColumn(received);
    const ns = this.namespace.get(entry.appId);
    if (!ns) {
      throw new Error(
        `DsqlAppSyncableApplier: app "${entry.appId}" not installed on this instance`,
      );
    }
    const tableInfo = ns.tables.find((t) => t.name === entry.table);
    if (!tableInfo) {
      throw new Error(
        `DsqlAppSyncableApplier: table "${entry.table}" not declared for app "${entry.appId}"`,
      );
    }
    requireWellFormedFileIndexRow(entry);

    const schemaTable = cloudAppTable(entry.appId, entry.table);
    const { pkColumns } = tableInfo;
    if (merge && conditions === undefined && tableInfo.fieldHlcs) {
      const arriving = arrivingRowOf(entry, pkColumns);
      if (arriving) return this.merge(tableInfo, entry, arriving.key, merge);
    }

    // A write that loses LWW lands no row with this stamp, so its raise
    // records nothing, which understates and is safe.
    const raises = buildWatermarkRaises(this.qb, appSource(entry.appId, entry.table), [
      writtenStampOf(entry),
    ]);
    return withOccRetry(`applier.apply(${entry.op})`, async () => {
      try {
        await this.client.query("BEGIN");
        try {
          // An app's own change reads its row in its own transaction. Another
          // write to the row in between conflicts at COMMIT.
          const own = conditions !== undefined;
          const stored = own
            ? await this.readBeforeWrite(schemaTable, tableInfo, entry)
            : undefined;
          const info = stored
            ? await this.knowing(entry.appId, tableInfo, stored.columns)
            : tableInfo;
          const recorded: RecordedHlcs = info.fieldHlcs
            ? { [FIELD_HLCS_COLUMN]: fieldHlcsToStore(entry, info, { own, stored }) }
            : {};
          if (own) requireOwnEntryFits(entry, conditions, stored, recorded);
          let changes: number;
          if (entry.op === "insert") {
            changes = await this.applyInsert(schemaTable, pkColumns, entry, conditions, recorded);
          } else if (entry.op === "update") {
            changes = await this.applyUpdate(schemaTable, pkColumns, entry, conditions, recorded);
          } else {
            changes = await this.applyDelete(schemaTable, pkColumns, entry, conditions, recorded);
          }
          let outcome: AppSyncableApplyOutcome = { changes };
          if (changes === 0 && conditions !== undefined) {
            // An app's own write that changed nothing: say why. Read inside the
            // transaction, so the answer describes the state the write saw, and
            // a replay after an OCC conflict asks again.
            const key = probeKeyFor(entry, pkColumns);
            const probe = (await this.run(buildRowProbe(this.qb, schemaTable, key))).rows[0];
            outcome = { changes: 0, skipped: classifySkippedWrite(entry.op, probe, conditions) };
          }
          for (const raise of raises) await this.run(raise);
          await this.client.query("COMMIT");
          return outcome;
        } catch (error) {
          // The caller and the retry need the first error, also when the
          // connection is gone and the ROLLBACK fails as well.
          await this.client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      } finally {
        this.watermarks.delete(entry.appId);
      }
    });
  }

  /**
   * Two statements per table, so that a changed row of an exchange costs no
   * statement more than a new one: what decides a merge for all rows, and then
   * one row for the names of the table's columns. In this order, the names hold
   * every column that a row read before them can have a value in, also when an
   * upgrade adds one in between. A table that will not read is left out:
   * {@link merge} then reads its rows one by one, and a failure there stops
   * that row's author alone.
   */
  async readStored(entries: readonly AppSyncableRowEntry[]): Promise<StoredAppRows> {
    const byTable = new Map<
      AppSyncableTableInfo,
      { readonly appId: string; readonly keys: Record<string, unknown>[] }
    >();
    for (const entry of entries) {
      const table = this.namespace.get(entry.appId)?.tables.find((t) => t.name === entry.table);
      const arriving = table?.fieldHlcs ? arrivingRowOf(entry, table.pkColumns) : null;
      if (!table || !arriving) continue;
      const read = byTable.get(table) ?? { appId: entry.appId, keys: [] };
      read.keys.push(arriving.key);
      byTable.set(table, read);
    }
    const stored = new Map<string, Record<string, unknown> | null>();
    for (const [table, { appId, keys }] of byTable) {
      const { name, pkColumns, columns, added = [] } = table;
      const keyOf = (row: Record<string, unknown>) => storedRowKey(appId, name, pkColumns, row);
      const schemaTable = cloudAppTable(appId, name);
      try {
        const { rows } = await this.run(buildStoredRowsRead(this.qb, schemaTable, table, keys));
        const one = await this.run(buildStoredRowRead(this.qb, schemaTable, keys[0]!));
        const names = storedRowOf(one.rows[0]).columns;
        this.columns.set(schemaTable, names);
        const unread = Object.fromEntries(names.map((c) => [c, undefined]));
        for (const key of keys) stored.set(keyOf(key), null);
        const converters = pgConvertersFor(columns.filter((c) => pkColumns.includes(c.name)));
        const sent = fromPgRows(rows, converters);
        for (const [i, row] of rows.entries()) {
          const held = Object.fromEntries(added.map((f) => [f, row[f] ? null : true]));
          stored.set(keyOf(sent[i]!), { ...unread, ...row, ...held });
        }
      } catch (err) {
        console.warn(
          `[app-syncable] could not read the stored rows of ${appId}.${name} before an exchange: ` +
            (err as Error).message,
        );
      }
    }
    return stored;
  }

  /**
   * Merge a peer's row with the stored one. Each write lands only on the row
   * that the merge saw, so a write by another container in between is never
   * lost: the row is then read and merged again.
   *
   * `stored` serves the first attempt. A later one, also after a conflict at
   * COMMIT, reads the row inside its transaction. The clock gives every attempt
   * a new time, which sorts after the row that the attempt saw.
   */
  private async merge(
    table: AppSyncableTableInfo,
    received: AppSyncableRowEntry,
    key: Record<string, unknown>,
    { clock, stored }: AppSyncableMerge,
  ): Promise<AppSyncableApplyOutcome> {
    const { appId } = received;
    const { pkColumns } = table;
    const schemaTable = cloudAppTable(appId, table.name);
    let known = this.columns.has(schemaTable)
      ? stored?.get(storedRowKey(appId, table.name, pkColumns, key))
      : undefined;

    /** How the peer's row lands beside `held`, or null when the stored row has everything. */
    const landingOf = async (held: Record<string, unknown> | null): Promise<Landing | null> => {
      const columns = held ? Object.keys(held) : this.columns.get(schemaTable)!;
      const info = await this.knowing(appId, table, columns);
      const entry = withoutUnknownFields(received, columns);
      const { version } = arrivingRowOf(entry, pkColumns)!;
      const asSent = {
        ...withNodeId({ ...version.row, updated_at: version.updatedAt }, entry),
        [FIELD_HLCS_COLUMN]: fieldHlcsToStore(entry, info, { own: false, columns }),
      };
      const stamp = { nodeId: nodeIdOf(version.updatedAt, entry), stamp: version.updatedAt };
      if (held === null) {
        const insert = this.qb
          .insertInto(schemaTable)
          .values(asSent)
          .onConflict((oc) => oc.columns(pkColumns as never[]).doNothing());
        return { write: insert.returning(WRITTEN).compile(), stamp };
      }
      const context = { info, clock, table: `${appId}.${table.name}` };
      const result = mergeAppRows(storedVersionOf(held), version, context);
      if (result.outcome === "keep") return null;
      const changes: Record<string, unknown> =
        result.outcome === "take"
          ? Object.fromEntries(Object.entries(asSent).filter(([c]) => !pkColumns.includes(c)))
          : { ...result.changes, [FIELD_HLCS_COLUMN]: result.fieldHlcs };
      let update = this.qb.updateTable(schemaTable).set(changes);
      for (const [column, value] of Object.entries(key)) update = update.where(column, "=", value);
      const write = update
        .where("updated_at", "=", held["updated_at"])
        .returning(WRITTEN)
        .compile();
      if (result.outcome === "take") return { write, stamp };
      return { write, stamp: writtenStamp(result.timestamp), timestamp: result.timestamp };
    };

    return withOccRetry("applier.merge", async () => {
      let landing = known === undefined ? undefined : await landingOf(known);
      known = undefined;
      if (landing === null) return { changes: 0 };
      try {
        await this.client.query("BEGIN");
        try {
          for (let attempt = 1; attempt <= GUARDED_WRITE_ATTEMPTS; attempt += 1) {
            if (landing === undefined) {
              const read = await this.run(buildStoredRowRead(this.qb, schemaTable, key));
              const { columns, row } = storedRowOf(read.rows[0]);
              this.columns.set(schemaTable, columns);
              landing = await landingOf(row ?? null);
            }
            if (landing === null) {
              await this.client.query("ROLLBACK");
              return { changes: 0 };
            }
            const changes = await this.count(landing.write);
            if (changes > 0) {
              const source = appSource(appId, table.name);
              for (const raise of buildWatermarkRaises(this.qb, source, [landing.stamp])) {
                await this.run(raise);
              }
              await this.client.query("COMMIT");
              const { timestamp } = landing;
              return timestamp ? { changes, timestamp } : { changes };
            }
            landing = undefined;
          }
          throw new Error(
            `a row of ${appId}.${table.name} kept changing during ${GUARDED_WRITE_ATTEMPTS} writes`,
          );
        } catch (error) {
          // The caller and the retry need the first error, also when the
          // connection is gone and the ROLLBACK fails as well.
          await this.client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      } finally {
        this.watermarks.delete(appId);
      }
    });
  }

  /** What the table holds before an app's own write: the HLCs and the size after it depend on that. */
  private async readBeforeWrite(
    schemaTable: string,
    table: AppSyncableTableInfo,
    entry: AppSyncableRowEntry,
  ): Promise<StoredRow | undefined> {
    if (!table.fieldHlcs && entry.op === "delete") return undefined;
    const source = entry.op === "insert" ? (entry.row ?? {}) : (entry.where ?? {});
    const key = keyedWhereFor(source, table.pkColumns);
    if (key === null) return undefined;
    return storedRowOf((await this.run(buildStoredRowRead(this.qb, schemaTable, key))).rows[0]);
  }

  private async applyInsert(
    schemaTable: string,
    pkColumns: string[],
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions | undefined,
    recorded: RecordedHlcs,
  ): Promise<number> {
    const row = { ...withNodeId(entry.row ?? {}, entry), ...recorded };
    const cols = Object.keys(row);
    if (cols.length === 0) return 0;

    if (conditions?.ifAbsent) requireInsertKey(entry, pkColumns);

    if (pkColumns.length === 0) {
      return this.count(
        this.qb
          .insertInto(schemaTable)
          .values({ ...row })
          .onConflict((oc) => oc.doNothing())
          .returning(WRITTEN)
          .compile(),
      );
    }

    // `ifAbsent` takes the do-nothing branch too: any row holding the key stops
    // it, a tombstone included, where the LWW upsert below would revive one.
    const updateCols = cols.filter((c) => !pkColumns.includes(c));
    if (updateCols.length === 0 || conditions?.ifAbsent) {
      return this.count(
        this.qb
          .insertInto(schemaTable)
          .values({ ...row })
          .onConflict((oc) => oc.columns(pkColumns as never[]).doNothing())
          .returning(WRITTEN)
          .compile(),
      );
    }

    return this.count(
      this.qb
        .insertInto(schemaTable)
        .values({ ...row })
        .onConflict((oc) =>
          oc
            .columns(pkColumns as never[])
            .doUpdateSet((eb) =>
              Object.fromEntries(updateCols.map((c) => [c, eb.ref(`excluded.${c}`)])),
            )
            .where(sql.ref("excluded.updated_at"), ">", sql.ref(`${schemaTable}.updated_at`)),
        )
        .returning(WRITTEN)
        .compile(),
    );
  }

  private async applyUpdate(
    schemaTable: string,
    pkColumns: readonly string[],
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions | undefined,
    recorded: RecordedHlcs,
  ): Promise<number> {
    // node_id rides along whenever updated_at changes (it's derived from it).
    const rawPatch = entry.row ?? {};
    const patch = rawPatch["updated_at"] ? withNodeId(rawPatch, entry) : rawPatch;
    const where = requireKeyedWhere(entry, "update", pkColumns);
    const patchCols = Object.keys(patch);
    const whereCols = Object.keys(where);
    if (patchCols.length === 0) return 0;

    const incomingUpdatedAt = patch["updated_at"] as string | undefined;
    let query = this.qb.updateTable(schemaTable).set({ ...patch, ...recorded });
    for (const c of whereCols) {
      query = query.where(c, "=", where[c]);
    }
    if (incomingUpdatedAt) {
      // `updated_at IS NULL OR updated_at < ?`, matching `applyDelete`. A bare
      // `<` is unknown against NULL, so a row with no position would refuse every
      // update while it accepts every tombstone.
      query = query.where((eb) =>
        eb.or([eb("updated_at", "is", null), eb("updated_at", "<", incomingUpdatedAt)]),
      );
    }
    // Live rows only, as on SQLite: a patch must not land on a tombstone. Sync
    // never sends an update, so this binds only an app's own writes.
    query = query.where("deleted_at", "is", null);
    if (conditions?.ifUpdatedAt !== undefined) {
      query = query.where("updated_at", "=", conditions.ifUpdatedAt);
    }
    return this.count(query.returning(WRITTEN).compile());
  }

  private async applyDelete(
    schemaTable: string,
    pkColumns: readonly string[],
    entry: AppSyncableRowEntry,
    conditions: AppSyncableWriteConditions | undefined,
    recorded: RecordedHlcs,
  ): Promise<number> {
    const where = requireKeyedWhere(entry, "delete", pkColumns);
    const whereCols = Object.keys(where);
    const ts = (entry.row?.["updated_at"] as string) ?? serializeHLC(entry.timestamp);

    // A tombstone that arrived over sync carries the whole row, and it has to
    // land even on a node that never held the row it retracts. An UPDATE
    // alone would match nothing there and lose the deletion, and the two sides
    // would count different numbers of rows in one bucket — a divergence that
    // `verify()` reports forever and repair cannot fill, because a re-shipped
    // tombstone matches nothing either. See the SQLite applier's
    // `applyDelete` for the long version. A delete issued locally carries only
    // its key and goes through the UPDATE below, where the row exists by
    // construction.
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
      return this.count(
        this.qb
          .insertInto(schemaTable)
          .values({ ...row })
          .onConflict((oc) =>
            oc
              .columns(pkColumns as never[])
              .doUpdateSet((eb) =>
                Object.fromEntries(updateCols.map((c) => [c, eb.ref(`excluded.${c}`)])),
              )
              .where(sql.ref("excluded.updated_at"), ">", sql.ref(`${schemaTable}.updated_at`)),
          )
          .returning(WRITTEN)
          .compile(),
      );
    }

    let query = this.qb
      .updateTable(schemaTable)
      .set({ deleted_at: ts, updated_at: ts, node_id: nodeIdOf(ts, entry), ...recorded });
    for (const c of whereCols) {
      query = query.where(c, "=", where[c]);
    }
    // LWW guard: tombstone only rows the incoming timestamp supersedes.
    query = query.where((eb) => eb.or([eb("updated_at", "is", null), eb("updated_at", "<", ts)]));
    // Live rows only: deleting a tombstone again writes nothing, so the
    // deletion keeps its stamp.
    query = query.where("deleted_at", "is", null);
    if (conditions?.ifUpdatedAt !== undefined) {
      query = query.where("updated_at", "=", conditions.ifUpdatedAt);
    }
    return this.count(query.returning(WRITTEN).compile());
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
    const schemaTable = cloudAppTable(appId, table);
    // A missing table (app not installed here) reads as "nothing owed" rather
    // than an error, the same fail-safe direction getNodeWatermarks takes:
    // understating only causes a re-ship. That case is settled *here*, by
    // getNodeWatermarks returning {} so no author is planned — which is why
    // nothing below needs a catch for it.
    const scans = planNodeScans(await this.getNodeWatermarks(appId, table), peerWatermarks);
    try {
      const { rows, hasMore, truncated } = await collectSince<Record<string, unknown>>(
        scans,
        limit,
        async (scan, remaining) => {
          const result = await this.run(
            buildScanSinceForNode(this.qb, schemaTable, scan, remaining),
          );
          return result.rows;
        },
        (row) => deserializeHLC(row["updated_at"] as string),
      );
      return { rows: await this.toEntries(appId, table, rows), hasMore, truncated };
    } catch (err) {
      return { rows: [], hasMore: true, truncated: unread("scanSince", appId, table, scans, err) };
    }
  }

  /** See `ScanCapableApplier.measureSince`. Reads nothing when nothing waits. */
  async measureSince(
    appId: string,
    table: string,
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
    room: number,
  ): Promise<MeasuredPage> {
    const schemaTable = cloudAppTable(appId, table);
    const scans = planNodeScans(await this.getNodeWatermarks(appId, table), peerWatermarks);
    try {
      return await measureSince(scans, limit, room, async (scan, window) => {
        const { rows } = await this.run(
          buildMeasureSinceForNode(this.qb, schemaTable, scan, window),
        );
        return rows.map((row) => ({
          at: deserializeHLC(row["updated_at"] as string),
          bytes: Number(row[ROW_BYTES]),
        }));
      });
    } catch (err) {
      return { rows: [], truncated: unread("measureSince", appId, table, scans, err) };
    }
  }

  /** See `ScanCapableApplier.readThrough`. One statement for each author in `through`. */
  async readThrough(
    appId: string,
    table: string,
    peerWatermarks: Record<string, HLCTimestamp>,
    through: Record<string, HLCTimestamp>,
  ): Promise<AppSyncableRowEntry[]> {
    const rows: Record<string, unknown>[] = [];
    for (const scan of planNodeScans(through, peerWatermarks)) {
      const last = serializeHLC(through[scan.nodeId]!);
      const query = buildReadThroughForNode(this.qb, cloudAppTable(appId, table), scan, last);
      rows.push(...(await this.run(query)).rows);
    }
    return this.toEntries(appId, table, rows);
  }

  /**
   * Stored rows as they go on the wire. Converted before the row becomes a wire
   * entry, exactly as the SQLite side converts its booleans: what goes on the
   * wire is what the app sees. The driver returns a `bigint` as text, and a
   * declared one travels as a number.
   */
  private async toEntries(
    appId: string,
    table: string,
    rows: Record<string, unknown>[],
  ): Promise<AppSyncableRowEntry[]> {
    const declared = this.namespace.get(appId)?.tables.find((t) => t.name === table);
    const names = new Set(rows.flatMap((row) => Object.keys(row)));
    const info = declared && (await this.knowing(appId, declared, names));
    const pkColumns = info?.pkColumns ?? [];
    return fromPgRows(rows, this.convertersFor(appId, table))
      .map((row) => rowToWireEntry(appId, table, row, pkColumns, deserializeHLC, info))
      .filter((entry): entry is AppSyncableRowEntry => entry !== null);
  }

  /**
   * See `ScanCapableApplier.readRows`. One read for each table finds the wanted
   * rows and their sizes. The rows then follow in groups that fit into `room`,
   * and at least one at a time. A row takes up to 2 MB, and the function has
   * 256 MB for everything.
   */
  async *readRows(
    entries: readonly AppSyncableRowEntry[],
    wanted: (pushed: AppSyncableRowEntry, stored: HLCTimestamp) => boolean,
    room: () => number,
  ): AsyncGenerator<{ pushed: AppSyncableRowEntry; stored: AppSyncableRowEntry }> {
    interface Pushed {
      readonly entry: AppSyncableRowEntry;
      readonly key: Record<string, unknown>;
    }
    const byTable = new Map<AppSyncableTableInfo, { appId: string; pushed: Map<string, Pushed> }>();
    for (const entry of entries) {
      const { appId, table } = entry;
      const info = this.namespace.get(appId)?.tables.find((t) => t.name === table);
      const key = info && keyedWhereFor({ ...entry.where, ...entry.row }, info.pkColumns);
      if (!info || !key) continue;
      const read = byTable.get(info) ?? { appId, pushed: new Map<string, Pushed>() };
      read.pushed.set(storedRowKey(appId, table, info.pkColumns, key), { entry, key });
      byTable.set(info, read);
    }
    const tables = [];
    for (const [info, { appId, pushed }] of byTable) {
      const { name, pkColumns } = info;
      const converters = this.convertersFor(appId, name);
      const table = cloudAppTable(appId, name);
      // In the order of the push. Judged again after the second read, because a
      // row can change between the two.
      const read = async (asked: [string, Pushed][], columns: readonly string[] | "all") => {
        const keys = asked.map(([, { key }]) => key);
        const query = buildStoredRowsRead(this.qb, table, info, keys, columns, columns !== "all");
        const stored = new Map(
          fromPgRows((await this.run(query)).rows, converters).map((row) => [
            storedRowKey(appId, name, pkColumns, row),
            row,
          ]),
        );
        return asked.flatMap(([id, sent]) => {
          const row = stored.get(id);
          const won = row && wanted(sent.entry, deserializeHLC(row["updated_at"] as string));
          return won ? [{ asked: [id, sent] as [string, Pushed], row }] : [];
        });
      };
      tables.push({
        found: (await read([...pushed], ["updated_at"])).map(({ asked, row }) => ({
          asked,
          bytes: Number(row[ROW_BYTES]),
        })),
        read,
        /** The rows as {@link scanSince} sends them, also while an update adds a field. */
        toEntries: async (rows: Record<string, unknown>[]) => {
          const names = new Set(rows.flatMap((row) => Object.keys(row)));
          const known = await this.knowing(appId, info, names);
          return fromPgRows(rows, this.convertersFor(appId, name)).map((row) =>
            rowToWireEntry(appId, name, row, pkColumns, deserializeHLC, known),
          );
        },
      });
    }
    for (const { found, read, toEntries } of tables) {
      for (let start = 0, end = 0; start < found.length; start = end) {
        let left = room();
        do {
          left -= found[end]!.bytes;
          end += 1;
        } while (end < found.length && end - start < ROWS_PER_READ && found[end]!.bytes <= left);
        const group = found.slice(start, end).map(({ asked }) => asked);
        const won = await read(group, "all");
        const versions = await toEntries(won.map(({ row }) => row));
        for (const [i, stored] of versions.entries()) {
          if (stored) yield { pushed: won[i]!.asked[1].entry, stored };
        }
      }
    }
  }

  /**
   * See `ScanCapableApplier.bucketDigest`. Missing table → `[]`; a table that
   * exists and will not read **throws**, so the caller's `supported: false`
   * path can do its job.
   *
   * This used to swallow every error into `[]`, which is the same mistake
   * `scanSince` made: `[]` is the wire value for "this table holds nothing", not
   * for "I could not count it". A revoked GRANT then read as a lost library, in
   * whichever direction the digest comparison happened to run.
   */
  async bucketDigest(
    appId: string,
    table: string,
    prefixLength: number = DEFAULT_BUCKET_PREFIX_LENGTH,
  ): Promise<DigestBucket[]> {
    const schemaTable = cloudAppTable(appId, table);
    try {
      const result = await this.run(buildBucketDigest(this.qb, schemaTable, prefixLength));
      return toDigestBuckets(result.rows as Record<string, unknown>[]);
    } catch (err) {
      if (isMissingRelation(err)) return [];
      throw err;
    }
  }

  /**
   * See `ScanCapableApplier.getNodeWatermarks`. An app that is not installed
   * → `{}`; a watermark table that will not read **throws**.
   *
   * The distinction matters more here than the `{}` return suggests, because
   * `scanSince` plans its authors from this map: an unreadable table that
   * answered `{}` produced no scans, and the scan then reported "nothing owed,
   * every author complete" — the exact silent-loss shape `scanSince`'s own catch
   * was written to prevent, reached one frame earlier. The coverage report
   * would also say "nothing", and every requester would ship its whole
   * history. Throwing makes the transport report incomplete coverage instead,
   * so requesters merge upward.
   */
  async getNodeWatermarks(appId: string, table: string): Promise<Record<string, HLCTimestamp>> {
    // A table the app never declared holds nothing here.
    const ns = this.namespace.get(appId);
    if (ns && !ns.tables.some((t) => t.name === table)) return {};
    const channel = await this.channelWatermarks(appId);
    return { ...channel?.get(table) };
  }

  /** Every table's node watermarks on `appId`'s channel, read once between writes. */
  private async channelWatermarks(
    appId: string,
  ): Promise<Map<string, Record<string, HLCTimestamp>> | null> {
    if (this.watermarks.has(appId)) return this.watermarks.get(appId)!;
    let read: Map<string, Record<string, HLCTimestamp>> | null;
    try {
      read = await readAppWatermarks(this.client, this.qb, appId);
    } catch (err) {
      if (!isMissingRelation(err)) throw err;
      // The app isn't installed on this instance. Omitting its nodes only
      // understates the coverage watermark, which is the safe direction
      // (re-ship, idempotent LWW).
      if (!this.namespace.get(appId)) {
        read = null;
      } else {
        throw new Error(
          `app "${appId}" is installed but has no ${NODE_WATERMARKS_TABLE} table; reinstall it`,
          { cause: err },
        );
      }
    }
    this.watermarks.set(appId, read);
    return read;
  }

  /** Run a parsed query over the person's rows. See {@link runAppQuery}. */
  async runQuery(
    appId: string,
    table: string,
    query: ParsedQuery,
    options: BuildOptions = {},
  ): Promise<ParsedQueryResult> {
    return runAppQuery(
      {
        qb: this.qb,
        run: (compiled) => this.run(compiled),
        physicalName: (name) => cloudAppTable(appId, name),
        columnsOf: (name) => this.columnsOf(appId, name),
      },
      table,
      query,
      options,
    );
  }

  /** The value conversions a declared table's columns call for on this engine. */
  private convertersFor(appId: string, table: string) {
    return pgConvertersFor(this.columnsOf(appId, table));
  }

  /** A declared table's columns, or undefined when the namespace does not hold it. */
  private columnsOf(appId: string, table: string) {
    return this.namespace.get(appId)?.tables.find((t) => t.name === table)?.columns;
  }
}

/**
 * The ceilings of a table whose read failed. A read that failed part-way has
 * enumerated nothing it can vouch for, and `truncated: {}` is the wire value
 * for the opposite — "every author complete, no ceiling". Returning that lets
 * the round ship rows whose HLCs sit above the ones this read never reached,
 * which is the exact silent-loss shape `round-cut.ts` exists to prevent. Every
 * planned author therefore gets a `null` ceiling.
 */
function unread(
  method: string,
  appId: string,
  table: string,
  scans: readonly NodeScan[],
  err: unknown,
): Record<string, HLCTimestamp | null> {
  console.warn(`[app-syncable] ${method} failed for ${appId}.${table}: ${(err as Error).message}`);
  return Object.fromEntries(scans.map((scan) => [scan.nodeId, null]));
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

/**
 * The stamp an entry's write lands, by the same rules the branches above
 * write `updated_at`.
 */
function writtenStampOf(entry: AppSyncableRowEntry): WrittenStamp {
  const updatedAt = entry.row?.["updated_at"];
  const stamp = typeof updatedAt === "string" ? updatedAt : serializeHLC(entry.timestamp);
  return { nodeId: nodeIdOf(stamp, entry), stamp };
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

// The wire-entry shape is shared with the SQLite applier — see
// `storage-adapter/src/database/app-syncable-rows.ts`. It was duplicated here,
// and both copies emitted keyless tombstones.
