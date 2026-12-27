import type { RawDatabase } from "@starkeep/storage-adapter";
import { nextCursorFrom } from "@starkeep/storage-adapter";
import type {
  Category,
  DataRecord,
  HLCTimestamp,
  MetadataRow,
  RecordLabel,
  StarkeepId,
} from "@starkeep/protocol-primitives";
import {
  serializeHLC,
  deserializeHLC,
  getCategory,
  isKnownType,
  sqliteMetadataTableName,
  typeCategory,
  METADATA_DISCRIMINANT_COLUMN,
  METADATA_DELETED_AT_COLUMN,
  LOCAL_TABLES,
} from "@starkeep/protocol-primitives";
import type {
  DatabaseAdapter,
  Query,
  QueryResult,
  BatchOperation,
  BatchResult,
  Transaction,
  LabelUpsert,
  LabelRetraction,
  LabelValueReplacement,
  FindByLabelQuery,
  FindByLabelResult,
  StoredAvailability,
  RecordTypeCount,
} from "@starkeep/storage-adapter";
import {
  StorageError,
  TransactionError,
  buildAppAggregateQuery,
  buildAppRowQuery,
  collectAggregatePage,
  collectRowPage,
  commonDataQueryExcludesSoftDeleted,
  commonDataQuerySchema,
  commonDataQueryTableName,
  SQLITE_APP_QUERY_DIALECT,
  type ParsedQuery,
  type ParsedQueryResult,
  type CommonDataQueryTarget,
  type WhereClause,
  type SoftDeletedScope,
  buildGetLabel,
  buildBucketDigest,
  buildScanSinceForNode,
  buildNodeWatermarks,
  collectSince,
  mergeDigestBuckets,
  planNodeScans,
  toDigestBuckets,
  DEFAULT_BUCKET_PREFIX_LENGTH,
  type DigestBucket,
  type SincePage,
  buildChangeMarks,
  buildChangeScan,
  collectChanges,
  type ChangeMarks,
  type ChangeScope,
  type ChangesPage,
  buildLabelRetraction,
  buildLabelValueReplacementTombstone,
  buildLabelSnapshotUpsert,
  buildLabelSnapshotUpserts,
  buildLabelUpserts,
  buildLabelUpsert,
  buildLabelsByRecordIds,
  buildQueryLabels,
  buildTombstoneLabelsForRecord,
  buildRestoreLabelsForRecord,
  groupLabelsByRecordId,
  emptyLabelPage,
  LABEL_QUERY_TARGET,
  labelPageFrom,
  planFindByLabel,
  paginateLabelScan,
  rowToLabel,
  type LabelDialect,
  type LabelKey,
  type LabelRow,
} from "@starkeep/storage-adapter";
import { sql as kSql } from "kysely";
import { recordToRow, rowToRecord, type SqliteRow } from "./serialization.js";
import {
  buildCountQuery,
  buildSelectQuery,
  buildTypeCountsQuery,
  compiler as qb,
  RECORD_DIALECT,
} from "./query-builder.js";
import {
  migrateLocalStore,
  type LocalMigrateOptions,
  type LocalMigrateResult,
} from "./migrations/runner.js";
import { booleanColumnNames, fromSqliteRows, toSqliteParam } from "./row-values.js";

export interface SqliteDatabaseAdapterOptions {
  path: string | ":memory:";
  /**
   * How to open the connection, and how to close it.
   *
   * Injected so a second SQLite driver can back this adapter rather than
   * duplicating it. Everything below this line already speaks only
   * {@link RawDatabase} — `exec` and `prepare` — which is what item 10
   * established; opening the connection was the single remaining line that
   * named `node:sqlite`, and it is the one thing that genuinely cannot be
   * driver-agnostic.
   *
   * **Required, and deliberately without a default.** It used to default to
   * `node:sqlite`, which meant this module imported it statically — and a static
   * `node:` import at module scope makes the whole package unbundleable on React
   * Native, whatever driver the caller then passes. The Node driver now lives at
   * `@starkeep/storage-sqlite/node`, so a Node caller writes one extra import
   * and a handset can bundle this file at all.
   *
   * A default that only works on some platforms is worse than no default: it
   * fails at bundle time, far from the line that chose it.
   *
   * React Native passes an op-sqlite driver; see `src/db/op-sqlite-driver.ts` in
   * the `starkeep-apps` photos-mobile app for why that one emulates `prepare()`
   * rather than using op-sqlite's prepared statements.
   */
  driver: SqliteDriver;
  /**
   * How `init` runs the store's migrations (STA-295): the build to record,
   * an app's own migrations, where to copy the store before a breaking
   * migration, and where progress goes. `init` throws the runner's
   * `MigrationError` when the store is refused or a migration fails.
   */
  migrate?: LocalMigrateOptions;
}

