/**
 * What the app client makes of an answer about groups. The same calls against the
 * cloud's own code are in `app-groups-client.test.ts` of the cloud data server.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listGroups, listEntriesOfAllGroups, newGroupId, setGroupMember } from "../src/groups";
import { listPeople, listSharedEntries } from "../src/shared-data";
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

it("makes a new ID each time, in the form that the cloud takes", () => {
  expect(newGroupId()).toMatch(/^set-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(newGroupId()).not.toBe(newGroupId());
});
