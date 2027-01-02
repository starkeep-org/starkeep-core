/**
 * Groups in app shared data: a part of the entries for people whom a user of your
 * app picks, such as a project in a todo app.
 *
 * Mark a table under `infraRequirements.appSharedData` with `"in": "groups"`. Any
 * user of the app creates a group and is its one owner. The owner lets other users
 * of the app read, or read and write. The cloud keeps the list of people and
 * checks it at every request, so the checks of your app only shape the page. In a
 * group, a table's rule "everyone" means everybody who may write, and under
 * "author" the group's owner may delete an entry of another person.
 *
 * For the entries of a group, name it in the caller of the functions for shared
 * entries: `listSharedEntries(appId, "tasks", { ...caller, group: id })`.
 *
 * A text that is no group's ID gets the answer `no-group`, and no request leaves.
 * Groups need the app in the cloud. On a computer, every other call reports
 * `cloudRequired`.
 *
 * A browser can keep a copy of a group's tables with `"offline": true`. Your page
 * calls the same functions from `@starkeep/app-client/browser/shared-data`. The copy
 * answers `listGroups` and every call for entries. A call that changes a group goes
 * to your app's data proxy and throws without a connection, as `fetch` does. The
 * copy then syncs within seconds, and `onEntries` tells the page when the list is new.
 */
import { ALL_GROUPS_ID, type AppGroup, type GroupRight } from "@starkeep/protocol-primitives";
import {
  call,
  groupPath,
  readPage,
  type CopyCaller,
  type SharedDataCaller,
  type SharedDataResult,
  type SharedEntry,
  type SharedEntryQuery,
} from "./shared-data";

export { isGroupId, newGroupId } from "./group-id";
export type { AppGroup, GroupRight };

const GROUPS = `/app-data/sets/${ALL_GROUPS_ID}`;
/** The person who asks, or the page's copy, for a call that names its group itself. */
type Person = Omit<SharedDataCaller, "group"> | Omit<CopyCaller, "group">;

/** Every group that the person owns, writes in or reads, in one request. */
export async function listGroups(
  appId: string,
  caller: Person,
): Promise<SharedDataResult<AppGroup[]>> {
  return knowsGroups(
    await call(appId, GROUPS, person(caller), (body) => (body as { groups: AppGroup[] }).groups),
  );
}

/** An entry that a new group starts with, such as the one that holds its name. */
export interface FirstEntry {
  readonly table: string;
  readonly row: Readonly<Record<string, unknown>>;
}

/**
 * Create a group with an ID of `newGroupId`. The signed-in person becomes its
 * owner. After a lost answer, send the same request again: you get the same group.
 * After a refusal, and with other first entries, take a new ID.
 *
 * Nobody ever sees the group without its first entries, of which it takes up to
 * 20. Name every column of a row, as for `putSharedEntry`.
 */
export async function createGroup(
  appId: string,
  id: string,
  caller: Person,
  { entries = [] }: { entries?: readonly FirstEntry[] } = {},
): Promise<SharedDataResult<AppGroup>> {
  const body = { id, ...(entries.length > 0 ? { entries } : {}) };
  const read = (answer: unknown) => answer as { group: AppGroup; entries?: number };
  const created = knowsGroups(
    await call(appId, GROUPS, person(caller), read, { method: "POST", body }),
  );
  if (!created.ok) return created;
  const { group, entries: stored = 0 } = created.value;
  if (stored === entries.length) return { ok: true, value: group };
  return {
    ok: false,
    cloudRequired: false,
    reason: "other",
    status: 200,
    error: "The cloud created the group without its first entries. Its Starkeep needs an update.",
  };
}

/**
 * Let a user of the app read the group, or read and write in it. The new right
 * takes the place of an earlier one. Only the group's owner may do this.
 */
export async function setGroupMember(
  appId: string,
  group: string,
  personId: string,
  can: GroupRight,
  caller: Person,
): Promise<SharedDataResult<null>> {
  return call(appId, memberPath(group, personId), { ...caller, group }, () => null, {
    method: "PUT",
    body: { can },
  });
}

/** Take a person off the list, from the next request on. The person's entries stay in the group. */
export async function removeGroupMember(
  appId: string,
  group: string,
  personId: string,
  caller: Person,
): Promise<SharedDataResult<null>> {
  return call(appId, memberPath(group, personId), { ...caller, group }, () => null, {
    method: "DELETE",
  });
}

/** Delete the group for everybody. Nobody can bring it back, and its ID never works again. */
export async function deleteGroup(
  appId: string,
  group: string,
  caller: Person,
): Promise<SharedDataResult<null>> {
  return call(appId, groupPath(group), { ...caller, group }, () => null, { method: "DELETE" });
}

/** An entry with the ID of its group. */
export interface GroupEntry extends SharedEntry {
  group_id: string;
}

/**
 * One page of a table's entries in all groups of the person. Two groups may each
 * hold an entry with the same key, so tell entries apart by the group and the key.
 */
export async function listEntriesOfAllGroups(
  appId: string,
  table: string,
  caller: Person,
  query: SharedEntryQuery = {},
): Promise<SharedDataResult<{ entries: GroupEntry[]; pageToken: string | null }>> {
  const path = `${GROUPS}/db/${encodeURIComponent(table)}`;
  return knowsGroups(await readPage<GroupEntry>(appId, path, person(caller), query));
}

const memberPath = (group: string, personId: string) =>
  `${groupPath(group)}/members/${encodeURIComponent(personId)}`;

const person = (caller: Person) => ({ ...caller, group: undefined });

/** The answer, with the reason why a cloud has no address for groups. */
function knowsGroups<T>(result: SharedDataResult<T>): SharedDataResult<T> {
  if (result.ok || result.cloudRequired || result.status !== 404) return result;
  return {
    ...result,
    error: "The cloud keeps no groups for this app. Its Starkeep may need an update.",
  };
}