export interface SqliteDriver {
  open(path: string): RawDatabase;
  /**
   * Separate from the connection because `RawDatabase` deliberately does not
   * carry `close()`. Consumers of a connection have no business closing it —
   * only whoever opened it does, which is this adapter.
   */
  close(db: RawDatabase): void;
}

/**
 * How labels are spelled on this backend: the table is flat-named, SQLite
 * having no schemas. That is now the only difference — null ordering used to be
 * a second one, and stopped being with `value` NOT NULL. Everything else about
 * label SQL lives in `@starkeep/storage-adapter`.
 */
const AVAILABILITY = LOCAL_TABLES.objectAvailability;

/** The stored row shape, mapped back to the flat domain type at the boundary. */
interface AvailabilityRow {
  object_storage_key: string;
  state: string;
  tier: string | null;
  expected_latency_hours: number | null;
  ready_at_ms: number | null;
  restored_until_ms: number | null;
  observed_at_ms: number;
}

function rowToAvailability(row: AvailabilityRow): StoredAvailability {
  return {
    objectStorageKey: row.object_storage_key,
    state: row.state as StoredAvailability["state"],
    tier: row.tier,
    expectedLatencyHours: row.expected_latency_hours,
    readyAtMs: row.ready_at_ms,
    restoredUntilMs: row.restored_until_ms,
    observedAtMs: row.observed_at_ms,
  };
}

/** The newest change of each writer that has one. */
function marksFromRows(
  rows: ReadonlyArray<{ node_id: string; max_updated_at: string | null }>,
): Record<string, HLCTimestamp> {
  return Object.fromEntries(
    rows.flatMap((r) =>
      r.max_updated_at === null ? [] : [[r.node_id, deserializeHLC(r.max_updated_at)]],
    ),
  );
}

const LABELS: LabelDialect = {
  table: LOCAL_TABLES.recordLabels,
};

const RECORDS = LOCAL_TABLES.records;

/** Ends a batch whose `putSnapshot` found another row. */
class GuardFailed extends Error {}

export class SqliteDatabaseAdapter implements DatabaseAdapter {
  private database: RawDatabase | null = null;
  /** What `init`'s migrations did, or null before `init`. */
  migrationResult: LocalMigrateResult | null = null;
  private readonly options: SqliteDatabaseAdapterOptions;
  private readonly driver: SqliteDriver;

  constructor(options: SqliteDatabaseAdapterOptions) {
    this.options = options;
    this.driver = options.driver;
  }

  async init(): Promise<void> {
    if (this.database) return;
    // Note what is *not* here: creating the parent directory. That used to be
    // an unconditional `mkdirSync`, which is Node's filesystem — a phone has no
    // such thing, and its database location is the driver's business rather
    // than a path this layer may create. "How a connection comes into being"
    // includes "making sure there is somewhere to put it", so both belong to
    // the driver together.
    const database = this.driver.open(this.options.path);
    try {
      this.migrationResult = migrateLocalStore(database, this.options.migrate);
    } catch (err) {
      this.driver.close(database);
      throw err;
    }
    this.database = database;
  }

  async close(): Promise<void> {
    if (this.database) this.driver.close(this.database);
    this.database = null;
  }

  async healthCheck(): Promise<boolean> {
    if (!this.database) return false;
    try {
      this.database.prepare(kSql`SELECT 1`.compile(qb).sql).get();
      return true;
    } catch {
      return false;
    }
  }

  private getDatabase(): RawDatabase {
    if (!this.database) throw new StorageError("Database not initialized. Call init() first.");
    return this.database;
  }

  /**
   * The raw SQLite connection, so sibling subsystems (the sync engine's change
   * log and state store, the resident set) can create side tables in the same
   * database file. Only valid after `init()`.
   *
   * Typed as {@link RawDatabase} rather than `DatabaseSync`: returning the
   * concrete Node type is what made a second driver impossible, since every
   * consumer was then nailed to `node:sqlite`, which React Native does not
   * have. `DatabaseSync` satisfies the narrower interface structurally, so
   * nothing about this connection changes — only what callers may reach for.
   */
  getRawDatabase(): RawDatabase {
    return this.getDatabase();
  }

