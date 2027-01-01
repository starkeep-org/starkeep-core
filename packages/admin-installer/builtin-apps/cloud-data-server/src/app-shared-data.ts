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
 * - `/<set>/files` takes the four requests of `app-shared-files.ts`, as
 *   `/<group>/files` does.
 *
 * Groups have addresses of their own beside these, in `group-routes.ts`.
 *
 * Nothing else matches. Only the app's server for a signed-in person gets here.
 * Everything below takes a {@link SetScope}, so no function here reaches a
 * person's own rows, and it knows the app's shared tables alone. An app without
 * shared tables gets the same 404 as an unknown address.
 */
import {
  answerRowRequest,
  createAppSpecificFactory,
  type AppSpecificOperations,
  type AppSyncableNamespace,
} from "@starkeep/common-data-api";
import {
  ALL_GROUPS_ID,
  APP_SERVER_ONLY,
  AUTHOR_COLUMN,
  ENTRY_TOO_LARGE,
  EVERYONE_SET_ID,
  NOT_AUTHOR,
  PARENT_DELETED,
  READ_ONLY,
  ASKED_PEOPLE_WRONG,
  askedPeople,
  type HLCClock,
  type SharedExchangeAnswer,
  type SharedPeople,
  USER_SEGMENT_PATTERN,
  peopleOfGroup,
} from "@starkeep/protocol-primitives";
import {
  DsqlSharedEntryApplier,
  EntryTooLarge,
  NotTheAuthor,
  ParentDeleted,
  ReadOnly,
  UnknownChangeRule,
  isRetryableDsqlConflict,
  keepsSharedFiles,
  loadGroupNamespace,
  loadSharedNamespace,
  loadTablesOfSets,
  ownersReadCompiler,
  sharedTableName,
  withOccRetry,
  type DatabaseClient,
  answerSharedExchange,
} from "@starkeep/storage-aurora-dsql";
import { loadAccountNames } from "./account-names.js";
import { listGroups } from "./app-groups.js";
import {
  answerFileRequest,
  deleteRemovedBytes,
  fileRequestOf,
  type FileConnections,
  type FileRequest,
  type FileScope,
} from "./app-shared-files.js";
import { clientErr, ok, type APIGatewayResponse } from "./handler-utils.js";
import {
  decideListedGroup,
  type Decision,
  type GroupScope,
  type Reaches,
  type SetScope,
} from "./request-scope.js";

/** The address of the list of sets, and the prefix of every address of a set. */
export const SETS_ROUTE = "/app-data/sets";

/**
 * What an address asks for: the set of all users, one group or all groups of the
 * person, whether or not it exists. Null for any other address.
 */
export function sharedDataOf(subPath: string): Reaches | null {
  if (subPath === SETS_ROUTE) return { kind: "set", id: EVERYONE_SET_ID };
  if (!subPath.startsWith(`${SETS_ROUTE}/`)) return null;
  const id = subPath.slice(SETS_ROUTE.length + 1).split("/")[0]!;
  if (id === ALL_GROUPS_ID) return { kind: "groups" };
  return { kind: id === EVERYONE_SET_ID ? "set" : "group", id };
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
export interface SetConnections extends FileConnections {
  /** A connection of the app's role. */
  openApp(): Promise<DatabaseClient>;
  /** A connection of Starkeep Drive with no user, for the names. */
  openPlatform(): Promise<DatabaseClient>;
  /** The clock of a set in this container. */
  clock(client: DatabaseClient, scope: SetScope | GroupScope): Promise<HLCClock>;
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
    return answerFiles(scope, request.request, input, connections, client);
  }
  const namespace = await loadSharedNamespace(client, scope.appId);
  if (request.kind === "people") {
    // The owner of a group picks people from this list, also in an app that keeps
    // no entries for all users.
    if (!namespace && !(await loadGroupNamespace(client, scope.appId))) return keepsNone();
    return answerPeople(scope, input, connections, { client, namespace });
  }
  if (!namespace) return keepsNone();
  if (request.kind === "sets") return ok({ sets: [{ id: scope.libraryId, kind: "everyone" }] });
  return answerEntries(scope, request.table, input, connections, { client, namespace });
}

/** A request for the files of all users, or of a group, of an app that keeps such files. */
export async function answerFiles(
  scope: FileScope,
  request: FileRequest,
  { appServer, body }: SetRequestInput,
  { openFiles, openLeftovers, openPlatform }: SetConnections,
  client: DatabaseClient,
): Promise<APIGatewayResponse> {
  if (!appServer) {
    return clientErr("Only the app's own server reaches shared files", 403, APP_SERVER_ONLY);
  }
  try {
    return await answerFileRequest(scope, request, body, {
      client,
      openFiles,
      openLeftovers,
      openPlatform,
    });
  } catch (err) {
    if (!isRetryableDsqlConflict(err)) throw err;
    return clientErr(CONFLICT_MESSAGE, 503);
  }
}

