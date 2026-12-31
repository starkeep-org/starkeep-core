/**
 * Groups (STA-625) as an app's server uses them: every call of the app client
 * against the cloud's own code.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  addSharedEntry,
  changeSharedEntry,
  createGroup,
  deleteGroup,
  deleteSharedEntry,
  listEntriesOfAllGroups,
  listGroups,
  listPeople,
  listSharedEntries,
  newGroupId,
  removeGroupMember,
  setGroupMember,
} from "@starkeep/app-client";
import { openLocalCloud, type LocalCloud } from "../local-cloud.js";

const APP = "league";
const text = (name: string, primaryKey = false) =>
  ({ name, type: "text", notNull: primaryKey, primaryKey }) as const;
const columns = [text("id", true), text("title")];

type Person = "olga" | "will" | "nora";
let cloud: LocalCloud<Person>;
beforeAll(async () => {
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  cloud = await openLocalCloud<Person>(
    {
      [APP]: {
        shared: [
          { name: "tasks", changeBy: "everyone", columns, indexes: [], in: "groups" },
          { name: "comments", changeBy: "author", columns, indexes: [], in: "groups" },
        ],
      },
    },
    { olga: { name: "Olga" }, will: { name: "Will" }, nora: { name: "Nora" } },
  );
});
afterAll(() => cloud.close());
beforeEach(() => cloud.reset());

const as = (who: Person) => cloud.caller(who, APP);

it("creates a project, shares its tasks and ends it", async () => {
  const project = newGroupId();
  const done = { ok: true, value: null };
  const olga = { ...as("olga"), group: project };
  const will = { ...as("will"), group: project };
  const created = {
    ok: true,
    value: { id: project, can: "owner", owner: "olga", people: [] },
  };
  expect(await createGroup(APP, project, as("olga"))).toEqual(created);
  expect(await createGroup(APP, project, as("olga"))).toEqual(created);
  expect(await createGroup(APP, project, as("will"))).toMatchObject({ reason: "group-exists" });

  expect(await listPeople(APP, as("olga"))).toEqual({
    ok: true,
    value: [
      { id: "nora", name: "Nora" },
      { id: "olga", name: "Olga" },
      { id: "will", name: "Will" },
    ],
  });
  expect(await setGroupMember(APP, project, "will", "read", as("olga"))).toEqual(done);
  expect(await listGroups(APP, as("will"))).toMatchObject({
    ok: true,
    value: [{ id: project, can: "read", people: [{ id: "will", can: "read" }] }],
  });
  await addSharedEntry(APP, "tasks", { id: "t1", title: "Book hotel" }, olga);
  const readOnly = { ok: false, reason: "read-only" };
  expect(await changeSharedEntry(APP, "tasks", { id: "t1" }, { title: "x" }, will)).toMatchObject(
    readOnly,
  );
  expect(await setGroupMember(APP, project, "will", "write", as("will"))).toMatchObject({
    reason: "not-owner",
  });
  expect(await setGroupMember(APP, project, "will", "write", as("olga"))).toEqual(done);
  expect(await changeSharedEntry(APP, "tasks", { id: "t1" }, { title: "Pack" }, will)).toEqual(
    done,
  );
  expect(await listSharedEntries(APP, "tasks", olga)).toMatchObject({
    value: { entries: [{ id: "t1", title: "Pack", created_by: "olga" }] },
  });
  expect(await listEntriesOfAllGroups(APP, "tasks", as("will"))).toMatchObject({
    value: { entries: [{ id: "t1", group_id: project }], pageToken: null },
  });
  await addSharedEntry(APP, "comments", { id: "c1", title: "Which one?" }, will);

  expect(await removeGroupMember(APP, project, "will", as("olga"))).toEqual(done);
  expect(await listSharedEntries(APP, "tasks", will)).toMatchObject({ reason: "no-group" });
  expect(await deleteSharedEntry(APP, "tasks", { id: "t1" }, will)).toMatchObject({
    reason: "no-group",
  });
  expect(await listPeople(APP, olga, { ids: ["will"] })).toEqual({
    ok: true,
    value: [{ id: "will", name: "Will" }],
  });
  expect(await deleteGroup(APP, project, as("olga"))).toEqual(done);
  expect(await listSharedEntries(APP, "tasks", olga)).toMatchObject({ reason: "no-group" });
  expect(await listGroups(APP, as("olga"))).toEqual({ ok: true, value: [] });
});
