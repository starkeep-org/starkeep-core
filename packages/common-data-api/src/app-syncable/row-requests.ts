/**
 * The four requests for the rows of an app's table. The addresses of a person's
 * own rows and of shared entries answer them alike. The caller decides which
 * tables `rows` knows, and what a thrown error means.
 */
import { queryParamsFrom } from "../query/params.js";
import type { AppSpecificOperations } from "../types.js";
import {
  refuseMisplacedConditions,
  rowWriteResponse,
  type RowWriteResponse,
} from "./row-write-response.js";

type Row = Record<string, unknown>;

const refused = (error: string): RowWriteResponse => ({ status: 400, body: { error } });

/** The answer, or null for a method that the rows do not take. */
export async function answerRowRequest(
  rows: Pick<AppSpecificOperations, "insertRow" | "updateRow" | "deleteRow" | "query">,
  table: string,
  request: {
    readonly method: string;
    readonly query: Parameters<typeof queryParamsFrom>[0];
    readonly body: string;
  },
): Promise<RowWriteResponse | null> {
  const { method } = request;
  if (method === "POST") {
    const body = JSON.parse(request.body) as { row?: Row; ifAbsent?: boolean };
    refuseMisplacedConditions(method, body);
    if (!body.row) return refused("row is required");
    const result = await rows.insertRow(table, body.row, { ifAbsent: body.ifAbsent });
    return rowWriteResponse(method, result);
  }
  if (method === "PATCH") {
    const body = JSON.parse(request.body) as { where?: Row; patch?: Row; ifUpdatedAt?: string };
    refuseMisplacedConditions(method, body);
    if (!body.where || !body.patch) return refused("where and patch are required");
    const { ifUpdatedAt } = body;
    const result = await rows.updateRow(table, body.where, body.patch, { ifUpdatedAt });
    return rowWriteResponse(method, result);
  }
  if (method === "DELETE") {
    const body = JSON.parse(request.body) as { where?: Row; ifUpdatedAt?: string };
    refuseMisplacedConditions(method, body);
    if (!body.where) return refused("where is required");
    const { ifUpdatedAt } = body;
    return rowWriteResponse(method, await rows.deleteRow(table, body.where, { ifUpdatedAt }));
  }
  // The query grammar.
  //
  // Every top-level parameter name is reserved, which is what lets the filters
  // live under `where` with no sigil. The computer and the cloud share the
  // parser, so the two cannot drift, for example on the default and the cap of
  // `limit`.
  if (method === "GET") {
    const result = await rows.query(table, queryParamsFrom(request.query));
    return {
      status: 200,
      body:
        result.mode === "rows"
          ? { rows: result.rows, truncated: result.truncated, page_token: result.pageToken }
          : { groups: result.groups, truncated: result.truncated },
    };
  }
  return null;
}