  // The casts these three used to carry named `DatabaseSync["prepare"]` to
  // borrow node:sqlite's parameter types. `RawStatement` declares `unknown[]`
  // directly, so they were already no-ops — and they were the last thing in
  // this file referring to a concrete driver.
  //
  // All three map their parameters through `toSqliteParam`, which is what makes
  // `row-values.ts`'s claim true — every bind on this connection, reads and
  // writes alike. It was true only of the query path until 2026-09-10, so a
  // declared `boolean` written through `putMetadata` reached the driver as a
  // JavaScript boolean and threw "Provided value cannot be bound to SQLite
  // parameter". Nothing had exercised it because no metadata column was a
  // boolean until `exif_present`.
  private runStmt(sql: string, ...params: unknown[]): void {
    this.getDatabase()
      .prepare(sql)
      .run(...params.map(toSqliteParam));
  }

  private getRow<T = SqliteRow>(sql: string, ...params: unknown[]): T | undefined {
    return this.getDatabase()
      .prepare(sql)
      .get(...params.map(toSqliteParam)) as T | undefined;
  }

  private allRows<T = SqliteRow>(sql: string, ...params: unknown[]): T[] {
    return this.getDatabase()
      .prepare(sql)
      .all(...params.map(toSqliteParam)) as T[];
  }

  async put(record: DataRecord): Promise<void> {
    this.upsertRecord(record, "always");
  }

  async putSnapshot(
    record: DataRecord,
    options: { readonly replaces: HLCTimestamp | null },
  ): Promise<boolean> {
    return this.upsertRecord(record, options.replaces);
  }

  /**
   * One upsert statement. `onto` says which existing row it replaces: any, the
   * one with exactly this `updated_at`, or none for null (see
   * `DatabaseAdapter.putSnapshot`). The result says whether a row was written.
   */
  private upsertRecord(record: DataRecord, onto: "always" | HLCTimestamp | null): boolean {
    const row = recordToRow(record);
    const updateColumns = Object.keys(row).filter((column) => column !== "id");
    const query = qb
      .insertInto(LOCAL_TABLES.records)
      .values({ ...row })
      .onConflict((oc) => {
        if (onto === null) return oc.column("id").doNothing();
        const update = oc
          .column("id")
          .doUpdateSet((eb) =>
            Object.fromEntries(
              updateColumns.map((column) => [column, eb.ref(`excluded.${column}`)]),
            ),
          );
        if (onto === "always") return update;
        return update.where(`${LOCAL_TABLES.records}.updated_at`, "=", serializeHLC(onto));
      })
      .returning("id")
      .compile();
    return this.allRows(query.sql, ...query.parameters).length > 0;
  }

  async get(id: StarkeepId): Promise<DataRecord | null> {
    const query = qb.selectFrom(LOCAL_TABLES.records).selectAll().where("id", "=", id).compile();
    const row = this.getRow<SqliteRow>(query.sql, ...query.parameters);
    return row ? rowToRecord(row) : null;
  }

  async delete(id: StarkeepId, hlc: HLCTimestamp): Promise<void> {
    this.deleteRecord(id, hlc);
  }

  private deleteRecord(id: StarkeepId, hlc: HLCTimestamp): void {
    const ts = serializeHLC(hlc);
    const query = qb
      .updateTable(LOCAL_TABLES.records)
      // A tombstone frees its stand-in slot, the same rule `standInSlot`
      // applies on a full-row write.
      .set((eb) => ({
        deleted_at: ts,
        updated_at: ts,
        node_id: hlc.nodeId,
        stand_in_slot: null,
        // Moves with `updated_at`, so `live_since` still counts. A row that
        // older code changed keeps its mismatch.
        live_since_as_of: eb
          .case()
          .when("live_since_as_of", "=", eb.ref("updated_at"))
          .then(ts)
          .else(eb.ref("live_since_as_of"))
          .end(),
      }))
      .where("id", "=", id)
      .compile();
    this.runStmt(query.sql, ...query.parameters);
  }

  async getNodeWatermarks(): Promise<Record<string, HLCTimestamp>> {
    // Index-only on (node_id, updated_at). See `buildNodeWatermarks`.
    const watermarksQuery = buildNodeWatermarks(qb, RECORDS);
    return marksFromRows(this.allRows(watermarksQuery.sql));
  }

  async querySince(
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
  ): Promise<SincePage<DataRecord>> {
    const scans = planNodeScans(await this.getNodeWatermarks(), peerWatermarks);
    const { rows, hasMore, truncated } = await collectSince<SqliteRow>(
      scans,
      limit,
      async (scan, remaining) => {
        const compiled = buildScanSinceForNode(qb, RECORDS, scan, remaining);
        return this.allRows<SqliteRow>(compiled.sql, ...compiled.parameters);
      },
      (row) => deserializeHLC(row["updated_at"] as string),
    );
    return { rows: rows.map(rowToRecord), hasMore, truncated };
  }