const keepsNone = () => clientErr("This app keeps no shared entries", 404);

/** The connection of the app, and the tables that the scope may name. */
export interface SharedTables {
  /** From {@link noting}. */
  readonly client: DatabaseClient;
  readonly namespace: AppSyncableNamespace;
}

/** Names for a set, or for a group whose list {@link SetRequestInput.query} does not decide. */
export async function answerPeople(
  scope: SetScope | GroupScope,
  input: SetRequestInput,
  connections: SetConnections,
  from: { readonly client: DatabaseClient; readonly namespace: AppSyncableNamespace | null },
  /** The people whom the asking person knows without an entry of theirs. */
  known: (platform: DatabaseClient) => Promise<readonly string[]> = async () => [],
): Promise<APIGatewayResponse> {
  const ids = askedPeople(input.query["ids"]);
  if (ids === null) return clientErr(ASKED_PEOPLE_WRONG, 400);
  try {
    const platform = await connections.openPlatform();
    const sets = [{ ids: [scope.libraryId], tables: from.namespace?.tables ?? [] }];
    const source = { appId: scope.appId, platform, client: from.client, sets };
    return ok(await peopleOf(ids, source, await known(platform)));
  } catch (err) {
    console.error("[app-shared-data] reading the names failed:", err);
    return clientErr("The cloud could not read the names. Try again.", 503);
  }
}

/** The four requests for the rows of one table. */
export async function answerEntries(
  scope: SetScope | GroupScope,
  table: string,
  input: SetRequestInput,
  connections: SetConnections,
  { client, namespace }: SharedTables,
): Promise<APIGatewayResponse> {
  const clock = await connections.clock(client, scope);
  const filesGone: string[] = [];
  const entries = sharedEntries(scope, client, namespace, clock, (ids) => filesGone.push(...ids));
  try {
    const answer = await answerRowRequest(entries, table, {
      method: input.method,
      query: input.query,
      body: input.body || "{}",
    });
    return answer ? ok(answer.body, answer.status) : clientErr("Not found", 404);
  } catch (err) {
    const refusal = refusalOf(err, client);
    if (!refusal) throw err;
    return refusal;
  } finally {
    // Also after a failure, because an earlier transaction can have removed some.
    await deleteRemovedBytes(scope, filesGone, connections);
  }
}

/**
 * The shared part of an exchange, for a browser's copy of the app. The sets come
 * from the decision about the person and from the lists of groups, and never from
 * the request. The person is asked about again, because the personal part can take
 * a while. A failure becomes `error`, so the personal part arrives, and the browser
 * keeps its copy.
 */
export async function answerSharedPart(
  request: unknown,
  roomBytes: number,
  deps: {
    decide(): Promise<Decision>;
    clock(set: { readonly appId: string; readonly libraryId: string }): Promise<HLCClock>;
    client: DatabaseClient;
    /** A connection of Starkeep Drive with no user, for the groups and the names. */
    openPlatform(): Promise<DatabaseClient>;
  } & Pick<FileConnections, "openFiles">,
): Promise<SharedExchangeAnswer> {
  const { client } = deps;
  let ownGroups: GroupScope[] = [];
  const filesGone = new Map<string, string[]>();
  try {
    const decision = await deps.decide();
    if (!decision.ok || decision.scope.reaches !== "set") {
      return { error: decision.ok ? "no-set" : decision.reason };
    }
    const { scope } = decision;
    const { appId, personId } = scope;
    return await answerSharedExchange(request, {
      appId,
      setsOf: async (ofGroups) => {
        const listed = ofGroups ? await listGroups(await deps.openPlatform(), appId, personId) : [];
        ownGroups = listed.map((group) => decideListedGroup(scope, group));
        return [
          { id: scope.libraryId, writer: scope },
          ...listed.map((group, i) => ({ id: group.id, writer: ownGroups[i]!, group })),
        ];
      },
      client,
      clockOf: (setId) => deps.clock({ appId, libraryId: setId }),
      roomBytes,
      filesGone: (setId, ids) => {
        filesGone.set(setId, [...(filesGone.get(setId) ?? []), ...ids]);
      },
      peopleOf: async (sets, ids) => {
        const tables = await loadTablesOfSets(client, appId);
        if (!tables) return { users: [], authors: [] };
        const groups = sets.flatMap(({ group }) => group ?? []);
        const from = {
          appId,
          platform: await deps.openPlatform(),
          client,
          sets: [
            { ids: [scope.libraryId], tables: tables.everyone },
            { ids: groups.map(({ id }) => id), tables: tables.groups },
          ],
        };
        return peopleForCopy(ids, from, groups.flatMap(peopleOfGroup));
      },
    });
  } catch (err) {
    console.error("[app-shared-data] the shared part of an exchange failed:", err);
    return { error: "unavailable" };
  } finally {
    for (const group of ownGroups) {
      await deleteRemovedBytes(group, filesGone.get(group.libraryId) ?? [], deps);
    }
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
    ...(answer.people ? { people: answer.people.users.length } : {}),
  };
}

