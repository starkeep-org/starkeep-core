/**
 * "Every change since this point", for a reader that is not a sync peer.
 *
 * A record keeps the change time its own device gave it, so a slow device's
 * rows arrive below changes a reader has already seen. One instant therefore
 * cannot say what a reader holds. Marks can: the newest change per writer,
 * because each store takes in one writer's rows in the order of their change
 * times. The delta scans of `since-queries.ts` rest on the same property, and
 * this module runs them over the rows one reader may see.
 *
 * The reader's predicates belong in the scan and not after it: a filter over a
 * finished page would leave pages short or empty.
 */
import { sql, type CompiledQuery, type Kysely } from "kysely";
import { compareHLC, type DataRecord, type HLCTimestamp } from "@starkeep/protocol-primitives";
import type { WhereClause } from "./app-query-types.js";
import { buildFilteredRecordScan, type RecordDb, type RecordDialect } from "./record-queries.js";
import { collectSince, planNodeScans, type NodeScan } from "./since-queries.js";
import type { Query } from "./types.js";

/** The newest change of each writer, by writer id. */
export type ChangeMarks = Readonly<Record<string, HLCTimestamp>>;

/** The rows one reader may see. */
export interface ChangeScope {
  /**
   * The readable types, or null for all of them. The marks cover only these,
   * so they tell a reader nothing about writes of other types.
   */
  readonly types: readonly string[] | null;
  readonly where: readonly WhereClause[];
  readonly excludeLabel?: Query["excludeLabel"];
}

export interface ChangesPage {
  /** The changed records, tombstones included, each id once. */
  readonly records: DataRecord[];
  /** Whether changes remain beyond `marks`. */
  readonly hasMore: boolean;
  /** Where the next question starts. */
  readonly marks: ChangeMarks;
}

/** The scope's predicates, with the readable types among them. */
export function changeScopeClauses(scope: ChangeScope): WhereClause[] {
  return scope.types === null
    ? [...scope.where]
    : [{ column: "type", predicate: { op: "in", values: [...scope.types] } }, ...scope.where];
}

/**
 * Per-writer newest change over the rows of the scope's types, for a local
 * store; null for a writer with no such row. The cloud reads its watermark
 * table instead.
 *
 * Steps through the writers and walks each one's changes from the newest on
 * the `(node_id, updated_at)` index, so an idle check reads a few rows per
 * writer. A `GROUP BY` would read every readable record, because no index
 * holds the type beside the change time.
 */
export function buildChangeMarks(
  k: Kysely<RecordDb>,
  table: string,
  types: readonly string[] | null,
): CompiledQuery<{ node_id: string; max_updated_at: string | null }> {
  const records = sql.table(table);
  const readable = types === null ? sql`` : sql`and r.type in (${sql.join([...types])})`;
  return sql<{ node_id: string; max_updated_at: string | null }>`
    with recursive writers(node_id) as (
      select min(node_id) from ${records}
      union all
      select (select min(r.node_id) from ${records} as r where r.node_id > writers.node_id)
      from writers where writers.node_id is not null
    )
    select node_id, (
      select r.updated_at from ${records} as r
      where r.node_id = writers.node_id ${readable}
      order by r.updated_at desc limit 1
    ) as max_updated_at
    from writers where node_id is not null`.compile(k);
}

/** One writer's changes above `scan.since` in the scope, oldest first, capped at `limit + 1`. */
export function buildChangeScan(
  k: Kysely<RecordDb>,
  dialect: RecordDialect,
  scan: NodeScan,
  scope: ChangeScope,
  limit: number,
): CompiledQuery {
  let q = buildFilteredRecordScan(k, dialect, {
    where: changeScopeClauses(scope),
    ...(scope.excludeLabel ? { excludeLabel: scope.excludeLabel } : {}),
  }).where("node_id", "=", scan.nodeId);
  if (scan.since !== null) q = q.where("updated_at", ">", scan.since);
  return q
    .orderBy("updated_at", "asc")
    .limit(limit + 1)
    .compile();
}

/**
 * Answer one question. `since` null asks for the current marks alone.
 *
 * `readMarks` runs before any scan. A writer whose scan reached its end takes
 * the mark read before it, so a row that lands during the scans comes back
 * with the next question at the latest. A writer whose scan stopped early
 * takes the last whole change time it returned.
 */
export async function collectChanges(
  since: ChangeMarks | null,
  limit: number,
  readMarks: () => Promise<Record<string, HLCTimestamp>>,
  runScan: (scan: NodeScan, limit: number) => Promise<DataRecord[]>,
): Promise<ChangesPage> {
  const newest = await readMarks();
  if (since === null) return { records: [], hasMore: false, marks: newest };

  const scans = planNodeScans(newest, since);
  const page = await collectSince(scans, Math.max(1, limit), runScan, (r) => r.updatedAt);

  // The scans are separate statements, so a record rewritten between two of
  // them can come back from both writers. Its newest state is the answer.
  const byId = new Map<string, DataRecord>();
  for (const record of page.rows) {
    const other = byId.get(record.id);
    if (!other || compareHLC(record.updatedAt, other.updatedAt) > 0) byId.set(record.id, record);
  }

  const marks: Record<string, HLCTimestamp> = { ...since };
  for (const { nodeId } of scans) marks[nodeId] = page.truncated[nodeId] ?? newest[nodeId]!;
  return { records: [...byId.values()], hasMore: page.hasMore, marks };
}