  async queryChanges(
    since: ChangeMarks | null,
    limit: number,
    scope: ChangeScope,
  ): Promise<ChangesPage> {
    return collectChanges(
      since,
      limit,
      async () => {
        const compiled = buildChangeMarks(qb, RECORDS, scope.types);
        return marksFromRows(this.allRows(compiled.sql, ...compiled.parameters));
      },
      async (scan, remaining) => {
        const compiled = buildChangeScan(qb, RECORD_DIALECT, scan, scope, remaining);
        return this.allRows<SqliteRow>(compiled.sql, ...compiled.parameters).map(rowToRecord);
      },
    );
  }

  async queryLabelsSince(
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
  ): Promise<SincePage<RecordLabel>> {
    const scans = planNodeScans(await this.getLabelNodeWatermarks(), peerWatermarks);
    const { rows, hasMore, truncated } = await collectSince<LabelRow>(
      scans,
      limit,
      async (scan, remaining) => {
        const compiled = buildScanSinceForNode(qb, LABELS.table, scan, remaining);
        return this.allRows<LabelRow>(compiled.sql, ...compiled.parameters);
      },
      (row) => deserializeHLC(row["updated_at"] as string),
    );
    return { rows: rows.map(rowToLabel), hasMore, truncated };
  }

  async bucketDigest(prefixLength: number = DEFAULT_BUCKET_PREFIX_LENGTH): Promise<DigestBucket[]> {
    // Records and labels together: they are one channel and one coverage
    // watermark, so a digest over only half of it would report agreement while
    // a label was missing.
    const out: DigestBucket[] = [];
    for (const table of [RECORDS, LABELS.table]) {
      const compiled = buildBucketDigest(qb, table, prefixLength);
      out.push(
        ...toDigestBuckets(
          this.allRows<Record<string, unknown>>(compiled.sql, ...compiled.parameters),
        ),
      );
    }
    return mergeDigestBuckets(out);
  }

  async query(query: Query): Promise<QueryResult> {
    const { sql, params } = buildSelectQuery(query);
    const rows = this.allRows<SqliteRow & Record<string, unknown>>(sql, ...params);

    const limit = query.limit;
    const hasMore = limit ? rows.length > limit : false;
    const resultRows = hasMore ? rows.slice(0, limit) : rows;

    return {
      records: resultRows.map(rowToRecord),
      // Cut from the row itself, ordering values and all — see `nextCursorFrom`.
      // The page carries those values back under reserved aliases precisely so
      // this does not have to recompute what the database ordered on.
      nextCursor: hasMore ? nextCursorFrom(query, resultRows[resultRows.length - 1]) : null,
      hasMore,
    };
  }

  async countRecords(query: Query): Promise<number> {
    const { sql, params } = buildCountQuery(query);
    const row = this.getRow<{ total: number }>(sql, ...params);
    return row?.total ?? 0;
  }

  async countRecordsByType(query: Query): Promise<RecordTypeCount[]> {
    const { sql, params } = buildTypeCountsQuery(query);
    const rows = this.allRows<{
      type: string;
      count: number;
      latest_updated_at: string | null;
    }>(sql, ...params);
    return rows.map((row) => ({
      type: row.type,
      count: Number(row.count),
      latestUpdatedAt: row.latest_updated_at,
    }));
  }

  /**
   * See `DatabaseAdapter.queryCommonData`. Compiled by the same builder the
   * app-syncable plane uses, against the table the target names on this engine.
   */
  async queryCommonData(
    target: CommonDataQueryTarget,
    query: ParsedQuery,
    options: {
      readonly serverWhere?: readonly WhereClause[];
      readonly softDeleted?: SoftDeletedScope;
    } = {},
  ): Promise<ParsedQueryResult> {
    const schema = commonDataQuerySchema(target);
    const table = commonDataQueryTableName(target, "sqlite");
    const build = {
      serverWhere: options.serverWhere,
      excludeSoftDeleted: commonDataQueryExcludesSoftDeleted(target),
      ...(options.softDeleted ? { softDeleted: options.softDeleted } : {}),
    };
    // Only the metadata tables declare one today (model3d's two flags), but
    // asking the schema rather than the target is what keeps a column added
    // later from reading back as 0 and 1 from this engine alone.
    const booleans = booleanColumnNames(schema.columns);

    if (query.mode === "aggregate") {
      const compiled = buildAppAggregateQuery(qb, table, query, SQLITE_APP_QUERY_DIALECT, build);
      return collectAggregatePage(query, fromSqliteRows(this.selectCompiled(compiled), booleans));
    }
    const compiled = buildAppRowQuery(qb, table, query, build);
    // Converted before the page is collected rather than after, so the page
    // token is cut from the same representation the rows carry.
    return collectRowPage(query, fromSqliteRows(this.selectCompiled(compiled), booleans));
  }

