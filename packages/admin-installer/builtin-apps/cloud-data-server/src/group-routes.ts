/**
 * Groups in app shared data through the broker (STA-625). The addresses stand
 * below `/apps/<app>/app-data/sets`, beside those of `app-shared-data.ts`:
 *
 * - `GET /groups` lists the groups of the person, and `POST /groups` creates one
 *   with the ID that the app picked.
 * - `GET /groups/db/<table>` reads one table over all groups of the person.
 * - `DELETE /<group>` deletes the group.
 * - `PUT` and `DELETE /<group>/members/<person>` give and take a right.
 * - `GET /<group>/people?ids=` answers names.
 * - `/<group>/db/<table>` reads and changes entries, as for all users.
 * - `/<group>/files` takes the four requests of `app-shared-files.ts`.
 *
 * The decision in `request-scope.ts` read the group's list before a request gets
 * here, so a {@link GroupScope} says what the person may do. A person outside the
 * list gets the 404 of an address that does not exist.
 */
import { queryParamsFrom } from "@starkeep/common-data-api";
import {
  ALL_GROUPS_ID,
  GROUP_EXISTS,
  GROUP_ID_PATTERN,
  GROUP_RIGHTS,
  NOT_OWNER,
  USER_SEGMENT_PATTERN,
  type GroupRight,
} from "@starkeep/protocol-primitives";
import {
  isRetryableDsqlConflict,
  keepsGroupFiles,
  loadGroupNamespace,
  readGroups,
} from "@starkeep/storage-aurora-dsql";
import { loadAccountNames } from "./account-names.js";
import {
  GROUPS_UNAVAILABLE_MESSAGE,
  createGroup,
  deleteGroup,
  listGroups,
  removePlace,
  setPlace,
} from "./app-groups.js";
import {
  CONFLICT_MESSAGE,
  SETS_ROUTE,
  answerEntries,
  answerFiles,
  answerPeople,
  answerSetRequest,
  noting,
  refusalOf,
  type SetConnections,
  type SetRequestInput,
  type SharedTables,
} from "./app-shared-data.js";
import { fileRequestOf, removeFilesWithGroup } from "./app-shared-files.js";
import { clientErr, ok, type APIGatewayResponse } from "./handler-utils.js";
import type { GroupScope, GroupsScope, SetScope } from "./request-scope.js";

const notFound = () => clientErr("Not found", 404);

/** Every request of an app's shared data ends here, for all users and for groups. */
export async function answerSharedDataRequest(
  scope: SetScope | GroupScope | GroupsScope,
  input: SetRequestInput,
  connections: SetConnections,
): Promise<APIGatewayResponse> {
  if (scope.reaches === "set") return answerSetRequest(scope, input, connections);
  const id = scope.reaches === "groups" ? ALL_GROUPS_ID : scope.libraryId;
  const below = `${SETS_ROUTE}/${id}`;
  if (input.subPath !== below && !input.subPath.startsWith(`${below}/`)) return notFound();
  const rest = input.subPath.slice(below.length);
  const client = noting(await connections.openApp());
  const namespace = await loadGroupNamespace(client, scope.appId);
  if (!namespace) return notFound();
  const tables = { client, namespace };
  return scope.reaches === "groups"
    ? answerGroups(scope, rest, input, connections, tables)
    : answerGroup(scope, rest, input, connections, tables);
}

/** The table of `/db/<table>`, or null for any other address. */
const tableOf = (rest: string) => /^\/db\/([A-Za-z0-9_-]+)$/.exec(rest)?.[1] ?? null;

