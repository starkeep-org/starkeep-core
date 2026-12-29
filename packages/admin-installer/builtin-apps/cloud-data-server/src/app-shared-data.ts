/**
 * App shared data (STA-463): the entries that all users of an app read and
 * change together, the names of these people, and the files that they keep
 * together. The addresses stand below
 * `/apps/<app>/app-data/sets`:
 *
 * - `GET /` lists the sets that the person belongs to. There is one, of all
 *   users of the app.
 * - `GET`, `POST`, `PATCH` and `DELETE /<set>/db/<table>` read and change
 *   entries, as `/app-data/db/<table>` does for the person's own rows.
 * - `GET /<set>/people` answers names.
 * - `/<set>/files` takes the four requests of `app-shared-files.ts`.
 *
 * Nothing else matches. Only the app's server for a signed-in person gets here.
 * Everything below takes a {@link SetScope}, so no function here reaches a
 * person's own rows, and it knows the app's shared tables alone. An app without
 * shared tables gets the same 404 as an unknown address.
 */
import {
  createAppSpecificFactory,
  type AppSpecificOperations,
  type AppSyncableNamespace,
} from "@starkeep/common-data-api";
import {
  APP_SERVER_ONLY,
  AUTHOR_COLUMN,
  ENTRY_TOO_LARGE,
  EVERYONE_SET_ID,
  NOT_AUTHOR,
  USER_SEGMENT_PATTERN,
  cloudAppTable,
  sharedTableStoredAs,
  type HLCClock,
  type SharedExchangeAnswer,
} from "@starkeep/protocol-primitives";
import {
  DsqlSharedEntryApplier,
  EntryTooLarge,
  NotTheAuthor,
  UnknownChangeRule,
  answerSharedExchange,
  isRetryableDsqlConflict,
  keepsSharedFiles,
  loadSharedNamespace,
  ownerScopedCompiler,
  withOccRetry,
  type DatabaseClient,
} from "@starkeep/storage-aurora-dsql";
import { loadAccountNames } from "./account-names.js";
import { answerRowRequest } from "./app-row-requests.js";
import {
  answerFileRequest,
  fileRequestOf,
  type FileRequest,
  type SharedFileBytes,
} from "./app-shared-files.js";
import { clientErr, ok, type APIGatewayResponse } from "./handler-utils.js";
import type { Decision, SetScope } from "./request-scope.js";

/** The address of the list of sets, and the prefix of every address of a set. */
export const SETS_ROUTE = "/app-data/sets";

/** The set that an address names, whether or not the set exists, or null for any other address. */
export function setOf(subPath: string): string | null {
  if (subPath === SETS_ROUTE) return EVERYONE_SET_ID;
  if (!subPath.startsWith(`${SETS_ROUTE}/`)) return null;
  return subPath.slice(SETS_ROUTE.length + 1).split("/")[0]!;
}

type SetRequest =
  | { readonly kind: "sets" }
  | { readonly kind: "people" }
  | { readonly kind: "files"; readonly request: FileRequest }
  | { readonly kind: "rows"; readonly table: string };

/** The request behind an address of the set `setId`, or null for one that does not exist. */
export function setRequestOf(method: string, subPath: string, setId: string): SetRequest | null {
  if (subPath === SETS_ROUTE) return method === "GET" ? { kind: "sets" } : null;
  const below = `${SETS_ROUTE}/${setId}`;
  if (subPath === `${below}/people`) return method === "GET" ? { kind: "people" } : null;
  if (subPath === `${below}/files` || subPath.startsWith(`${below}/files/`)) {
    const request = fileRequestOf(method, subPath.slice(`${below}/files`.length));
    return request && { kind: "files", request };
  }
  const table = subPath.startsWith(`${below}/db/`) ? subPath.slice(`${below}/db/`.length) : "";
  if (!/^[A-Za-z0-9_-]+$/.test(table)) return null;
  return { kind: "rows", table };
}

export interface SetRequestInput {
  readonly method: string;
  readonly subPath: string;
  readonly query: Readonly<Record<string, string | undefined>>;
  readonly body: string;
  /** Whether the app's own server code marked the request, which the data proxy never does. */
  readonly appServer: boolean;
}

/** What the answer needs from the request's connections. Each opens on first use. */
export interface SetConnections {
  /** A connection of the app's role. */
  openApp(): Promise<DatabaseClient>;
  /** A connection of Starkeep Drive with no user, for the names. */
  openPlatform(): Promise<DatabaseClient>;
  /** The clock of the set in this container. */
  clock(client: DatabaseClient): Promise<HLCClock>;
  /** The bytes of the set's files, through a session that reaches no others. */
  openFiles(): Promise<SharedFileBytes>;
}

