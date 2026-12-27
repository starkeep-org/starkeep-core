import type {
  DataRecord,
  HLCTimestamp,
  MetadataRow,
  RecordLabel,
  StarkeepId,
} from "@starkeep/protocol-primitives";
import { createDsqlByteCoverageStore, type DsqlByteCoverageStore } from "./byte-coverage.js";
import {
  COMMIT_WITHOUT_RAISE,
  LABELS_SOURCE,
  RECORDS_SOURCE,
  buildWatermarkRaises,
  readCommonDataWatermarks,
  writtenStamp,
  type WrittenStamp,
} from "./node-watermarks.js";
import {
  pgMetadataTableName,
  serializeHLC,
  deserializeHLC,
  isKnownType,
  METADATA_DISCRIMINANT_COLUMN,
  METADATA_DELETED_AT_COLUMN,
  CLOUD_TABLES,
} from "@starkeep/protocol-primitives";
import type {
  DatabaseAdapter,
  Query,
  QueryResult,
  BatchOperation,
  BatchOptions,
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
  POSTGRES_APP_QUERY_DIALECT,
  type ParsedQuery,
  type ParsedQueryResult,
  type CommonDataQueryTarget,
  type WhereClause,
  type SoftDeletedScope,
  buildGetLabel,
  buildLabelsByKeys,
  buildLabelRetraction,
  buildLabelValueReplacementTombstone,
  buildLabelSnapshotUpsert,
  buildLabelSnapshotUpserts,
  buildLabelUpsert,
  buildLabelsByRecordIds,
  buildQueryLabels,
  buildBucketDigest,
  buildScanSinceForNode,
  collectSince,
  mergeDigestBuckets,
  planNodeScans,
  toDigestBuckets,
  DEFAULT_BUCKET_PREFIX_LENGTH,
  type DigestBucket,
  type SincePage,
  buildChangeScan,
  collectChanges,
  type ChangeMarks,
  type ChangeScope,
  type ChangesPage,
  buildTombstoneLabelsForRecord,
  buildRestoreLabelsForRecord,
  groupLabelsByRecordId,
  nextCursorFrom,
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
import type {
  AuroraDsqlDatabaseAdapterOptions,
  DatabaseClient,
  DatabaseClientFactory,
} from "./types.js";
import {
  recordToRow,
  rowToRecord,
  columnsToMetadataRow,
  type PostgresRow,
} from "./serialization.js";
import {
  buildPostgresCountQuery,
  buildPostgresQuery,
  buildPostgresTypeCountsQuery,
  ownerScopedCompiler,
  typeScopedCompiler,
  type PostgresCompiler,
  RECORD_DIALECT,
} from "./query-builder.js";
import { withOccRetry, isRetryableDsqlConflict } from "./occ-retry.js";
import { fromPgRows, pgConvertersFor, withAggregateOutputs } from "./pg-timestamps.js";
import { sql, type CompiledQuery } from "kysely";

/**
 * How labels are spelled on this backend: the table lives in the `common_data`
 * schema. That is now the only difference — the reverse query also used to have
 * to spell out `NULLS FIRST`, because Postgres sorts nulls last and SQLite sorts
 * them first, and the pagination cursor is defined against one order. With
 * `value` NOT NULL there are no nulls to order. Everything else about label SQL
 * is shared with the SQLite adapter in `@starkeep/storage-adapter`.
 */
const AVAILABILITY_TABLE = CLOUD_TABLES.objectAvailability;

/**
 * Postgres hands back `bigint` as a string through node-postgres, so every
 * numeric column from that table goes through this rather than a cast. A cast
 * would typecheck and then silently compare "1754000000000" against a number.
 */
function numOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

const LABELS: LabelDialect = {
  table: CLOUD_TABLES.recordLabels,
};

/** The most rows that Aurora DSQL changes in one transaction. */
const MAX_TRANSACTION_ROWS = 3_000;

/** Ends a batch whose `putSnapshot` found another row. */
class GuardFailed extends Error {}

/**
 * The rows that the transaction of `operations` names: records, metadata,
 * labels, and one mark for each type and author. What only the database knows,
 * such as the labels that `tombstoneLabels` finds, is missing. Aurora DSQL
 * refuses a transaction that such rows make too large, and undoes it.
 */
function namedRows(operations: readonly BatchOperation[]): number {
  let rows = 0;
  const marks = new Set<string>();
  const label = (recordType: string, author: string) => {
    rows++;
    marks.add(JSON.stringify(["labels", recordType, author]));
  };
  for (const operation of operations) {
    switch (operation.type) {
      case "put":
      case "putSnapshot":
        rows++;
        marks.add(
          JSON.stringify(["records", operation.record.type, operation.record.updatedAt.nodeId]),
        );
        break;
      case "delete":
      case "putMetadata":
      case "tombstoneMetadata":
      case "restoreMetadata":
        rows++;
        break;
      case "putLabels":
        for (const l of operation.labels) label(l.recordType, l.updatedAt.nodeId);
        break;
      case "upsertLabels":
        for (const l of operation.labels) label(l.recordType, l.hlc.nodeId);
        break;
      case "replaceLabelValues":
        for (const r of operation.replacements) {
          for (const _value of r.values) label(r.recordType, r.hlc.nodeId);
        }
        break;
      case "retractLabels":
        rows += operation.retractions.length;
        break;
      case "tombstoneLabels":
      case "restoreLabels":
        break;
    }
  }
  return rows + marks.size;
}

/** The most rows of one statement. Postgres takes 65,535 values, and a record has 24. */
const MAX_STATEMENT_ROWS = 1_000;

/**
 * The operations from `from` on that few statements store together: new records,
 * and metadata of different records. Every other operation comes alone.
 */
function operationsTogether(
  operations: readonly BatchOperation[],
  from: number,
): readonly BatchOperation[] {
  const described = new Set<StarkeepId>();
  let to = from;
  for (; to < operations.length && to - from < MAX_STATEMENT_ROWS; to += 1) {
    const next = operations[to]!;
    if (next.type === "putMetadata") {
      // A statement cannot change one row twice.
      if (described.has(next.row.recordId)) break;
      described.add(next.row.recordId);
    } else if (next.type !== "putSnapshot" || next.replaces !== null) break;
  }
  return operations.slice(from, Math.max(to, from + 1));
}

/** What one write transaction landed, per source table, for its watermark raises. */
interface Written {
  readonly records: WrittenStamp[];
  readonly labels: WrittenStamp[];
}

/**
 * One user's library in DSQL.
 *
 * Every statement compiles through a compiler scoped to `ownerId`, so every
 * read, write and delete touches only that user's rows. There is no unscoped
 * adapter: the cloud holds many users' data, and code that wants to see all of
 * it has no business going through the data plane. See `owner-scope.ts`.
 */
export class AuroraDsqlDatabaseAdapter implements DatabaseAdapter {
  private client: DatabaseClient | null = null;
  private readonly options: AuroraDsqlDatabaseAdapterOptions;
  private readonly clientFactory: DatabaseClientFactory;
  private readonly qb: PostgresCompiler;
  /**
   * The owner-scoped compiler the watermark raises compile with, even on a
   * type-scoped adapter: a raise must see every row its transaction wrote.
   */
  private readonly raiseQb: PostgresCompiler;
  /**
   * This instance's last read of each watermark table, so one exchange reads
   * each once: the delta scans and the coverage report answer from it. Every
   * write through the instance clears both. The broker builds an adapter per
   * request, so nothing here outlives one exchange.
   */
  private recordWatermarks: Record<string, HLCTimestamp> | null = null;
  private labelWatermarks: Record<string, HLCTimestamp> | null = null;

  constructor(
    options: AuroraDsqlDatabaseAdapterOptions,
    clientFactory: DatabaseClientFactory,
    /** The user whose rows this adapter reads and writes. */
    readonly ownerId: string,
    /**
     * When set, the record types this adapter sees: every read of records and
     * labels is narrowed to them. A mobile app's exchange runs on such an
     * adapter, so its scans, watermarks and digests agree. See `type-scope.ts`.
     */
    readonly readableTypes?: readonly string[],
  ) {
    this.options = options;
    this.clientFactory = clientFactory;
    this.raiseQb = ownerScopedCompiler(ownerId);
    this.qb = readableTypes ? typeScopedCompiler(ownerId, readableTypes) : this.raiseQb;
  }

  async init(): Promise<void> {
    this.client = await this.clientFactory.createClient(this.options);
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.end();
      this.client = null;
    }
  }

  async healthCheck(): Promise<boolean> {
    if (!this.client) return false;
    try {
      const ping = sql`SELECT 1`.compile(this.qb);
      await this.client.query(ping.sql, [...ping.parameters]);
      return true;
    } catch {
      return false;
    }
  }

  private getClient(): DatabaseClient {
    if (!this.client) {
      throw new StorageError("Database not initialized. Call init() first.");
    }
    return this.client;
  }

  /**
   * The sync channel's own bytes watermark, over this adapter's connection.
   * See `byte-coverage.ts`.
   */
  byteCoverageStore(appId: string): DsqlByteCoverageStore {
    return createDsqlByteCoverageStore(this.getClient(), appId, this.ownerId);
  }

  // Executes a kysely-compiled query through the raw client.
  private async run(compiled: CompiledQuery) {
    return this.getClient().query(compiled.sql, [...compiled.parameters]);
  }

  /**
   * Run `write` in one transaction, then raise the node watermarks for what
   * it reports writing before the commit. See `node-watermarks.ts`.
   *
   * The whole BEGIN…COMMIT is one retry unit, by the caller's `withOccRetry`:
   * DSQL reports an OCC conflict at COMMIT, so retrying anything narrower is
   * wrong. Every write and raise is replay-safe, so replaying from BEGIN
   * converges.
   *
   * No mark rises to the time `holdBack`. See `BatchOptions`.
   */
  private async writeTransaction(
    write: (written: Written) => Promise<void>,
    holdBack?: HLCTimestamp,
  ): Promise<void> {
    const held = holdBack && serializeHLC(holdBack);
    const raised = (stamps: WrittenStamp[]) => stamps.filter((s) => s.stamp !== held);
    const written: Written = { records: [], labels: [] };
    try {
      await this.getClient().query("BEGIN");
      try {
        await write(written);
        for (const q of [
          ...buildWatermarkRaises(this.raiseQb, RECORDS_SOURCE, raised(written.records)),
          ...buildWatermarkRaises(this.raiseQb, LABELS_SOURCE, raised(written.labels)),
        ]) {
          await this.run(q);
        }
        await this.getClient().query(held ? COMMIT_WITHOUT_RAISE : "COMMIT");
      } catch (error) {
        // The caller and the retry need the first error, also when the
        // connection is gone and the ROLLBACK fails as well.
        await this.getClient()
          .query("ROLLBACK")
          .catch(() => {});
        throw error;
      }
    } finally {
      this.recordWatermarks = null;
      this.labelWatermarks = null;
    }
  }

  async put(record: DataRecord): Promise<void> {
    await withOccRetry("put", () =>
      this.writeTransaction(async (written) => {
        await this.putRaw(record);
        written.records.push(writtenStamp(record.updatedAt));
      }),
    );
  }

  async putSnapshot(
    record: DataRecord,
    options: { readonly replaces: HLCTimestamp | null },
  ): Promise<boolean> {
    let wrote = false;
    await withOccRetry("putSnapshot", () =>
      this.writeTransaction(async (written) => {
        wrote = await this.putRaw(record, options.replaces);
        // Raised whether or not the guard let the row in. The raise takes its
        // value from rows carrying this stamp, so after a skipped write it
        // records nothing, the same rule as a write that loses last-writer-wins,
        // and `guardNodeWatermarks` sees every write to a synced table raised.
        written.records.push(writtenStamp(record.updatedAt));
      }),
    );
    return wrote;
  }

  // Raw single-statement upsert. Value-independent (the row is built from the
  // caller-supplied record, not from a prior read), so replaying it verbatim is
  // idempotent — safe inside any transaction's retry. `onto` says which existing
  // row it replaces: any, the one with exactly this `updated_at`, or none for
  // null. The result says whether a row was written.
  private async putRaw(
    record: DataRecord,
    onto: "always" | HLCTimestamp | null = "always",
  ): Promise<boolean> {
    const row = recordToRow(record);
    const updateColumns = Object.keys(row).filter((column) => column !== "id");
    const result = await this.run(
      this.qb
        .insertInto(CLOUD_TABLES.records)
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
          return update.where(
            sql.ref(`${CLOUD_TABLES.records}.updated_at`),
            "=",
            serializeHLC(onto),
          );
        })
        .returning("id")
        .compile(),
    );
    return result.rows.length > 0;
  }

  /** Store records that the store must not hold yet. False when it holds one of them. */
  private async putNewRaw(records: readonly DataRecord[]): Promise<boolean> {
    const result = await this.run(
      this.qb
        .insertInto(CLOUD_TABLES.records)
        .values(records.map((record) => ({ ...recordToRow(record) })))
        .onConflict((oc) => oc.column("id").doNothing())
        .returning("id")
        .compile(),
    );
    return result.rows.length === records.length;
  }

  async get(id: StarkeepId): Promise<DataRecord | null> {
    return withOccRetry("get", () => this.getRaw(id));
  }

  private async getRaw(id: StarkeepId): Promise<DataRecord | null> {
    const result = await this.run(
      this.qb.selectFrom(CLOUD_TABLES.records).selectAll().where("id", "=", id).compile(),
    );
    if (result.rows.length === 0) return null;
    return rowToRecord(result.rows[0] as unknown as PostgresRow);
  }

  async delete(id: StarkeepId, hlc: HLCTimestamp): Promise<void> {
    await withOccRetry("delete", () =>
      this.writeTransaction(async (written) => {
        await this.deleteRaw(id, hlc);
        written.records.push(writtenStamp(hlc));
      }),
    );
  }

  private async deleteRaw(id: StarkeepId, hlc: HLCTimestamp): Promise<void> {
    const ts = serializeHLC(hlc);
    await this.run(
      this.qb
        .updateTable(CLOUD_TABLES.records)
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
        .compile(),
    );
  }

  async getNodeWatermarks(): Promise<Record<string, HLCTimestamp>> {
    return withOccRetry("getNodeWatermarks", () => this.getNodeWatermarksRaw());
  }

  // From `common_data.node_watermarks_records`, once per instance between writes.
  // The entries never decrease, so an author whose rows were all superseded
  // keeps its entry; see `node-watermarks.ts`.
  private async getNodeWatermarksRaw(): Promise<Record<string, HLCTimestamp>> {
    this.recordWatermarks ??= await readCommonDataWatermarks(
      this.getClient(),
      this.qb,
      RECORDS_SOURCE,
    );
    return { ...this.recordWatermarks };
  }

  async querySince(
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
  ): Promise<SincePage<DataRecord>> {
    return withOccRetry("querySince", async () => {
      const scans = planNodeScans(await this.getNodeWatermarksRaw(), peerWatermarks);
      const { rows, hasMore, truncated } = await collectSince<PostgresRow>(
        scans,
        limit,
        async (scan, remaining) => {
          const result = await this.run(
            buildScanSinceForNode(this.qb, CLOUD_TABLES.records, scan, remaining),
          );
          return result.rows as unknown as PostgresRow[];
        },
        (row) => deserializeHLC(row.updated_at),
      );
      return { rows: rows.map(rowToRecord), hasMore, truncated };
    });
  }

  // The marks come from the watermark table, so a question with no change to
  // report reads one row per type and writer, and no record.
  async queryChanges(
    since: ChangeMarks | null,
    limit: number,
    scope: ChangeScope,
  ): Promise<ChangesPage> {
    return withOccRetry("queryChanges", () =>
      collectChanges(
        since,
        limit,
        () => readCommonDataWatermarks(this.getClient(), this.qb, RECORDS_SOURCE, scope.types),
        async (scan, remaining) => {
          const { rows } = await this.run(
            buildChangeScan(this.qb, RECORD_DIALECT, scan, scope, remaining),
          );
          return (rows as unknown as PostgresRow[]).map(rowToRecord);
        },
      ),
    );
  }

  async queryLabelsSince(
    peerWatermarks: Record<string, HLCTimestamp>,
    limit: number,
  ): Promise<SincePage<RecordLabel>> {
    return withOccRetry("queryLabelsSince", async () => {
      const scans = planNodeScans(await this.getLabelNodeWatermarksRaw(), peerWatermarks);
      const { rows, hasMore, truncated } = await collectSince<LabelRow>(
        scans,
        limit,
        async (scan, remaining) => {
          const result = await this.run(
            buildScanSinceForNode(this.qb, LABELS.table, scan, remaining),
          );
          return result.rows as unknown as LabelRow[];
        },
        (row) => deserializeHLC(row.updated_at),
      );
      return { rows: rows.map(rowToLabel), hasMore, truncated };
    });
  }

  async bucketDigest(prefixLength: number = DEFAULT_BUCKET_PREFIX_LENGTH): Promise<DigestBucket[]> {
    return withOccRetry("bucketDigest", async () => {
      // Records and labels together: one channel, one coverage watermark, so a
      // digest over half of it would report agreement while a label was lost.
      const out: DigestBucket[] = [];
      for (const table of [CLOUD_TABLES.records, LABELS.table]) {
        const result = await this.run(buildBucketDigest(this.qb, table, prefixLength));
        out.push(...toDigestBuckets(result.rows as Record<string, unknown>[]));
      }
      return mergeDigestBuckets(out);
    });
  }

  async query(query: Query): Promise<QueryResult> {
    return withOccRetry("query", () => this.queryRaw(query));
  }

  private async queryRaw(query: Query): Promise<QueryResult> {
    const { text, values } = buildPostgresQuery(query, this.qb);
    const result = await this.getClient().query(text, values);
    const rows = result.rows as unknown as (PostgresRow & Record<string, unknown>)[];

    const limit = query.limit;
    const hasMore = limit ? rows.length > limit : false;
    const resultRows = hasMore ? rows.slice(0, limit) : rows;

    return {
      records: resultRows.map(rowToRecord),
      // Cut from the row itself, ordering values and all — see `nextCursorFrom`.
      nextCursor: hasMore ? nextCursorFrom(query, resultRows[resultRows.length - 1]) : null,
      hasMore,
    };
  }

  async countRecords(query: Query): Promise<number> {
    return withOccRetry("countRecords", async () => {
      const { text, values } = buildPostgresCountQuery(query, this.qb);
      const result = await this.getClient().query(text, values);
      const total = (result.rows[0] as { total?: string | number } | undefined)?.total;
      // `count(*)` comes back as a bigint, which `pg` hands over as a string
      // rather than risk a lossy number. Parsed here so every adapter answers
      // the same type.
      return typeof total === "string" ? Number.parseInt(total, 10) : (total ?? 0);
    });
  }

  async countRecordsByType(query: Query): Promise<RecordTypeCount[]> {
    return withOccRetry("countRecordsByType", async () => {
      const { text, values } = buildPostgresTypeCountsQuery(query, this.qb);
      const result = await this.getClient().query(text, values);
      return (
        result.rows as Array<{
          type: string;
          count: string | number;
          latest_updated_at: string | null;
        }>
      ).map((row) => ({
        type: row.type,
        // `count(*)` is a bigint, which `pg` hands over as a string rather than
        // risk a lossy number — the same parse `countRecords` does.
        count: typeof row.count === "string" ? Number.parseInt(row.count, 10) : row.count,
        latestUpdatedAt: row.latest_updated_at,
      }));
    });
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
    const table = commonDataQueryTableName(target, "pg");
    const build = {
      serverWhere: options.serverWhere,
      excludeSoftDeleted: commonDataQueryExcludesSoftDeleted(target),
      ...(options.softDeleted ? { softDeleted: options.softDeleted } : {}),
    };
    const converters = pgConvertersFor(schema.columns);

    if (query.mode === "aggregate") {
      const compiled = buildAppAggregateQuery(
        this.qb,
        table,
        query,
        POSTGRES_APP_QUERY_DIALECT,
        build,
      );
      const result = await this.run(compiled);
      return collectAggregatePage(
        query,
        fromPgRows(result.rows, withAggregateOutputs(converters, query.aggregates)),
      );
    }
    const compiled = buildAppRowQuery(this.qb, table, query, build);
    const { rows } = await this.run(compiled);
    // Converted before the page is collected rather than after, so the page
    // token is cut from the same representation the rows carry.
    return collectRowPage(query, fromPgRows(rows, converters));
  }

  // `operations` is held in memory and a conflict undoes every statement, so
  // replaying the transaction from BEGIN converges. A replayed `putSnapshot`
  // compares with the row that the other writer stored. Inner ops use the raw
  // (unwrapped) helpers to avoid a redundant nested retry.
  async batch(
    operations: readonly BatchOperation[],
    { holdBack, raise }: BatchOptions = {},
  ): Promise<BatchResult> {
    if (operations.length === 0 && !raise) return { stored: true, labels: [] };
    const rows = namedRows(operations);
    if (rows > MAX_TRANSACTION_ROWS) {
      const error = new StorageError(
        `transaction row limit exceeded: batch changes ${rows} rows with its marks, and Aurora DSQL ` +
          `takes at most ${MAX_TRANSACTION_ROWS} in one transaction. Nothing was stored.`,
      );
      // The code and the words of the database's own refusal, so a caller tests for one.
      throw Object.assign(error, { code: "54000" });
    }
    let labels: RecordLabel[] = [];
    try {
      await withOccRetry("batch", () =>
        this.writeTransaction(async (written) => {
          // A repeated transaction decides anew which labels win.
          labels = [];
          for (let from = 0; from < operations.length; ) {
            const together = operationsTogether(operations, from);
            labels.push(...(await this.writeTogetherRaw(together, written)));
            from += together.length;
          }
          written.records.push(...(raise?.records ?? []).map(writtenStamp));
          written.labels.push(...(raise?.labels ?? []).map(writtenStamp));
        }, holdBack),
      );
    } catch (error) {
      if (error instanceof GuardFailed) return { stored: false, labels: [] };
      throw error;
    }
    return { stored: true, labels };
  }

  /** Run what {@link operationsTogether} found, in as few statements as it takes. */
  private async writeTogetherRaw(
    together: readonly BatchOperation[],
    written: Written,
  ): Promise<RecordLabel[]> {
    if (together.length === 1) return this.writeRaw(together[0]!, written);
    const records = together.flatMap((o) => (o.type === "putSnapshot" ? [o.record] : []));
    if (records.length > 0) {
      if (!(await this.putNewRaw(records))) throw new GuardFailed();
      written.records.push(...records.map((r) => writtenStamp(r.updatedAt)));
    }
    // One statement names the same columns for all its rows.
    const byColumns = new Map<string, Extract<BatchOperation, { type: "putMetadata" }>[]>();
    for (const operation of together) {
      if (operation.type !== "putMetadata") continue;
      const { recordType, row } = operation;
      const key = [pgMetadataTableName(recordType), ...Object.keys(row).sort()].join(" ");
      byColumns.set(key, [...(byColumns.get(key) ?? []), operation]);
    }
    for (const same of byColumns.values()) await this.putMetadataRaw(same);
    return [];
  }

  /** Run one operation of a batch, and return the labels that a `putLabels` wrote. */
  private async writeRaw(operation: BatchOperation, written: Written): Promise<RecordLabel[]> {
    switch (operation.type) {
      case "put":
        await this.putRaw(operation.record);
        written.records.push(writtenStamp(operation.record.updatedAt));
        return [];
      case "putSnapshot":
        if (!(await this.putRaw(operation.record, operation.replaces))) throw new GuardFailed();
        written.records.push(writtenStamp(operation.record.updatedAt));
        return [];
      case "delete":
        await this.deleteRaw(operation.id, operation.hlc);
        written.records.push(writtenStamp(operation.hlc));
        return [];
      case "putMetadata":
        await this.putMetadataRaw([operation]);
        return [];
      case "tombstoneMetadata":
        await this.setMetadataTombstone(
          operation.typeId,
          operation.recordId,
          serializeHLC(operation.hlc),
        );
        return [];
      case "restoreMetadata":
        await this.setMetadataTombstone(operation.typeId, operation.recordId, null);
        return [];
      case "putLabels":
        return this.putLabelsRaw(operation.labels, written);
      case "upsertLabels":
        await this.upsertLabelsRaw(operation.labels, written);
        return [];
      case "retractLabels":
        await this.retractLabelsRaw(operation.retractions, written);
        return [];
      case "replaceLabelValues":
        await this.replaceLabelValuesRaw(operation.replacements, written);
        return [];
      case "tombstoneLabels":
        await this.tombstoneLabelsRaw(operation.recordId, operation.hlc, written);
        return [];
      case "restoreLabels":
        await this.restoreLabelsRaw(
          operation.recordId,
          operation.deletedAt,
          operation.hlc,
          written,
        );
        return [];
    }
  }

  // Raises no node watermarks, and the broker's guard refuses its SAVEPOINT
  // (`guardNodeWatermarks`), so it cannot write a synced table there. Nothing
  // in production calls it; the interface requires it.
  //
  // The callback is replayed verbatim on an OCC conflict (raised at RELEASE, the
  // COMMIT of the savepoint), so it MUST be idempotent — any non-DB side effects
  // it performs will run on each attempt. Inner ops use the raw helpers so the
  // conflict is handled once, at this transaction boundary.
  async transaction<T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> {
    return withOccRetry("transaction", async () => {
      await this.getClient().query("SAVEPOINT starkeep_transaction");
      try {
        const transaction: Transaction = {
          put: async (record) => {
            await this.putRaw(record);
          },
          get: async (id) => this.getRaw(id),
          delete: async (id, hlc) => this.deleteRaw(id, hlc),
          query: async (query) => this.queryRaw(query),
        };
        const result = await callback(transaction);
        await this.getClient().query("RELEASE SAVEPOINT starkeep_transaction");
        return result;
      } catch (error) {
        await this.getClient().query("ROLLBACK TO SAVEPOINT starkeep_transaction");
        await this.getClient().query("RELEASE SAVEPOINT starkeep_transaction");
        // Preserve OCC conflicts so withOccRetry can see and retry them;
        // wrap only genuine (non-retryable) failures as TransactionError.
        if (isRetryableDsqlConflict(error)) throw error;
        throw new TransactionError("Transaction failed", error);
      }
    });
  }

  async putMetadata(recordType: string, row: MetadataRow): Promise<void> {
    await withOccRetry("putMetadata", () => this.putMetadataRaw([{ recordType, row }]));
  }

  /** Store metadata rows of one table that name the same columns, each of another record. */
  private async putMetadataRaw(
    rows: readonly { readonly recordType: string; readonly row: MetadataRow }[],
  ): Promise<void> {
    const table = pgMetadataTableName(rows[0]!.recordType);
    const values = rows.map(({ recordType, row }) => metadataValues(recordType, row));
    const updateColumns = Object.keys(values[0]!).filter((c) => c !== "record_id");
    await this.run(
      this.qb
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
        .compile(),
    );
  }

  async getMetadata(typeId: string, recordId: StarkeepId): Promise<MetadataRow | null> {
    return withOccRetry("getMetadata", async () => {
      const table = pgMetadataTableName(typeId);
      const result = await this.run(
        this.qb.selectFrom(table).selectAll().where("record_id", "=", recordId).compile(),
      );
      if (result.rows.length === 0) return null;
      return columnsToMetadataRow(recordId, typeId, result.rows[0] as Record<string, unknown>);
    });
  }

  async getMetadataByIds(
    typeId: string,
    recordIds: StarkeepId[],
  ): Promise<Map<StarkeepId, MetadataRow>> {
    if (recordIds.length === 0) return new Map();
    return withOccRetry("getMetadataByIds", async () => {
      const result = new Map<StarkeepId, MetadataRow>();
      const table = pgMetadataTableName(typeId);
      const dbResult = await this.run(
        this.qb.selectFrom(table).selectAll().where("record_id", "in", recordIds).compile(),
      );
      for (const raw of dbResult.rows) {
        const row = raw as Record<string, unknown>;
        const recordId = row["record_id"] as StarkeepId;
        result.set(recordId, columnsToMetadataRow(recordId, typeId, row));
      }
      return result;
    });
  }

  async deleteMetadata(typeId: string, recordId: StarkeepId): Promise<void> {
    await withOccRetry("deleteMetadata", async () => {
      const table = pgMetadataTableName(typeId);
      await this.run(this.qb.deleteFrom(table).where("record_id", "=", recordId).compile());
    });
  }

  async tombstoneMetadata(typeId: string, recordId: StarkeepId, hlc: HLCTimestamp): Promise<void> {
    await withOccRetry("tombstoneMetadata", () =>
      this.setMetadataTombstone(typeId, recordId, serializeHLC(hlc)),
    );
  }

  async restoreMetadata(typeId: string, recordId: StarkeepId): Promise<void> {
    await withOccRetry("restoreMetadata", () => this.setMetadataTombstone(typeId, recordId, null));
  }

  private async setMetadataTombstone(
    typeId: string,
    recordId: StarkeepId,
    value: string | null,
  ): Promise<void> {
    const table = pgMetadataTableName(typeId);
    await this.run(
      this.qb
        .updateTable(table)
        .set({ [METADATA_DELETED_AT_COLUMN]: value })
        .where("record_id", "=", recordId)
        .compile(),
    );
  }

  // ---- Cross-app record labels -------------------------------------------
  //
  // The SQL for all of these is built in `@starkeep/storage-adapter`, shared
  // with the SQLite adapter. What is this backend's own business is the OCC
  // retry wrapping every statement below: DSQL aborts transactions that race
  // on a row, and these are all replay-safe — the upsert is value-independent
  // and keyed by primary key, so a retry converges rather than compounding.

  async upsertLabels(labels: LabelUpsert[]): Promise<void> {
    if (labels.length === 0) return;
    // One multi-row statement, so a whole batch is a single round trip with no
    // read-modify-write. The caller chunks to DSQL's limits for a transaction,
    // 3,000 modified rows and 10 MB. Secondary-index entries do not count as rows.
    await withOccRetry("upsertLabels", () =>
      this.writeTransaction((written) => this.upsertLabelsRaw(labels, written)),
    );
  }

  private async upsertLabelsRaw(labels: readonly LabelUpsert[], written: Written): Promise<void> {
    if (labels.length === 0) return;
    await this.run(buildLabelUpsert(this.qb, LABELS, labels));
    for (const l of labels) written.labels.push(writtenStamp(l.hlc));
  }

  async retractLabels(retractions: LabelRetraction[]): Promise<void> {
    if (retractions.length === 0) return;
    await withOccRetry("retractLabels", () =>
      this.writeTransaction((written) => this.retractLabelsRaw(retractions, written)),
    );
  }

  private async retractLabelsRaw(
    retractions: readonly LabelRetraction[],
    written: Written,
  ): Promise<void> {
    for (const r of retractions) {
      await this.run(buildLabelRetraction(this.qb, LABELS, r));
      written.labels.push(writtenStamp(r.hlc));
    }
  }

  async replaceLabelValues(replacements: LabelValueReplacement[]): Promise<void> {
    if (replacements.length === 0) return;
    // BEGIN…COMMIT, and the whole thing is the retry unit for the same reason
    // `batch` is: DSQL raises an OCC conflict at COMMIT, so retrying a narrower
    // span is wrong. Both halves are replay-safe — the tombstone is keyed and
    // skips already-tombstoned rows, the upsert is keyed and value-independent.
    //
    // Atomic because the intermediate state is wrong in a way a reader would
    // believe: between the tombstone and the upsert a single-valued key looks
    // unset rather than mid-update.
    await withOccRetry("replaceLabelValues", () =>
      this.writeTransaction((written) => this.replaceLabelValuesRaw(replacements, written)),
    );
  }

  private async replaceLabelValuesRaw(
    replacements: readonly LabelValueReplacement[],
    written: Written,
  ): Promise<void> {
    for (const r of replacements) {
      await this.run(buildLabelValueReplacementTombstone(this.qb, LABELS, r));
      written.labels.push(writtenStamp(r.hlc));
      if (r.values.length === 0) continue;
      await this.run(
        buildLabelUpsert(
          this.qb,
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
    return withOccRetry("getLabelsByRecordIds", async () => {
      const result = await this.run(buildLabelsByRecordIds(this.qb, LABELS, recordIds));
      return groupLabelsByRecordId(result.rows as unknown as LabelRow[]);
    });
  }

  /**
   * The reverse label read, run through the query grammar — see
   * `label-find.ts`. The grant rides in as `serverWhere` rather than as one of
   * the caller's own predicates, which is the separation every other common-data
   * query draws.
   *
   * Still wrapped in {@link withOccRetry}: `queryCommonData` is not, and a read
   * DSQL aborts for a concurrency conflict is retryable wherever it is issued.
   */
  async findByLabel(query: FindByLabelQuery): Promise<FindByLabelResult> {
    // `null` means the query cannot match anything — a caller with no readable
    // types — so there is nothing to ask DSQL.
    const plan = planFindByLabel(query);
    if (!plan) return emptyLabelPage();
    return withOccRetry("findByLabel", async () =>
      labelPageFrom(
        await this.queryCommonData(LABEL_QUERY_TARGET, plan.query, {
          serverWhere: plan.serverWhere,
        }),
      ),
    );
  }

  // ---- Label sync ---------------------------------------------------------

  async putLabel(label: RecordLabel): Promise<boolean> {
    let wrote = false;
    await withOccRetry("putLabel", () =>
      this.writeTransaction(async (written) => {
        const result = await this.run(buildLabelSnapshotUpsert(this.qb, LABELS, label));
        wrote = result.rows.length > 0;
        // Raised either way, as in `putSnapshot`.
        written.labels.push(writtenStamp(label.updatedAt));
      }),
    );
    return wrote;
  }

  private async putLabelsRaw(
    labels: readonly RecordLabel[],
    written: Written,
  ): Promise<RecordLabel[]> {
    const won: RecordLabel[] = [];
    for (const query of buildLabelSnapshotUpserts(this.qb, LABELS, labels)) {
      const result = await this.run(query);
      for (const row of result.rows) won.push(rowToLabel(row as unknown as LabelRow));
    }
    // Raised for every label, as in `putSnapshot`.
    for (const l of labels) written.labels.push(writtenStamp(l.updatedAt));
    return won;
  }

  async getLabel(
    recordId: StarkeepId,
    appId: string,
    key: string,
    value: string,
  ): Promise<RecordLabel | null> {
    return withOccRetry("getLabel", async () => {
      const result = await this.run(buildGetLabel(this.qb, LABELS, recordId, appId, key, value));
      const row = result.rows[0] as unknown as LabelRow | undefined;
      return row ? rowToLabel(row) : null;
    });
  }

  async getLabels(keys: readonly LabelKey[]): Promise<RecordLabel[]> {
    if (keys.length === 0) return [];
    return withOccRetry("getLabels", async () => {
      const { rows } = await this.run(buildLabelsByKeys(this.qb, LABELS, keys));
      return (rows as unknown as LabelRow[]).map(rowToLabel);
    });
  }

  async queryLabels(query: { limit?: number; cursor?: string }): Promise<{
    labels: RecordLabel[];
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    return withOccRetry("queryLabels", async () => {
      const result = await this.run(buildQueryLabels(this.qb, LABELS, query));
      return paginateLabelScan(result.rows as unknown as LabelRow[], query.limit);
    });
  }

  // ---- Object availability ------------------------------------------------

  async getAvailability(objectStorageKeys: string[]): Promise<Map<string, StoredAvailability>> {
    const out = new Map<string, StoredAvailability>();
    if (objectStorageKeys.length === 0) return out;
    const compiled = this.qb
      .selectFrom(AVAILABILITY_TABLE)
      .selectAll()
      .where("object_storage_key", "in", objectStorageKeys)
      .compile();
    const result = await this.run(compiled);
    for (const raw of result.rows) {
      const row = raw as Record<string, unknown>;
      const key = row["object_storage_key"] as string;
      out.set(key, {
        objectStorageKey: key,
        state: row["state"] as StoredAvailability["state"],
        tier: (row["tier"] as string | null) ?? null,
        // Postgres returns bigint as a string through node-postgres, so every
        // numeric column here goes through Number() rather than a cast — a cast
        // would typecheck and then compare "1754000000000" against a number.
        expectedLatencyHours: numOrNull(row["expected_latency_hours"]),
        readyAtMs: numOrNull(row["ready_at_ms"]),
        restoredUntilMs: numOrNull(row["restored_until_ms"]),
        observedAtMs: Number(row["observed_at_ms"]),
      });
    }
    return out;
  }

  async putAvailability(row: StoredAvailability): Promise<void> {
    await withOccRetry("putAvailability", async () => {
      const compiled = this.qb
        .insertInto(AVAILABILITY_TABLE)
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
      await this.run(compiled);
    });
  }

  async countRestoringObjects(): Promise<{ objectCount: number; bytes: number }> {
    // Joined to records for the byte total: availability is keyed by object,
    // and only the record row knows how big the object is.
    const compiled = this.qb
      .selectFrom(AVAILABILITY_TABLE)
      .innerJoin(
        CLOUD_TABLES.records,
        `${CLOUD_TABLES.records}.object_storage_key`,
        `${AVAILABILITY_TABLE}.object_storage_key`,
      )
      .select(({ fn }) => [
        fn.count<number>(`${AVAILABILITY_TABLE}.object_storage_key`).as("object_count"),
        fn.sum<number>(`${CLOUD_TABLES.records}.size_bytes`).as("bytes"),
      ])
      .where(`${AVAILABILITY_TABLE}.state`, "=", "restoring")
      .compile();
    const result = await this.run(compiled);
    const row = (result.rows[0] ?? {}) as Record<string, unknown>;
    return {
      objectCount: Number(row["object_count"] ?? 0),
      bytes: Number(row["bytes"] ?? 0),
    };
  }

  async getLabelNodeWatermarks(): Promise<Record<string, HLCTimestamp>> {
    return withOccRetry("getLabelNodeWatermarks", () => this.getLabelNodeWatermarksRaw());
  }

  // From `common_data.node_watermarks_labels`, as `getNodeWatermarksRaw` reads records.
  private async getLabelNodeWatermarksRaw(): Promise<Record<string, HLCTimestamp>> {
    this.labelWatermarks ??= await readCommonDataWatermarks(
      this.getClient(),
      this.qb,
      LABELS_SOURCE,
    );
    return { ...this.labelWatermarks };
  }

  async tombstoneLabelsForRecord(recordId: StarkeepId, hlc: HLCTimestamp): Promise<void> {
    await withOccRetry("tombstoneLabelsForRecord", () =>
      this.writeTransaction((written) => this.tombstoneLabelsRaw(recordId, hlc, written)),
    );
  }

  private async tombstoneLabelsRaw(
    recordId: StarkeepId,
    hlc: HLCTimestamp,
    written: Written,
  ): Promise<void> {
    await this.run(buildTombstoneLabelsForRecord(this.qb, LABELS, recordId, hlc));
    written.labels.push(writtenStamp(hlc));
  }

  async restoreLabelsForRecord(
    recordId: StarkeepId,
    deletedAt: HLCTimestamp,
    hlc: HLCTimestamp,
  ): Promise<void> {
    await withOccRetry("restoreLabelsForRecord", () =>
      this.writeTransaction((written) => this.restoreLabelsRaw(recordId, deletedAt, hlc, written)),
    );
  }

  private async restoreLabelsRaw(
    recordId: StarkeepId,
    deletedAt: HLCTimestamp,
    hlc: HLCTimestamp,
    written: Written,
  ): Promise<void> {
    await this.run(buildRestoreLabelsForRecord(this.qb, LABELS, recordId, deletedAt, hlc));
    written.labels.push(writtenStamp(hlc));
  }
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
    // Writing metadata asserts the row is live — see the SQLite adapter's note.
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
