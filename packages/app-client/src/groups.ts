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
 */
import { ALL_GROUPS_ID, type AppGroup, type GroupRight } from "@starkeep/protocol-primitives";
import {
  call,
  groupPath,
  readPage,
  type SharedDataCaller,
  type SharedDataResult,
  type SharedEntry,
  type SharedEntryQuery,
} from "./shared-data";

export { isGroupId, newGroupId } from "./group-id";
export type { AppGroup, GroupRight };

const GROUPS = `/app-data/sets/${ALL_GROUPS_ID}`;
/** The person who asks, for a call that names its group itself. */
type Person = Omit<SharedDataCaller, "group">;

/** Every group that the person owns, writes in or reads, in one request. */
export async function listGroups(
  appId: string,
  caller: Person,
): Promise<SharedDataResult<AppGroup[]>> {
  return knowsGroups(
    await call(appId, GROUPS, person(caller), (body) => (body as { groups: AppGroup[] }).groups),
  );
}

/**
 * Create a group with an ID of `newGroupId`. The signed-in person becomes
 * its owner. After a lost answer, send the same ID again: you get the same group.
 */
export async function createGroup(
  appId: string,
  id: string,
  caller: Person,
): Promise<SharedDataResult<AppGroup>> {
  const read = (body: unknown) => (body as { group: AppGroup }).group;
  return knowsGroups(
    await call(appId, GROUPS, person(caller), read, { method: "POST", body: { id } }),
  );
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

const person = (caller: SharedDataCaller): SharedDataCaller => ({ ...caller, group: undefined });

/** The answer, with the reason why a cloud has no address for groups. */
function knowsGroups<T>(result: SharedDataResult<T>): SharedDataResult<T> {
  if (result.ok || result.cloudRequired || result.status !== 404) return result;
  return {
    ...result,
    error: "The cloud keeps no groups for this app. Its Starkeep may need an update.",
  };
}
