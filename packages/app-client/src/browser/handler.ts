/**
 * The data proxy's routes, answered from the browser node's replica (STA-95).
 *
 * An app's page sends the same requests it sends to its data proxy, relative
 * to the proxy's mount, such as `app-data/db/scores?where=…`. The handler maps
 * each onto `common-data-api`'s row API, the code both data servers run, and
 * answers with the bodies the data servers send. The query grammar's parser
 * (`queryParamsFrom`) and the write answers (`rowWriteResponse`) are the same
 * functions the local data server calls, so the shapes cannot drift.
 *
 * A route the replica cannot answer, such as a file read or an upload,
 * answers `null`, and the client sends it to the data proxy over the network.
 */
import {
  answerCommonRecordRoute,
  queryParamsFrom,
  refuseMisplacedConditions,
  rowWriteResponse,
  type AppSpecificOperations,
  type CommonRecordRouteContext,
} from "@starkeep/common-data-api";

export interface OfflineRequest {
  method: string;
  /** The path under the data proxy's mount, with no leading slash. */
  path: string;
  /** The query string, without the `?`. A string, so the request crosses `postMessage`. */
  search: string;
  /** The request's JSON body, unparsed, or "" for none. */
  body: string;
}

/** An answer as the data servers send it. */
export interface OfflineAnswer {
  status: number;
  body: unknown;
}

function parseBody(text: string): Record<string, unknown> {
  if (text === "") return {};
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Answers a row API or common-record request, or null for a route the replica
 * does not serve. `commonRecords` is null when the app declared no common-record
 * access, and those routes then go to the data proxy too.
 */
export async function answerFromReplica(
  view: AppSpecificOperations,
  req: OfflineRequest,
  commonRecords: CommonRecordRouteContext | null = null,
): Promise<OfflineAnswer | null> {
  const db = req.path.match(/^app-data\/db\/([^/]+)$/);
  if (!db) return commonRecords ? answerCommonRecords(commonRecords, req) : null;
  const table = decodeURIComponent(db[1]!);
  const method = req.method.toUpperCase();
  try {
    if (method === "GET") {
      const result = await view.query(table, queryParamsFrom(new URLSearchParams(req.search)));
      return {
        status: 200,
        body:
          result.mode === "rows"
            ? { rows: result.rows, truncated: result.truncated, page_token: result.pageToken }
            : { groups: result.groups, truncated: result.truncated },
      };
    }
    if (method === "POST") {
      const body = parseBody(req.body) as { row?: Record<string, unknown>; ifAbsent?: boolean };
      refuseMisplacedConditions("POST", body);
      if (!body.row) return { status: 400, body: { error: "row is required" } };
      return rowWriteResponse(
        "POST",
        await view.insertRow(table, body.row, { ifAbsent: body.ifAbsent }),
      );
    }
    if (method === "PATCH") {
      const body = parseBody(req.body) as {
        where?: Record<string, unknown>;
        patch?: Record<string, unknown>;
        ifUpdatedAt?: string;
      };
      refuseMisplacedConditions("PATCH", body);
      if (!body.where || !body.patch) {
        return { status: 400, body: { error: "where and patch are required" } };
      }
      return rowWriteResponse(
        "PATCH",
        await view.updateRow(table, body.where, body.patch, { ifUpdatedAt: body.ifUpdatedAt }),
      );
    }
    if (method === "DELETE") {
      const body = parseBody(req.body) as {
        where?: Record<string, unknown>;
        ifUpdatedAt?: string;
      };
      refuseMisplacedConditions("DELETE", body);
      if (!body.where) return { status: 400, body: { error: "where is required" } };
      return rowWriteResponse(
        "DELETE",
        await view.deleteRow(table, body.where, { ifUpdatedAt: body.ifUpdatedAt }),
      );
    }
    return { status: 405, body: { error: `${method} is not a row API method` } };
  } catch (err) {
    return { status: 400, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}

/**
 * The local data server's own implementation, over the replica. A malformed
 * body is the caller's error, as the row API answers it.
 */
async function answerCommonRecords(
  commonRecords: CommonRecordRouteContext,
  req: OfflineRequest,
): Promise<OfflineAnswer | null> {
  try {
    return await answerCommonRecordRoute(commonRecords, { ...req, readBody: async () => req.body });
  } catch (err) {
    if (err instanceof SyntaxError) return { status: 400, body: { error: err.message } };
    throw err;
  }
}

/** Whether a request writes, so the node schedules a round after it. */
export function writes(req: Pick<OfflineRequest, "method">): boolean {
  return req.method.toUpperCase() !== "GET";
}
