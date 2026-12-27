import {
  buildAppAggregateQuery,
  buildAppRowQuery,
  collectAggregatePage,
  collectRowPage,
  outputColumns,
  POSTGRES_APP_QUERY_DIALECT,
  type BuildOptions,
  type ParsedQuery,
  type ParsedQueryResult,
} from "@starkeep/storage-adapter";
import type { AppSyncableTableInfo } from "@starkeep/common-data-api";
import type { CompiledQuery } from "kysely";
import { fromPgRows, pgConvertersFor, withAggregateOutputs } from "../pg-timestamps.js";
import type { PostgresCompiler } from "../query-builder.js";

/** What a query over an app's tables needs from the applier that runs it. */
export interface AppQueryRunner {
  readonly qb: PostgresCompiler;
  run(compiled: CompiledQuery): Promise<{ rows: Record<string, unknown>[] }>;
  /** Where a table of the manifest lives, also for a joined one. */
  physicalName(table: string): string;
  columnsOf(table: string): AppSyncableTableInfo["columns"] | undefined;
}

/**
 * Run a parsed query over an app's tables, personal or shared. The read half
 * of the app-data plane.
 *
 * Compiled by the shared builder rather than here, so the SQL this emits and
 * the SQL the SQLite applier emits are one piece of code — the two
 * hand-written read grammars this replaces had already drifted on their limit
 * defaults alone.
 */
export async function runAppQuery(
  runner: AppQueryRunner,
  table: string,
  query: ParsedQuery,
  options: BuildOptions = {},
): Promise<ParsedQueryResult> {
  const { qb } = runner;
  const schemaTable = runner.physicalName(table);
  // Joins and subqueries name the app's other tables by manifest name.
  const build: BuildOptions = { ...options, physicalName: (other) => runner.physicalName(other) };
  const converters = pgConvertersFor(outputColumns(query, (name) => runner.columnsOf(name)));

  if (query.mode === "aggregate") {
    const compiled = buildAppAggregateQuery(
      qb,
      schemaTable,
      query,
      POSTGRES_APP_QUERY_DIALECT,
      build,
    );
    const result = await runner.run(compiled);
    return collectAggregatePage(
      query,
      fromPgRows(result.rows, withAggregateOutputs(converters, query.aggregates)),
    );
  }

  // The broker holds a plain `pg` client rather than a cursor, so the rows
  // arrive as an array and the fetch budget is applied over it. The row limit
  // bounds what that array can hold; the response budget's job here is to keep
  // a page of pathological rows from failing at Lambda's 6 MB synchronous
  // response ceiling, which it still does.
  const { rows } = await runner.run(buildAppRowQuery(qb, schemaTable, query, build));
  // Converted before the page is collected rather than after, so the page
  // token is cut from the same representation the rows carry.
  return collectRowPage(query, fromPgRows(rows, converters));
}
