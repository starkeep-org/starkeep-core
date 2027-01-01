/**
 * The query for one table with groups, read over several groups at once. The cloud
 * and the browser's copy both parse it here, so they take the same requests.
 */
import type { AppSyncableNamespace } from "../app-syncable/types.js";
import { parseQuery } from "./parse.js";
import { QueryParseError, type QueryParams, type RowQuery } from "./types.js";

function oneTableOnly(): never {
  throw new QueryParseError(
    "A read over all groups reads one table, without joins, subqueries or aggregates",
  );
}

/** `groupColumn` is the column in which the stored table keeps the group of an entry. */
export function parseQueryOverGroups(
  { appId, tables }: Pick<AppSyncableNamespace, "appId" | "tables">,
  table: string,
  groupColumn: string,
  params: QueryParams,
): RowQuery {
  const info = tables.find((t) => t.name === table && t.in === "groups");
  if (!info) throw new QueryParseError(`App "${appId}" did not declare the table "${table}"`);
  // Two groups may each hold an entry with one key, so the group ends the order.
  // Without it, a page token would name both, and the next page would lose one.
  const schema = {
    name: table,
    pkColumns: [...info.pkColumns, groupColumn],
    columns: info.columns,
  };
  const query = parseQuery(schema, params, { tables: { names: [], schemaOf: oneTableOnly } });
  if (query.mode === "aggregate") return oneTableOnly();
  return query.select === null ? query : { ...query, select: [...query.select, groupColumn] };
}
