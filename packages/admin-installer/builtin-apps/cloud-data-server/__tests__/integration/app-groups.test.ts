/**
 * The lists of groups (STA-625) against a plain second version of the rule, over
 * many random lists. The second version shares no code with the first one.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import {
  createGroup,
  deleteGroup,
  findPlace,
  listGroups,
  removePlace,
  setPlace,
} from "../../src/app-groups.js";
import { openLocalCloud, type LocalCloud } from "../local-cloud.js";

const APPS = ["league", "planner"];
const PEOPLE = ["olga", "will", "rita"];
const GROUPS = [1, 2].map((n) => `set-00000000-0000-4000-8000-00000000000${n}`);

let cloud: LocalCloud<never>;
let client: DatabaseClient;
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  cloud = await openLocalCloud<never>({}, {});
  await cloud.reset();
  client = {
    query: async (text, values) => ({
      rows: (await cloud.database.query(text, values as unknown[])).rows,
    }),
    end: async () => {},
  } as DatabaseClient;
});
afterAll(() => cloud.close());

/** One group of the second version. The key is the app and the ID. */
interface Group {
  readonly app: string;
  readonly id: string;
  readonly owner: string;
  deleted: boolean;
  readonly rights: Map<string, string>;
}

function may(group: Group | undefined, person: string): string | null {
  if (!group || group.deleted) return null;
  if (group.owner === person) return "owner";
  const right = group.rights.get(person);
  return right === "read" || right === "write" ? right : null;
}

/** A small generator with a seed, so that a failure repeats. */
function random(seed: number) {
  let state = seed;
  const next = (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    // The low bits of such a generator repeat soon.
    return Math.floor((state / 2 ** 32) * below);
  };
  return { next, of: <T>(list: readonly T[]): T => list[next(list.length)]! };
}

async function agrees(groups: readonly Group[], label: string) {
  for (const appId of APPS) {
    for (const personId of PEOPLE) {
      for (const groupId of GROUPS) {
        const group = groups.find((g) => g.app === appId && g.id === groupId);
        expect(
          await findPlace({ appId, groupId, personId }, async () => client),
          `${label}: ${personId} in ${groupId} of ${appId}`,
        ).toBe(may(group, personId));
      }
      const expected = groups
        .filter((g) => g.app === appId && may(g, personId) !== null)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((g) => ({
          id: g.id,
          can: may(g, personId),
          owner: g.owner,
          people: PEOPLE.filter((p) => p !== g.owner && may(g, p) !== null)
            .sort()
            .map((p) => ({ id: p, can: may(g, p) })),
        }));
      expect(await listGroups(client, appId, personId), `${label}: ${personId}`).toEqual(expected);
    }
  }
}

/** The states that a mistake about a right would need. The histories have to meet each of them. */
const RARE = [
  "the owner of a deleted group asks for its ID",
  "a former member of a deleted group asks for its ID",
  "a stranger asks for the ID of a deleted group",
  "a member asks for the ID of a living group",
  "read becomes write",
  "write becomes read",
  "a person comes back after the removal",
  "a right in a deleted group",
  "a removal from a deleted group",
  "a removal of read",
  "a removal of write",
  "a removal of an unknown right",
  "an unknown right takes the place of write",
  "a known right takes the place of an unknown one",
  "a row for the owner",
  "one ID in two apps with two owners",
];

it("opens a group to its list alone, over random histories that meet every rare state", async () => {
  const met = new Set<string>();
  for (let seed = 1; seed <= 8; seed += 1) {
    await cloud.database.exec(
      "DELETE FROM platform.app_group_members; DELETE FROM platform.app_groups",
    );
    await history(seed, (state) => met.add(state));
  }
  expect(RARE.filter((state) => !met.has(state))).toEqual([]);
});

async function history(seed: number, meets: (state: string) => void) {
  const pick = random(seed * 7919);
  const groups: Group[] = [];
  const removed = new Set<string>();
  const find = (app: string, id: string) => groups.find((g) => g.app === app && g.id === id);
  for (let step = 0; step < 60; step += 1) {
    const [app, id, person] = [pick.of(APPS), pick.of(GROUPS), pick.of(PEOPLE)];
    const name = { appId: app, groupId: id };
    const group = find(app, id);
    const right = group?.rights.get(person);
    const known = right === "read" || right === "write";
    const place = `${app} ${id} ${person}`;
    const action = pick.of(["create", "create", "set", "set", "set", "remove", "delete", "wrong"]);
    if (action === "create") {
      const answer = await createGroup(client, name, person);
      if (group?.deleted) {
        if (group.owner === person) meets("the owner of a deleted group asks for its ID");
        else if (known) meets("a former member of a deleted group asks for its ID");
        else meets("a stranger asks for the ID of a deleted group");
      } else if (group && group.owner !== person && known) {
        meets("a member asks for the ID of a living group");
      }
      if (!group) groups.push({ app, id, owner: person, deleted: false, rights: new Map() });
      const twins = groups.filter((g) => g.id === id);
      if (new Set(twins.map((g) => g.owner)).size > 1) meets("one ID in two apps with two owners");
      const own = find(app, id)!;
      const gets = own.owner === person && !own.deleted;
      expect(answer?.id ?? null, `seed ${seed}, step ${step}`).toBe(gets ? id : null);
    } else if (group && action === "set") {
      const can = pick.of(["read", "write"] as const);
      await setPlace(client, name, person, can);
      if (group.deleted) meets("a right in a deleted group");
      else if (group.owner === person) meets("a row for the owner");
      else if (known && right !== can) meets(`${right} becomes ${can}`);
      else if (right !== undefined && !known) {
        meets("a known right takes the place of an unknown one");
      } else if (right === undefined && removed.has(place)) {
        meets("a person comes back after the removal");
      }
      group.rights.set(person, can);
    } else if (group && action === "remove") {
      await removePlace(client, name, person);
      if (group.deleted) meets("a removal from a deleted group");
      else if (right !== undefined && group.owner !== person) {
        meets(`a removal of ${known ? right : "an unknown right"}`);
        removed.add(place);
      }
      group.rights.delete(person);
    } else if (group && action === "delete" && pick.next(3) === 0) {
      await deleteGroup(client, name);
      group.deleted = true;
    } else if (group && action === "wrong") {
      // A right from a later version, or from a mistake.
      const can = pick.of(["admin", "", "owner"]);
      await cloud.database.query(
        `INSERT INTO platform.app_group_members (app_id, group_id, user_id, can) VALUES ($1, $2, $3, $4)
         ON CONFLICT (app_id, group_id, user_id) DO UPDATE SET can = $4`,
        [app, id, person, can],
      );
      if (!group.deleted && group.owner !== person && right === "write") {
        meets("an unknown right takes the place of write");
      }
      group.rights.set(person, can);
    }
    await agrees(groups, `seed ${seed}, step ${step}`);
  }
}
