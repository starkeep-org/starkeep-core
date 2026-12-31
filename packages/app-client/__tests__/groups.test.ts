/**
 * What the app client makes of an answer about groups. The same calls against the
 * cloud's own code are in `app-groups-client.test.ts` of the cloud data server.
 */
import { ALL_GROUPS_ID, EVERYONE_SET_ID, GROUP_ID_PATTERN } from "@starkeep/protocol-primitives";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as page from "../src/browser/index";
import {
  deleteGroup,
  isGroupId,
  listGroups,
  listEntriesOfAllGroups,
  newGroupId,
  removeGroupMember,
  setGroupMember,
} from "../src/groups";
import {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listPeople,
  listRefusedChanges,
  listSharedEntries,
  putSharedEntry,
  signedInPerson,
  type SharedDataCaller,
} from "../src/shared-data";
import { sharedFileLinks } from "../src/shared-files";

const caller = {
  userToken: "token",
  creds: {
    appId: "planner",
    hmacSecret: "secret",
    dataServerUrl: "https://cloud.test/apps/planner",
  },
};
const GROUP = "set-00000000-0000-4000-8000-000000000001";
let answer: { status: number; body: unknown };
const asked: string[] = [];

beforeEach(() => {
  asked.length = 0;
  vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "cloud");
  vi.stubGlobal("fetch", async (url: string | URL) => {
    asked.push(new URL(String(url)).pathname);
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("tells a group that is not there from a cloud without groups", async () => {
  answer = { status: 404, body: { error: "Not found" } };
  const gone = await listSharedEntries("planner", "tasks", { ...caller, group: GROUP });
  expect(gone).toMatchObject({ ok: false, reason: "no-group", status: 404 });
  for (const old of [
    await listGroups("planner", caller),
    await listEntriesOfAllGroups("planner", "tasks", { ...caller, group: GROUP }),
  ]) {
    expect(old).toMatchObject({ ok: false, reason: "other" });
    expect((old as { error: string }).error).toMatch(/keeps no groups.*may need an update/);
  }
});

it.each([
  [403, "read-only"],
  [403, "not-owner"],
  [409, "group-exists"],
  [403, "not-author"],
] as const)("names a refusal %i with the code %s", async (status, code) => {
  answer = { status, body: { error: "No", code } };
  const result = await setGroupMember("planner", GROUP, "person-1", "read", caller);
  expect(result).toMatchObject({ ok: false, reason: code, status, error: "No" });
});

it("asks for names in the group, and for the people of the app at the address of all users", async () => {
  answer = { status: 200, body: [{ id: "person-1", name: "Sam" }] };
  const inGroup = { ...caller, group: GROUP };
  await listPeople("planner", inGroup, { ids: ["person-1"] });
  await listPeople("planner", inGroup);
  expect(asked).toEqual([
    `/apps/planner/app-data/sets/${GROUP}/people`,
    "/apps/planner/app-data/sets/set-everyone/people",
  ]);
});

it("opens no file for a group, because every user of the app can open a shared file", async () => {
  await expect(
    sharedFileLinks("planner", [{ id: "a", name: "x" }], { ...caller, group: GROUP }),
  ).rejects.toThrow("A group has no files");
  expect(asked).toEqual([]);
});

/** What an app may find in its own address in the place of a group's ID. */
const NO_IDS = [
  ALL_GROUPS_ID,
  EVERYONE_SET_ID,
  "",
  "..",
  "set-",
  "undefined",
  GROUP.toUpperCase(),
  GROUP.slice("set-".length),
  `${GROUP}/db/tasks`,
  `${GROUP}\n`,
  null as unknown as string,
];

describe("a text that is no group's ID (APP-DATA-965)", () => {
  const CALLS: Record<string, (group: string) => Promise<unknown>> = {
    listSharedEntries: (group) => listSharedEntries("planner", "tasks", inGroup(group)),
    addSharedEntry: (group) => addSharedEntry("planner", "tasks", { id: "1" }, inGroup(group)),
    putSharedEntry: (group) => putSharedEntry("planner", "tasks", { id: "1" }, inGroup(group)),
    changeSharedEntry: (group) =>
      changeSharedEntry("planner", "tasks", { id: "1" }, { title: "x" }, inGroup(group)),
    deleteSharedEntry: (group) =>
      deleteSharedEntry("planner", "tasks", { id: "1" }, inGroup(group)),
    "listPeople of the app": (group) => listPeople("planner", inGroup(group)),
    "listPeople with IDs": (group) => listPeople("planner", inGroup(group), { ids: ["a"] }),
    "listPeople with no IDs": (group) => listPeople("planner", inGroup(group), { ids: [] }),
    signedInPerson: (group) => signedInPerson("planner", inGroup(group)),
    listRefusedChanges: (group) => listRefusedChanges("planner", inGroup(group)),
    setGroupMember: (group) => setGroupMember("planner", group, "person-1", "read", caller),
    removeGroupMember: (group) => removeGroupMember("planner", group, "person-1", caller),
    deleteGroup: (group) => deleteGroup("planner", group, caller),
  };
  const inGroup = (group: string): SharedDataCaller => ({ ...caller, group });

  it.each(Object.entries(CALLS))("gets no request from %s", async (_name, ask) => {
    // The cloud's own answer for a group that is not there.
    answer = { status: 404, body: { error: "Not found" } };
    const gone = await listSharedEntries("planner", "tasks", inGroup(GROUP));
    expect(gone).toMatchObject({ ok: false, reason: "no-group" });
    asked.length = 0;
    answer = { status: 200, body: { rows: [], page_token: null } };
    for (const mode of ["cloud", "local"]) {
      vi.stubEnv("STARKEEP_APP_CLIENT_MODE", mode);
      for (const text of NO_IDS) expect(await ask(text), String(text)).toEqual(gone);
    }
    expect(asked).toEqual([]);
  });
});

it("makes a new ID each time, in the form that the cloud takes", () => {
  expect(newGroupId()).toMatch(GROUP_ID_PATTERN);
  expect(newGroupId()).not.toBe(newGroupId());
});

it("lets a page make an ID and check one, by the cloud's own rule (APP-DATA-966)", () => {
  expect(page.newGroupId()).toMatch(GROUP_ID_PATTERN);
  for (const check of [isGroupId, page.isGroupId]) {
    expect(check(page.newGroupId())).toBe(true);
    for (const text of NO_IDS) {
      expect(check(text), String(text)).toBe(false);
      expect(GROUP_ID_PATTERN.test(text), String(text)).toBe(false);
    }
  }
});