  /** Bind and run a compiled SELECT, adapting values SQLite cannot bind. */
  private selectCompiled(compiled: {
    sql: string;
    parameters: readonly unknown[];
  }): Record<string, unknown>[] {
    return this.allRows<Record<string, unknown>>(
      compiled.sql,
      ...compiled.parameters.map(toSqliteParam),
    );
  }

  async batch(operations: readonly BatchOperation[]): Promise<BatchResult> {
    try {
      const labels = this.inTransaction(() => operations.flatMap((o) => this.write(o)));
      return { stored: true, labels };
    } catch (error) {
      if (error instanceof GuardFailed) return { stored: false, labels: [] };
      throw error;
    }
  }

  /**
   * Run `write` in one transaction. Synchronous by design: every caller in the
   * process shares this connection, so a transaction that waits would take in
   * the writes of others, and undo them with its own.
   */
  private inTransaction<T>(write: () => T): T {
    const database = this.getDatabase();
    database.exec("BEGIN");
    try {
      const result = write();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // After some errors, such as a full disk, SQLite has ended the
        // transaction itself. The caller needs the first error.
      }
      throw error;
    }
  }

  /** Run one operation of a batch, and return the labels that a `putLabels` wrote. */
  private write(operation: BatchOperation): RecordLabel[] {
    switch (operation.type) {
      case "put":
        this.upsertRecord(operation.record, "always");
        return [];
      case "putSnapshot":
        if (!this.upsertRecord(operation.record, operation.replaces)) throw new GuardFailed();
        return [];
      case "delete":
        this.deleteRecord(operation.id, operation.hlc);
        return [];
      case "putMetadata":
        this.upsertMetadata(operation.recordType, operation.row);
        return [];
      case "tombstoneMetadata":
        this.setMetadataTombstone(
          operation.typeId,
          operation.recordId,
          serializeHLC(operation.hlc),
        );
        return [];
      case "restoreMetadata":
        this.setMetadataTombstone(operation.typeId, operation.recordId, null);
        return [];
      case "putLabels":
        return buildLabelSnapshotUpserts(qb, LABELS, operation.labels).flatMap((query) =>
          this.allRows<LabelRow>(query.sql, ...query.parameters).map(rowToLabel),
        );
      case "upsertLabels":
        for (const query of buildLabelUpserts(qb, LABELS, operation.labels)) {
          this.runCompiled(query);
        }
        return [];
      case "retractLabels":
        this.retract(operation.retractions);
        return [];
      case "replaceLabelValues":
        this.replaceValues(operation.replacements);
        return [];
      case "tombstoneLabels":
        this.runCompiled(
          buildTombstoneLabelsForRecord(qb, LABELS, operation.recordId, operation.hlc),
        );
        return [];
      case "restoreLabels":
        this.runCompiled(
          buildRestoreLabelsForRecord(
            qb,
            LABELS,
            operation.recordId,
            operation.deletedAt,
            operation.hlc,
          ),
        );
        return [];
    }
  }

  private runCompiled(query: { sql: string; parameters: readonly unknown[] }): void {
    this.runStmt(query.sql, ...query.parameters);
  }

  async transaction<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> {
    this.getDatabase().exec("SAVEPOINT starkeep_tx");
    try {
      const transaction: Transaction = {
        put: async (record) => this.put(record),
        get: async (id) => this.get(id),
        delete: async (id, hlc) => this.delete(id, hlc),
        query: async (query) => this.query(query),
      };
      const result = await callback(transaction);
      this.getDatabase().exec("RELEASE SAVEPOINT starkeep_tx");
      return result;
    } catch (error) {
      this.getDatabase().exec("ROLLBACK TO SAVEPOINT starkeep_tx");
      this.getDatabase().exec("RELEASE SAVEPOINT starkeep_tx");
      throw new TransactionError("Transaction failed", error);
    }
  }

  async putMetadata(recordType: string, row: MetadataRow): Promise<void> {
    this.upsertMetadata(recordType, row);
  }

  private upsertMetadata(recordType: string, row: MetadataRow): void {
    const table = sqliteMetadataTableName(recordType);
    const values = metadataValues(recordType, row);
    const updateColumns = Object.keys(values).filter((c) => c !== "record_id");
    const query = qb
      .insertInto(table)
      .values(values)
      .onConflict((oc) =>
        updateColumns.length > 0
          ? oc
              .column("record_id")
              .doUpdateSet((eb) =>
                Object.fromEntries(updateColumns.map((c) => [c, eb.ref(`excluded.${c}`)])),
              )
          : oc.column("record_id").doNothing(),
      )
      .compile();
    this.runStmt(query.sql, ...query.parameters);
  }

  async getMetadata(typeId: string, recordId: StarkeepId): Promise<MetadataRow | null> {
    const table = sqliteMetadataTableName(typeId);
    const query = qb.selectFrom(table).selectAll().where("record_id", "=", recordId).compile();
    const row = this.getRow<Record<string, unknown>>(query.sql, ...query.parameters);
    if (!row) return null;
    return columnsToMetadataRow(recordId, typeId, row);
  }

  async getMetadataByIds(
    typeId: string,
    recordIds: StarkeepId[],
  ): Promise<Map<StarkeepId, MetadataRow>> {
    const result = new Map<StarkeepId, MetadataRow>();
    if (recordIds.length === 0) return result;
    const table = sqliteMetadataTableName(typeId);
    const query = qb.selectFrom(table).selectAll().where("record_id", "in", recordIds).compile();
    const rows = this.allRows<Record<string, unknown>>(query.sql, ...query.parameters);
    for (const row of rows) {
      const recordId = row["record_id"] as StarkeepId;
      result.set(recordId, columnsToMetadataRow(recordId, typeId, row));
    }
    return result;
  }

  async deleteMetadata(typeId: string, recordId: StarkeepId): Promise<void> {
    const table = sqliteMetadataTableName(typeId);
    const query = qb.deleteFrom(table).where("record_id", "=", recordId).compile();
    this.runStmt(query.sql, ...query.parameters);
  }

  async tombstoneMetadata(typeId: string, recordId: StarkeepId, hlc: HLCTimestamp): Promise<void> {
    this.setMetadataTombstone(typeId, recordId, serializeHLC(hlc));
  }

  async restoreMetadata(typeId: string, recordId: StarkeepId): Promise<void> {
    this.setMetadataTombstone(typeId, recordId, null);
  }

  private setMetadataTombstone(typeId: string, recordId: StarkeepId, value: string | null): void {
    const table = sqliteMetadataTableName(typeId);
    const query = qb
      .updateTable(table)
      .set({ [METADATA_DELETED_AT_COLUMN]: value })
      .where("record_id", "=", recordId)
      .compile();
    this.runStmt(query.sql, ...query.parameters);
  }

  // ---- Cross-app record labels -------------------------------------------
  //
  // The SQL for all of these is built in `@starkeep/storage-adapter`, shared
  // with the DSQL adapter: same columns, same ON CONFLICT set, same cursor
  // predicate, same paging. Only the table name is this backend's business,
  // and it lives in LABELS above.

  async upsertLabels(labels: LabelUpsert[]): Promise<void> {
    if (labels.length === 0) return;
    const query = buildLabelUpsert(qb, LABELS, labels);
    this.runStmt(query.sql, ...query.parameters);
  }

  async retractLabels(retractions: LabelRetraction[]): Promise<void> {
    this.retract(retractions);
  }

  private retract(retractions: readonly LabelRetraction[]): void {
    for (const r of retractions) this.runCompiled(buildLabelRetraction(qb, LABELS, r));
  }

  async replaceLabelValues(replacements: LabelValueReplacement[]): Promise<void> {
    if (replacements.length === 0) return;
    // Tombstone-then-upsert per key, all in one transaction: a reader must never
    // see the moment where the old values are gone and the new ones are not yet
    // there, which for a single-valued key is the key appearing to be unset.
    this.inTransaction(() => this.replaceValues(replacements));
  }

  private replaceValues(replacements: readonly LabelValueReplacement[]): void {
    for (const r of replacements) {
      this.runCompiled(buildLabelValueReplacementTombstone(qb, LABELS, r));
      if (r.values.length === 0) continue;
      this.runCompiled(
        buildLabelUpsert(
          qb,
          LABELS,
          r.values.map((value) => ({
            recordId: r.recordId,
            appId: r.appId,
            key: r.key,
            value,
            recordType: r.recordType,
            hlc: r.hlc,
          })),
        ),
      );
    }
  }

  async getLabelsByRecordIds(recordIds: StarkeepId[]): Promise<Map<StarkeepId, RecordLabel[]>> {
    if (recordIds.length === 0) return new Map();
    const query = buildLabelsByRecordIds(qb, LABELS, recordIds);
    return groupLabelsByRecordId(this.allRows<LabelRow>(query.sql, ...query.parameters));
  }

  /**
   * The reverse label read, run through the query grammar — see
   * `label-find.ts`. The grant rides in as `serverWhere` rather than as one of
   * the caller's own predicates, which is the separation every other common-data
   * query draws.
   */
  async findByLabel(query: FindByLabelQuery): Promise<FindByLabelResult> {
    // `null` means the query cannot match anything — a caller with no readable
    // types — so there is nothing to ask the database.
    const plan = planFindByLabel(query);
    if (!plan) return emptyLabelPage();
    return labelPageFrom(
      await this.queryCommonData(LABEL_QUERY_TARGET, plan.query, {
        serverWhere: plan.serverWhere,
      }),
    );
  }

  // ---- Label sync ---------------------------------------------------------

  async putLabel(label: RecordLabel): Promise<boolean> {
    const query = buildLabelSnapshotUpsert(qb, LABELS, label);
    return this.allRows(query.sql, ...query.parameters).length > 0;
  }

  async getLabel(
    recordId: StarkeepId,
    appId: string,
    key: string,
    value: string,
  ): Promise<RecordLabel | null> {
    const query = buildGetLabel(qb, LABELS, recordId, appId, key, value);
    const row = this.getRow<LabelRow>(query.sql, ...query.parameters);
    return row ? rowToLabel(row) : null;
  }

  async getLabels(keys: readonly LabelKey[]): Promise<RecordLabel[]> {
    const found: RecordLabel[] = [];
    for (const l of keys) {
      const label = await this.getLabel(l.recordId, l.appId, l.key, l.value);
      if (label) found.push(label);
    }
    return found;
  }

  async queryLabels(query: { limit?: number; cursor?: string }): Promise<{
    labels: RecordLabel[];
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    const compiled = buildQueryLabels(qb, LABELS, query);
    const rows = this.allRows<LabelRow>(compiled.sql, ...compiled.parameters);
    return paginateLabelScan(rows, query.limit);
  }

  async getLabelNodeWatermarks(): Promise<Record<string, HLCTimestamp>> {
    const query = buildNodeWatermarks(qb, LABELS.table);
    const rows = this.allRows<{ node_id: string; max_updated_at: string }>(query.sql);
    const out: Record<string, HLCTimestamp> = {};
    for (const row of rows) out[row.node_id] = deserializeHLC(row.max_updated_at);
    return out;
  }

  // ---- Object availability ------------------------------------------------

  async getAvailability(objectStorageKeys: string[]): Promise<Map<string, StoredAvailability>> {
    const out = new Map<string, StoredAvailability>();
    if (objectStorageKeys.length === 0) return out;
    const compiled = qb
      .selectFrom(AVAILABILITY)
      .selectAll()
      .where("object_storage_key", "in", objectStorageKeys)
      .compile();
    const rows = this.allRows<AvailabilityRow>(compiled.sql, ...compiled.parameters);
    for (const row of rows) out.set(row.object_storage_key, rowToAvailability(row));
    return out;
  }

  async putAvailability(row: StoredAvailability): Promise<void> {
    const compiled = qb
      .insertInto(AVAILABILITY)
      .values({
        object_storage_key: row.objectStorageKey,
        state: row.state,
        tier: row.tier,
        expected_latency_hours: row.expectedLatencyHours,
        ready_at_ms: row.readyAtMs,
        restored_until_ms: row.restoredUntilMs,
        observed_at_ms: row.observedAtMs,
      })
      .onConflict((oc) =>
        oc.column("object_storage_key").doUpdateSet((eb) => ({
          state: eb.ref("excluded.state"),
          tier: eb.ref("excluded.tier"),
          expected_latency_hours: eb.ref("excluded.expected_latency_hours"),
          ready_at_ms: eb.ref("excluded.ready_at_ms"),
          restored_until_ms: eb.ref("excluded.restored_until_ms"),
          observed_at_ms: eb.ref("excluded.observed_at_ms"),
        })),
      )
      .compile();
    this.runStmt(compiled.sql, ...compiled.parameters);
  }

  async countRestoringObjects(): Promise<{ objectCount: number; bytes: number }> {
    // Joined to records for the byte total: availability is keyed by object,
    // and only the record row knows how big the object is.
    const compiled = qb
      .selectFrom(AVAILABILITY)
      .innerJoin(
        LOCAL_TABLES.records,
        `${LOCAL_TABLES.records}.object_storage_key`,
        `${AVAILABILITY}.object_storage_key`,
      )
      .select(({ fn }) => [
        fn.count<number>(`${AVAILABILITY}.object_storage_key`).as("object_count"),
        fn.sum<number>(`${LOCAL_TABLES.records}.size_bytes`).as("bytes"),
      ])
      .where(`${AVAILABILITY}.state`, "=", kSql.lit("restoring"))
      .compile();
    const row = this.getRow<{ object_count: number; bytes: number | null }>(
      compiled.sql,
      ...compiled.parameters,
    );
    return { objectCount: row?.object_count ?? 0, bytes: row?.bytes ?? 0 };
  }

  async tombstoneLabelsForRecord(recordId: StarkeepId, hlc: HLCTimestamp): Promise<void> {
    const query = buildTombstoneLabelsForRecord(qb, LABELS, recordId, hlc);
    this.runStmt(query.sql, ...query.parameters);
  }

  async restoreLabelsForRecord(
    recordId: StarkeepId,
    deletedAt: HLCTimestamp,
    hlc: HLCTimestamp,
  ): Promise<void> {
    const query = buildRestoreLabelsForRecord(qb, LABELS, recordId, deletedAt, hlc);
    this.runStmt(query.sql, ...query.parameters);
  }
}