/** Reads and writes of the tables of the scope's kind, for the person of the scope. */
export function sharedEntries(
  scope: SetScope | GroupScope,
  client: DatabaseClient,
  namespace: AppSyncableNamespace,
  clock: HLCClock,
  filesGone?: (ids: readonly string[]) => void,
): Pick<AppSpecificOperations, "insertRow" | "updateRow" | "deleteRow" | "query"> {
  const { appId, libraryId } = scope;
  const only = {
    get: (id: string) => (id === appId ? namespace : null),
    list: () => [namespace],
  };
  const applier = new DsqlSharedEntryApplier(client, namespace, libraryId, scope, clock, filesGone);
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

/** Where the names come from, and the sets in which an author counts as known. */
interface NameSource {
  readonly appId: string;
  readonly platform: DatabaseClient;
  readonly client: DatabaseClient;
  readonly sets: readonly {
    readonly ids: readonly string[];
    readonly tables: AppSyncableNamespace["tables"];
  }[];
}

/**
 * Without `ids`, the people with a name who may use the app. With `ids`, one
 * answer for each ID, also of a person who lost the app, because the entries
 * still name their author. An ID that has no name, or that belongs to nobody
 * whom the app knows, comes back alone, so the app learns no other name.
 */
async function peopleOf(
  ids: readonly string[] | undefined,
  from: NameSource,
  known: readonly string[],
): Promise<{ id: string; name?: string }[]> {
  const named = await loadAccountNames(from.platform, from.appId, ids);
  if (ids === undefined) {
    return named.filter(({ hasApp }) => hasApp).map(({ id, name }) => ({ id, name }));
  }
  const others = named.filter(({ id, hasApp }) => !hasApp && !known.includes(id));
  const authors = await authorsAmong(
    others.map(({ id }) => id),
    from,
  );
  const names = new Map(
    named
      .filter((person) => !others.includes(person) || authors.has(person.id))
      .map(({ id, name }) => [id, name]),
  );
  return ids.map((id) => {
    const name = names.get(id);
    return name === undefined ? { id } : { id, name };
  });
}

/** Which of these people added an entry in one of the sets, deleted or not. */
async function authorsAmong(
  people: readonly string[],
  { appId, client, sets }: NameSource,
): Promise<ReadonlySet<string>> {
  const authors = new Set<string>();
  if (people.length === 0) return authors;
  for (const { ids, tables } of sets) {
    for (const table of ids.length > 0 ? tables : []) {
      const { sql, parameters } = ownersReadCompiler(ids)
        .selectFrom(sharedTableName(appId, table))
        .select(AUTHOR_COLUMN)
        .distinct()
        .where(AUTHOR_COLUMN, "in", [...people])
        .compile();
      const { rows } = await withOccRetry("shared.authors", () =>
        client.query(sql, [...parameters]),
      );
      for (const row of rows) authors.add(String(row[AUTHOR_COLUMN]));
    }
  }
  return authors;
}

const failures = new WeakMap<DatabaseClient, WeakSet<object>>();

/** The client, which remembers the errors of the database, so that no other error reads as one. */
export function noting(client: DatabaseClient): DatabaseClient {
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

export const CONFLICT_MESSAGE = "Too many changes met at the same moment. Try again.";

/** What a refused request answers, or null for a failure of the server. */
export function refusalOf(err: unknown, client: DatabaseClient): APIGatewayResponse | null {
  if (err instanceof ReadOnly) return clientErr(err.message, 403, READ_ONLY);
  if (err instanceof NotTheAuthor) return clientErr(err.message, 403, NOT_AUTHOR);
  if (err instanceof ParentDeleted) return clientErr(err.message, 409, PARENT_DELETED);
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

/** What {@link peopleOf} answers without `ids`, and with them for everybody else. */
async function peopleForCopy(
  ids: readonly string[],
  from: NameSource,
  inGroups: readonly string[],
): Promise<SharedPeople> {
  const users = (await peopleOf(undefined, from, [])) as SharedPeople["users"];
  const known = new Set(users.map(({ id }) => id));
  const others = [...new Set(ids)].filter((id) => USER_SEGMENT_PATTERN.test(id) && !known.has(id));
  return { users, authors: await peopleOf(others, from, inGroups) };
}