export async function answerSetRequest(
  scope: SetScope,
  input: SetRequestInput,
  connections: SetConnections,
): Promise<APIGatewayResponse> {
  const request = setRequestOf(input.method, input.subPath, scope.libraryId);
  if (!request) return clientErr("Not found", 404);
  const client = noting(await connections.openApp());
  if (request.kind === "files") {
    if (!(await keepsSharedFiles(client, scope.appId))) {
      return clientErr("This app keeps no shared files", 404);
    }
    if (!input.appServer) {
      return clientErr("Only the app's own server reaches shared files", 403, APP_SERVER_ONLY);
    }
    try {
      return await answerFileRequest(scope, request.request, input.body, {
        client,
        openFiles: connections.openFiles,
      });
    } catch (err) {
      if (!isRetryableDsqlConflict(err)) throw err;
      return clientErr(CONFLICT_MESSAGE, 503);
    }
  }
  const namespace = await loadSharedNamespace(client, scope.appId);
  if (!namespace) return clientErr("This app keeps no shared entries", 404);

  if (request.kind === "sets") return ok({ sets: [{ id: scope.libraryId, kind: "everyone" }] });
  if (request.kind === "people") {
    const ids = idsOf(input.query["ids"]);
    if (ids === null) return clientErr("ids is a list of people's IDs, with commas between", 400);
    try {
      const platform = await connections.openPlatform();
      return ok(await peopleOfSet(scope, ids, { platform, client, namespace }));
    } catch (err) {
      console.error("[app-shared-data] reading the names failed:", err);
      return clientErr("The cloud could not read the names. Try again.", 503);
    }
  }
  const entries = sharedEntries(scope, client, namespace, await connections.clock(client));
  try {
    const answer = await answerRowRequest(entries, request.table, {
      method: input.method,
      query: input.query,
      body: input.body || "{}",
    });
    return answer ? ok(answer.body, answer.status) : clientErr("Not found", 404);
  } catch (err) {
    const refusal = refusalOf(err, client);
    if (!refusal) throw err;
    return refusal;
  }
}

/** How many bytes the personal and the shared part of one sync answer take together. */
const SYNC_ANSWER_MAX_BYTES = 5 * 1024 * 1024;

/**
 * The shared part of a sync, for a signed-in computer. The apps of the person
 * are asked again, because the personal part can take a while. A failure becomes
 * `error`, so the personal part arrives, and the computer keeps its copy.
 */
export async function answerSharedPart(
  request: unknown,
  personalBytes: number,
  deps: {
    decide(): Promise<Decision>;
    clock(scope: SetScope): Promise<HLCClock>;
    client: DatabaseClient;
  },
): Promise<SharedExchangeAnswer> {
  try {
    const decision = await deps.decide();
    if (!decision.ok || decision.scope.reaches !== "set") {
      return { error: decision.ok ? "no-set" : decision.reason };
    }
    const { scope } = decision;
    return await answerSharedExchange(request, {
      appId: scope.appId,
      setId: scope.libraryId,
      writer: scope,
      client: deps.client,
      clock: await deps.clock(scope),
      roomBytes: SYNC_ANSWER_MAX_BYTES - personalBytes,
    });
  } catch (err) {
    console.error("[app-shared-data] the shared part of a sync failed:", err);
    return { error: "unavailable" };
  }
}

/** The shared part in numbers, for the log. It names no person and no entry. */
export function sharedPartCounts(answer: SharedExchangeAnswer) {
  if ("error" in answer) return { error: answer.error };
  const answers = answer.sets.flatMap((set) => set.answers);
  const count = (result: string) => answers.filter((a) => a.result === result).length;
  return {
    kept: count("kept"),
    refused: count("refused"),
    waiting: count("later") + count("clock"),
    news: answer.sets.reduce((sum, set) => sum + set.news.length, 0),
    more: answer.sets.some((set) => set.more),
  };
}

/** Reads and writes of the shared tables, for the person of the scope. */
export function sharedEntries(
  scope: SetScope,
  client: DatabaseClient,
  namespace: AppSyncableNamespace,
  clock: HLCClock,
): Pick<AppSpecificOperations, "insertRow" | "updateRow" | "deleteRow" | "query"> {
  const { appId, libraryId } = scope;
  const only = {
    get: (id: string) => (id === appId ? namespace : null),
    list: () => [namespace],
  };
  const applier = new DsqlSharedEntryApplier(client, namespace, libraryId, scope, clock);
  const entries = createAppSpecificFactory({
    namespace: only,
    applier,
    clock,
    userId: () => libraryId,
  })({ subjectType: "app", subjectId: appId })!;
  return {
    query: entries.query,
    deleteRow: entries.deleteRow,
    // The author comes from the scope, so a value of the request counts for nothing.
    insertRow: (table, row, options) => entries.insertRow(table, withoutAuthor(row), options),
    updateRow: (table, where, patch, options) =>
      entries.updateRow(table, where, withoutAuthor(patch), options),
  };
}