/**
 * One stored metadata row, with SQLite's integers turned back into the booleans
 * the column declares.
 *
 * The read half of the boolean boundary, for the same reason as
 * `fromSqliteRows`: DSQL returns `true` and SQLite returns `1` for the same
 * logical row, and a metadata row rides the sync wire in whatever shape its
 * engine returned. Without this, `exif_present` would mean two things depending
 * on which node answered.
 */
function columnsToMetadataRow(
  recordId: StarkeepId,
  typeId: string,
  columns: Record<string, unknown>,
): MetadataRow {
  const category = typeCategory(typeId) ?? (typeId as Category);
  const booleans = booleanColumnNames(getCategory(category)?.metadataColumns);
  const row: MetadataRow = { recordId };
  for (const [key, value] of Object.entries(columns)) {
    // `deleted_at` is the server's, like the discriminant: a caller reading a
    // metadata row has no business seeing it, and nothing on the wire carries it.
    if (key === "record_id" || key === METADATA_DELETED_AT_COLUMN) continue;
    row[key] = booleans?.has(key) && typeof value === "number" ? value !== 0 : value;
  }
  return row;
}

/**
 * The values to write, with the grant discriminant derived from `recordType`.
 *
 * `recordType` is the record's own `<category>/<format>` id, not a bare
 * category, and a bare one is refused here rather than stored. A metadata row
 * labelled with the wrong discriminant is readable by the wrong app, so a
 * caller that had only a category has lost the thing this column exists to
 * carry and must go and read the record's type.
 *
 * Never taken from `row`: metadata rides the wire as a sync passenger, and a
 * peer supplying this column would be asserting who may read the row. See
 * METADATA_DISCRIMINANT_COLUMN.
 */
function metadataValues(recordType: string, row: MetadataRow): Record<string, unknown> {
  if (!isKnownType(recordType)) {
    throw new StorageError(
      `putMetadata needs the record's own type, not "${recordType}": the ` +
        `${METADATA_DISCRIMINANT_COLUMN} column gates every read of this row`,
    );
  }
  const values: Record<string, unknown> = {
    record_id: row.recordId,
    [METADATA_DISCRIMINANT_COLUMN]: recordType,
    // Writing metadata asserts the row is live. Without this an app re-reporting
    // a restored record's dimensions would write into a row still carrying its
    // tombstone, and the one read that filters on the stamp would keep answering
    // nothing. Server-owned either way: a wire row carrying it is ignored below.
    [METADATA_DELETED_AT_COLUMN]: null,
  };
  for (const [key, value] of Object.entries(row)) {
    // `recordId` is spelled `record_id` above, and the discriminant is the
    // server's to set — a wire row carrying one is ignored, not honoured.
    if (
      key === "recordId" ||
      key === METADATA_DISCRIMINANT_COLUMN ||
      key === METADATA_DELETED_AT_COLUMN
    ) {
      continue;
    }
    values[key] = value;
  }
  return values;
}
