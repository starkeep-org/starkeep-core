/**
 * The lists of groups in app shared data (STA-625): who owns a group, and who
 * else reads or writes in it. The broker reads and writes them as Starkeep Drive,
 * because no app's role may.
 *
 * {@link findPlace} answers for each request what the person may do. Nothing
 * remembers the answer, so a right that the owner took away ends with the next
 * request. Only the decision in `request-scope.ts` calls it.
 *
 * A right that this code does not know gives no access, and so does a list that
 * the database did not answer.
 */
import {
  CLOUD_TABLES,
  GROUP_ID_PATTERN,
  GROUP_RIGHTS,
  type AppGroup,
  type GroupRight,
} from "@starkeep/protocol-primitives";
import { postgresCompiler, withOccRetry, type DatabaseClient } from "@starkeep/storage-aurora-dsql";
import type { CompiledQuery } from "kysely";
import { within, type OpenPlatformClient } from "./account-apps.js";

export const GROUPS_UNAVAILABLE_MESSAGE = "The cloud could not check the group. Try again.";

/** The cloud cannot tell what a person may do in a group. */
export class GroupsUnavailable extends Error {
  override readonly name = "GroupsUnavailable";
  constructor(cause: unknown) {
    super(GROUPS_UNAVAILABLE_MESSAGE, { cause });
  }
}

/** One group of one app. The same ID below another app's address names nothing. */
interface GroupName {
  readonly appId: string;
  readonly groupId: string;
}

const GROUPS = CLOUD_TABLES.appGroups;
const PEOPLE = CLOUD_TABLES.appGroupMembers;

const isRight = (value: unknown): value is GroupRight =>
  GROUP_RIGHTS.some((right) => right === value);

async function run(client: DatabaseClient, name: string, query: CompiledQuery) {
  const { rows } = await withOccRetry(name, () => client.query(query.sql, [...query.parameters]));
  return rows as Record<string, unknown>[];
}

/**
 * What the person may do in the group, or null for a group that does not exist
 * for the person. Throws {@link GroupsUnavailable} when the cloud cannot tell.
 */
export async function findPlace(
  { appId, groupId, personId }: GroupName & { readonly personId: string },
  openClient: OpenPlatformClient,
  { waitMs }: { waitMs?: number } = {},
): Promise<AppGroup["can"] | null> {
  if (!GROUP_ID_PATTERN.test(groupId)) return null;
  const query = postgresCompiler
    .selectFrom(`${GROUPS} as g`)
    .leftJoin(`${PEOPLE} as p`, (join) =>
      join
        .onRef("p.app_id", "=", "g.app_id")
        .onRef("p.group_id", "=", "g.id")
        .on("p.user_id", "=", personId),
    )
    .select(["g.owner_user_id", "p.can"])
    .where("g.app_id", "=", appId)
    .where("g.id", "=", groupId)
    .where("g.deleted_at_ms", "is", null)
    .compile();
  let rows: Record<string, unknown>[];
  try {
    const read = async () => run(await openClient(), "groups.place", query);
    rows = await within(read(), waitMs);
  } catch (err) {
    console.error("[app-groups] reading a group failed:", err);
    throw new GroupsUnavailable(err);
  }
  const row = rows[0];
  if (!row) return null;
  if (row["owner_user_id"] === personId) return "owner";
  return isRight(row["can"]) ? row["can"] : null;
}