async function answerGroups(
  { appId, personId }: GroupsScope,
  rest: string,
  { method, query, body }: SetRequestInput,
  { openPlatform }: SetConnections,
  { client, namespace }: SharedTables,
): Promise<APIGatewayResponse> {
  if (rest === "" && method === "GET") {
    return overTheLists(async () =>
      ok({ groups: await listGroups(await openPlatform(), appId, personId) }),
    );
  }
  if (rest === "" && method === "POST") {
    const groupId = fieldOf(body, "id");
    if (typeof groupId !== "string" || !GROUP_ID_PATTERN.test(groupId)) {
      return clientErr('id is "set-" with a random UUID in lower case', 400);
    }
    return overTheLists(async () => {
      const group = await createGroup(await openPlatform(), { appId, groupId }, personId);
      return group ? ok({ group }) : clientErr("Pick another id", 409, GROUP_EXISTS);
    });
  }
  const table = tableOf(rest);
  if (table === null || method !== "GET") return notFound();
  return overTheLists(async () => {
    const groups = await listGroups(await openPlatform(), appId, personId);
    const ids = groups.map(({ id }) => id);
    try {
      const page = await readGroups(client, namespace, ids, table, queryParamsFrom(query));
      return ok({ rows: page.rows, truncated: page.truncated, page_token: page.pageToken });
    } catch (err) {
      const refusal = refusalOf(err, client);
      if (!refusal) throw err;
      return refusal;
    }
  });
}

async function answerGroup(
  scope: GroupScope,
  rest: string,
  input: SetRequestInput,
  connections: SetConnections,
  tables: SharedTables,
): Promise<APIGatewayResponse> {
  const { appId, personId, libraryId: groupId } = scope;
  const { method } = input;
  const table = tableOf(rest);
  if (table !== null) return answerEntries(scope, table, input, connections, tables);

  if (rest === "/files" || rest.startsWith("/files/")) {
    const request = fileRequestOf(method, rest.slice("/files".length));
    if (!request || !(await keepsGroupFiles(tables.client, appId))) return notFound();
    return answerFiles(scope, request, input, connections, tables.client);
  }

  if (rest === "/people" && method === "GET") {
    // The people of the app stand at the address of all users.
    if (input.query["ids"] === undefined) return notFound();
    return answerPeople(scope, input, connections, tables, async (platform) => {
      const group = (await listGroups(platform, appId, personId)).find(({ id }) => id === groupId);
      return group ? [group.owner, ...group.people.map(({ id }) => id)] : [];
    });
  }

  const person = /^\/members\/([^/]+)$/.exec(rest)?.[1];
  const deletesGroup = rest === "" && method === "DELETE";
  if (!deletesGroup && !(person !== undefined && (method === "PUT" || method === "DELETE"))) {
    return notFound();
  }
  if (scope.can !== "owner") {
    return clientErr("Only the owner of the group may do this", 403, NOT_OWNER);
  }
  const group = { appId, groupId };
  if (person === undefined) {
    return overTheLists(async () => {
      await deleteGroup(await connections.openPlatform(), group);
      const { openFiles, openLeftovers, openPlatform } = connections;
      const { client } = tables;
      await removeFilesWithGroup(scope, { client, openFiles, openLeftovers, openPlatform });
      return ok({});
    });
  }
  if (!USER_SEGMENT_PATTERN.test(person)) return clientErr("This is no person's ID", 400);
  if (person === personId) return clientErr("The owner always has every right", 400);
  if (method === "DELETE") {
    return overTheLists(async () => {
      await removePlace(await connections.openPlatform(), group, person);
      return ok({});
    });
  }
  const can = fieldOf(input.body, "can");
  if (!GROUP_RIGHTS.some((right) => right === can)) {
    return clientErr('can is "read" or "write"', 400);
  }
  return overTheLists(async () => {
    const platform = await connections.openPlatform();
    const [account] = await loadAccountNames(platform, appId, [person]);
    if (!account?.hasApp)
      return clientErr("The app's list of people does not name this person", 400);
    await setPlace(platform, group, person, can as GroupRight);
    return ok({});
  });
}

/** One field of a JSON object, or undefined for any other body. */
function fieldOf(body: string, name: string): unknown {
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value !== "object" || value === null) return undefined;
    return (value as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

/** Work with the lists. A failure of the database never says anything about a group. */
async function overTheLists(work: () => Promise<APIGatewayResponse>): Promise<APIGatewayResponse> {
  try {
    return await work();
  } catch (err) {
    if (isRetryableDsqlConflict(err)) return clientErr(CONFLICT_MESSAGE, 503);
    console.error("[app-groups] a request about groups failed:", err);
    return clientErr(GROUPS_UNAVAILABLE_MESSAGE, 503);
  }
}