function withoutAuthor(row: Record<string, unknown>): Record<string, unknown> {
  const { [AUTHOR_COLUMN]: _author, ...rest } = row;
  return rest;
}

/** The IDs of `?ids=`, each one once, `undefined` without the parameter, and null for a wrong one. */
function idsOf(value: string | undefined): readonly string[] | undefined | null {
  if (value === undefined) return undefined;
  const ids = [...new Set(value.split(",").filter((id) => id !== ""))];
  return ids.every((id) => USER_SEGMENT_PATTERN.test(id)) ? ids : null;
}

/**
 * Without `ids`, the people with a name who may use the app. With `ids`, one
 * answer for each ID, also of a person who lost the app, because the entries
 * still name their author. An ID that has no name, or that belongs to nobody
 * whom the app knows, comes back alone, so the app learns no other name.
 */
async function peopleOfSet(
  scope: SetScope,
  ids: readonly string[] | undefined,
  from: { platform: DatabaseClient; client: DatabaseClient; namespace: AppSyncableNamespace },
): Promise<{ id: string; name?: string }[]> {
  const named = await loadAccountNames(from.platform, scope.appId, ids);
  if (ids === undefined) {
    return named.filter(({ hasApp }) => hasApp).map(({ id, name }) => ({ id, name }));
  }
  const others = named.filter(({ hasApp }) => !hasApp).map(({ id }) => id);
  const authors = await authorsAmong(scope, others, from.client, from.namespace);
  const known = new Map(
    named.filter(({ id, hasApp }) => hasApp || authors.has(id)).map(({ id, name }) => [id, name]),
  );
  return ids.map((id) => {
    const name = known.get(id);
    return name === undefined ? { id } : { id, name };
  });
}

/** Which of these people added an entry, deleted or not. */
async function authorsAmong(
  { appId, libraryId }: SetScope,
  people: readonly string[],
  client: DatabaseClient,
  namespace: AppSyncableNamespace,
): Promise<ReadonlySet<string>> {
  const authors = new Set<string>();
  if (people.length === 0) return authors;
  for (const { name } of namespace.tables) {
    const { sql, parameters } = ownerScopedCompiler(libraryId)
      .selectFrom(cloudAppTable(appId, sharedTableStoredAs(name)))
      .select(AUTHOR_COLUMN)
      .distinct()
      .where(AUTHOR_COLUMN, "in", [...people])
      .compile();
    const { rows } = await withOccRetry("shared.authors", () => client.query(sql, [...parameters]));
    for (const row of rows) authors.add(String(row[AUTHOR_COLUMN]));
  }
  return authors;
}

const failures = new WeakMap<DatabaseClient, WeakSet<object>>();

/** The client, which remembers the errors of the database, so that no other error reads as one. */
function noting(client: DatabaseClient): DatabaseClient {
  const seen = new WeakSet<object>();
  const noted: DatabaseClient = {
    async query(text, values) {
      try {
        return await client.query(text, values);
      } catch (err) {
        if (typeof err === "object" && err !== null) seen.add(err);
        throw err;
      }
    },
    end: () => client.end(),
  };
  failures.set(noted, seen);
  return noted;
}

const CONFLICT_MESSAGE = "Too many changes met at the same moment. Try again.";

/** What a refused request answers, or null for a failure of the server. */
function refusalOf(err: unknown, client: DatabaseClient): APIGatewayResponse | null {
  if (err instanceof NotTheAuthor) return clientErr(err.message, 403, NOT_AUTHOR);
  if (err instanceof EntryTooLarge) return clientErr(err.message, 400, ENTRY_TOO_LARGE);
  if (err instanceof UnknownChangeRule) return clientErr(err.message, 503);
  if (isRetryableDsqlConflict(err)) {
    return clientErr(CONFLICT_MESSAGE, 503);
  }
  if (!(err instanceof Error)) return null;
  if (failures.get(client)?.has(err)) {
    // A value that the table cannot hold, a column that it does not have, or a
    // text above a limit of the database (54000).
    const { code } = err as { code?: unknown };
    const isValue = typeof code === "string" && /^(2[23]...|42703|54000)$/.test(code);
    return isValue ? clientErr(err.message, 400) : null;
  }
  // The parser and the checks of a row throw plain errors about the request.
  return clientErr(err.message, 400);
}