/** Every group of the person in the app, in the order of the IDs. */
export async function listGroups(
  client: DatabaseClient,
  appId: string,
  personId: string,
): Promise<AppGroup[]> {
  const rows = await run(
    client,
    "groups.list",
    postgresCompiler
      .selectFrom(`${GROUPS} as g`)
      .leftJoin(`${PEOPLE} as p`, (join) =>
        join.onRef("p.app_id", "=", "g.app_id").onRef("p.group_id", "=", "g.id"),
      )
      .select(["g.id", "g.owner_user_id", "p.user_id", "p.can"])
      .where("g.app_id", "=", appId)
      .where("g.deleted_at_ms", "is", null)
      .where((eb) =>
        eb.or([
          eb("g.owner_user_id", "=", personId),
          eb.exists(
            eb
              .selectFrom(`${PEOPLE} as own`)
              .select("own.user_id")
              .where("own.app_id", "=", appId)
              .whereRef("own.group_id", "=", "g.id")
              .where("own.user_id", "=", personId)
              .where("own.can", "in", [...GROUP_RIGHTS]),
          ),
        ]),
      )
      .orderBy("g.id")
      .orderBy("p.user_id")
      .compile(),
  );
  const groups = new Map<string, { owner: string; people: { id: string; can: GroupRight }[] }>();
  for (const row of rows) {
    const id = String(row["id"]);
    const owner = String(row["owner_user_id"]);
    const group = groups.get(id) ?? { owner, people: [] };
    groups.set(id, group);
    const { user_id: person, can } = row;
    // A row about the owner says nothing, because the group's own record names the owner.
    if (typeof person === "string" && person !== owner && isRight(can)) {
      group.people.push({ id: person, can });
    }
  }
  return [...groups].flatMap(([id, { owner, people }]) => {
    const can = owner === personId ? "owner" : people.find((p) => p.id === personId)?.can;
    return can === undefined ? [] : [{ id, can, owner, people }];
  });
}

/** Whether a group of the app has the ID, or had it before its deletion. */
export async function isGroupIdTaken(
  client: DatabaseClient,
  { appId, groupId }: GroupName,
): Promise<boolean> {
  const query = postgresCompiler
    .selectFrom(GROUPS)
    .select("id")
    .where("app_id", "=", appId)
    .where("id", "=", groupId)
    .compile();
  return (await run(client, "groups.taken", query)).length > 0;
}

/**
 * Create the group, or answer the one that an earlier request of the same person
 * created. Null means that another group has the ID, or had it.
 */
export async function createGroup(
  client: DatabaseClient,
  { appId, groupId }: GroupName,
  personId: string,
): Promise<AppGroup | null> {
  await run(
    client,
    "groups.create",
    postgresCompiler
      .insertInto(GROUPS)
      .values({ app_id: appId, id: groupId, owner_user_id: personId })
      .onConflict((oc) => oc.columns(["app_id", "id"]).doNothing())
      .compile(),
  );
  const own = (await listGroups(client, appId, personId)).find((group) => group.id === groupId);
  return own?.can === "owner" ? own : null;
}

/** Give a person a right in the group, in the place of the one that the person had. */
export async function setPlace(
  client: DatabaseClient,
  { appId, groupId }: GroupName,
  personId: string,
  can: GroupRight,
): Promise<void> {
  await run(
    client,
    "groups.set",
    postgresCompiler
      .insertInto(PEOPLE)
      .values({ app_id: appId, group_id: groupId, user_id: personId, can })
      .onConflict((oc) => oc.columns(["app_id", "group_id", "user_id"]).doUpdateSet({ can }))
      .compile(),
  );
}

export async function removePlace(
  client: DatabaseClient,
  { appId, groupId }: GroupName,
  personId: string,
): Promise<void> {
  await run(
    client,
    "groups.remove",
    postgresCompiler
      .deleteFrom(PEOPLE)
      .where("app_id", "=", appId)
      .where("group_id", "=", groupId)
      .where("user_id", "=", personId)
      .compile(),
  );
}

/**
 * Delete the group with one change of one row, however many entries it has. The
 * record stays, so nobody reaches the entries again and the ID names no new group.
 */
export async function deleteGroup(
  client: DatabaseClient,
  { appId, groupId }: GroupName,
  now: number = Date.now(),
): Promise<void> {
  await run(
    client,
    "groups.delete",
    postgresCompiler
      .updateTable(GROUPS)
      .set({ deleted_at_ms: now })
      .where("app_id", "=", appId)
      .where("id", "=", groupId)
      .where("deleted_at_ms", "is", null)
      .compile(),
  );
}
