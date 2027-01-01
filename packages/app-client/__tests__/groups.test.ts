/**
 * What the app client makes of an answer about groups. The same calls against the
 * cloud's own code are in `app-groups-client.test.ts` of the cloud data server.
 */
import { ALL_GROUPS_ID, EVERYONE_SET_ID, GROUP_ID_PATTERN } from "@starkeep/protocol-primitives";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as page from "../src/browser/index";
import {
  createGroup,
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
  listSharedEntries,
  putSharedEntry,
  type SharedDataCaller,
} from "../src/shared-data";
import {
  keepSharedFile,
  removeSharedFile,
  sharedFileLinks,
  startSharedFile,
} from "../src/shared-files";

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

it("says so when an older cloud created a group without its first entries", async () => {
  const group = { id: GROUP, can: "owner", owner: "person-1", people: [] };
  const entries = [{ table: "projects", row: { id: "about", name: "Trip" } }];
  answer = { status: 200, body: { group } };
  expect(await createGroup("planner", GROUP, caller)).toEqual({ ok: true, value: group });
  expect(await createGroup("planner", GROUP, caller, { entries })).toMatchObject({
    ok: false,
    reason: "other",
    error: expect.stringContaining("without its first entries") as unknown,
  });
  answer = { status: 200, body: { group, entries: 1 } };
  expect(await createGroup("planner", GROUP, caller, { entries })).toMatchObject({ ok: true });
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

const FILE = { mimeType: "image/png", sizeBytes: 7, contentHash: "ab".repeat(32) };
/** The four calls about files, for one caller. */
const FILE_CALLS = {
  startSharedFile: (who: SharedDataCaller) => startSharedFile("planner", FILE, who),
  keepSharedFile: (who: SharedDataCaller) => keepSharedFile("planner", "a", who),
  sharedFileLinks: (who: SharedDataCaller) =>
    sharedFileLinks("planner", [{ id: "a", name: "x" }], who),
  removeSharedFile: (who: SharedDataCaller) => removeSharedFile("planner", "a", who),
};

describe("the calls about files", () => {
  const refusal = (reason: string, status: number) => ({
    ok: false,
    cloudRequired: false,
    reason,
    status,
  });

  it("go to the group that the caller names, and to all users without one (APP-DATA-1194)", async () => {
    answer = { status: 200, body: { links: [] } };
    for (const [group, address] of [
      [GROUP, GROUP],
      [undefined, EVERYONE_SET_ID],
    ] as const) {
      asked.length = 0;
      for (const ask of Object.values(FILE_CALLS)) await ask({ ...caller, group });
      const files = `/apps/planner/app-data/sets/${address}/files`;
      expect(asked).toEqual([files, `${files}/a/keep`, `${files}/links`, `${files}/a`]);
    }
  });

  it.each(Object.entries(FILE_CALLS))("name the reason of a refusal (%s)", async (_name, ask) => {
    const inGroup = { ...caller, group: GROUP };
    answer = { status: 403, body: { error: "You can only read this group", code: "read-only" } };
    expect(await ask(inGroup)).toMatchObject(refusal("read-only", 403));
    answer = { status: 404, body: { error: "Not found" } };
    expect(await ask(inGroup)).toMatchObject(refusal("no-group", 404));
    answer = { status: 404, body: { error: "No such file", code: "no-such-file" } };
    expect(await ask(inGroup)).toMatchObject(refusal("missing", 404));
    answer = { status: 503, body: { error: "The cloud could not check the group. Try again." } };
    expect(await ask(inGroup)).toMatchObject(refusal("other", 503));
    // Without a group, the same 404 is about the app.
    answer = { status: 404, body: { error: "This app keeps no shared files" } };
    expect(await ask(caller)).toMatchObject(refusal("other", 404));
  });

  it.each(Object.entries(FILE_CALLS))("report a computer's answer (%s)", async (_name, ask) => {
    vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "local");
    for (const status of [401, 404, 501]) {
      answer = { status, body: { error: "Not found" } };
      expect(await ask({ ...caller, group: GROUP })).toEqual({ ok: false, cloudRequired: true });
    }
  });

  it.each(Object.entries(FILE_CALLS))(
    "send nothing for a text that is no group's ID (%s)",
    async (_name, ask) => {
      for (const group of NO_IDS) {
        expect(await ask({ ...caller, group }), group).toMatchObject(refusal("no-group", 404));
      }
      expect(await sharedFileLinks("planner", [], { ...caller, group: "groups" })).toMatchObject(
        refusal("no-group", 404),
      );
      expect(asked).toEqual([]);
    },
  );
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
