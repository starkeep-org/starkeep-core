/**
 * One table with groups, read over several groups at once (STA-625). Each entry
 * names its group under {@link GROUP_COLUMN}.
 */
import { parseQuery, type AppSyncableNamespace } from "@starkeep/common-data-api";
import { GROUP_COLUMN, OWNER_COLUMN } from "@starkeep/protocol-primitives";
import {
  QueryParseError,
  type QueryParams,
  type QueryTableSchema,
  type RowQueryResult,
} from "@starkeep/storage-adapter";
import type { DatabaseClient } from "../types.js";
import { withOccRetry } from "../occ-retry.js";
import { ownersReadCompiler } from "../query-builder.js";
import { sharedTableName } from "./apply-shared.js";
import { runAppQuery } from "./run-query.js";

function oneTableOnly(): never {
  throw new QueryParseError(
    "A read over all groups reads one table, without joins, subqueries or aggregates",
  );
}

/**
 * The entries of `table` in the groups that `groupIds` names. The caller answers
 * for the list: the read shows every entry of these groups.
 */
export async function readGroups(
  client: DatabaseClient,
  namespace: AppSyncableNamespace,
  groupIds: readonly string[],
  table: string,
  params: QueryParams,
): Promise<RowQueryResult> {
  const { appId, tables } = namespace;
  const info = tables.find((t) => t.name === table && t.in === "groups");
  if (!info) throw new QueryParseError(`App "${appId}" did not declare the table "${table}"`);
  // Two groups may each hold an entry with one key, so the group ends the order.
  // Without it, a page token would name both, and the next page would lose one.
  const schema: QueryTableSchema = {
    name: table,
    pkColumns: [...info.pkColumns, OWNER_COLUMN],
    columns: info.columns,
  };
  const query = parseQuery(schema, params, { tables: { names: [], schemaOf: oneTableOnly } });
  if (query.mode === "aggregate") return oneTableOnly();
  if (groupIds.length === 0) return { mode: "rows", rows: [], truncated: false, pageToken: null };

  const result = await runAppQuery(
    {
      qb: ownersReadCompiler(groupIds),
      run: (compiled) =>
        withOccRetry("groups.read", async () => {
          const { rows } = await client.query(compiled.sql, [...compiled.parameters]);
          return {
            rows: (rows as Record<string, unknown>[]).map((row) => ({
              ...row,
              [GROUP_COLUMN]: row[OWNER_COLUMN],
            })),
          };
        }),
      physicalName: () => sharedTableName(appId, info),
      columnsOf: () => info.columns,
    },
    table,
    query.select === null ? query : { ...query, select: [...query.select, OWNER_COLUMN] },
  );
  return result.mode === "rows" ? result : oneTableOnly();
}
