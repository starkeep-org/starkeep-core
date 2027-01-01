/**
 * App shared data through the app client, against testkit's stand-in for the
 * cloud's addresses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakeSharedData,
  type FakePerson,
  type FakeSharedData,
} from "../../testkit/src/fake-shared-data";
import {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listPeople,
  listRefusedChanges,
  listSharedEntries,
  putSharedEntry,
  removeRefusedChange,
  signedInPerson,
} from "../src/shared-data";

const APP = "league";
const id = { name: "id", type: "text", primaryKey: true, notNull: true } as const;
const TABLES = [
  {
    name: "results",
    changeBy: "author",
    columns: [id, { name: "points", type: "integer", notNull: true }],
  },
  {
    name: "todos",
    changeBy: "everyone",
    columns: [id, { name: "title", type: "text" }, { name: "done", type: "boolean" }],
  },
] as const;

const SAM = "11111111-1111-4111-8111-111111111111";
const KIM = "22222222-2222-4222-8222-222222222222";
const ALEX = "33333333-3333-4333-8333-333333333333";

let people: FakePerson[];
let cloud: FakeSharedData;

beforeEach(() => {
  people = [
    { id: SAM, name: "Sam", mayUseApp: true, admin: false },
    { id: KIM, name: "Kim", mayUseApp: true, admin: false },
    { id: ALEX, name: "Alex", mayUseApp: true, admin: true },
  ];
  cloud = createFakeSharedData({ appId: APP, tables: TABLES, people });
  vi.stubGlobal("fetch", cloud.fetch);
  vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "cloud");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  cloud.close();
});

const as = (person: string) => ({ userToken: cloud.tokenOf(person), creds: cloud.creds });

async function entries(table: string, person = SAM) {
  const listed = await listSharedEntries(APP, table, as(person));
  if (!listed.ok) throw new Error(JSON.stringify(listed));
  return listed.value.entries;
}

describe("entries of a table that everyone may change", () => {
  it("come back with their author, for every person", async () => {
    expect(await addSharedEntry(APP, "todos", { id: "t1", title: "Buy stamps" }, as(SAM))).toEqual({
      ok: true,
      value: { added: true },
    });
    expect(await entries("todos", KIM)).toMatchObject([
      { id: "t1", title: "Buy stamps", created_by: SAM },
    ]);
  });

  it("take a change and a deletion by another person, and keep their author", async () => {
    await addSharedEntry(APP, "todos", { id: "t1", title: "Buy stamps" }, as(SAM));
    expect(
      await changeSharedEntry(APP, "todos", { id: "t1" }, { title: "Buy milk" }, as(KIM)),
    ).toEqual({ ok: true, value: null });
    expect(await entries("todos")).toMatchObject([{ title: "Buy milk", created_by: SAM }]);
    expect(await deleteSharedEntry(APP, "todos", { id: "t1" }, as(KIM))).toEqual({
      ok: true,
      value: null,
    });
    expect(await entries("todos")).toEqual([]);
  });

  it("come in pages, filtered and in order", async () => {
    for (const [n, done] of [
      ["a", true],
      ["b", false],
      ["c", false],
      ["d", false],
    ] as const) {
      await addSharedEntry(APP, "todos", { id: n, title: `${n} & more`, done }, as(SAM));
    }
    const query = {
      where: { done: false },
      order: [{ col: "id", dir: "desc" }],
      limit: 2,
    } as const;
    const first = await listSharedEntries(APP, "todos", as(KIM), query);
    if (!first.ok) throw new Error(JSON.stringify(first));
    expect(first.value.entries.map((e) => e.id)).toEqual(["d", "c"]);
    const next = await listSharedEntries(APP, "todos", as(KIM), {
      ...query,
      pageToken: first.value.pageToken,
    });
    expect(next).toMatchObject({ ok: true, value: { entries: [{ id: "b" }], pageToken: null } });
  });
});

describe("what an app must tell apart", () => {
  beforeEach(async () => {
    await addSharedEntry(APP, "results", { id: "r1", points: 42 }, as(SAM));
  });

  it("a change by a person who is not the author", async () => {
    const refused = { ok: false, cloudRequired: false, reason: "not-author", status: 403 };
    const where = { id: "r1" };
    expect(await changeSharedEntry(APP, "results", where, { points: 7 }, as(KIM))).toMatchObject(
      refused,
    );
    expect(await deleteSharedEntry(APP, "results", where, as(KIM))).toMatchObject(refused);
    expect(await putSharedEntry(APP, "results", { id: "r1", points: 7 }, as(KIM))).toMatchObject(
      refused,
    );
    expect(await changeSharedEntry(APP, "results", where, { points: 7 }, as(ALEX))).toMatchObject(
      refused,
    );
    expect(await entries("results", KIM)).toMatchObject([{ points: 42, created_by: SAM }]);

    expect((await deleteSharedEntry(APP, "results", where, as(ALEX))).ok).toBe(true);
    expect(await entries("results")).toEqual([]);
  });

  it("an entry that changed since the read", async () => {
    const [read] = await entries("results");
    await changeSharedEntry(APP, "results", { id: "r1" }, { points: 43 }, as(SAM));
    const since = { ifUpdatedAt: read!.updated_at };
    const refused = { ok: false, cloudRequired: false, reason: "changed", status: 409 };
    expect(
      await changeSharedEntry(APP, "results", { id: "r1" }, { points: 44 }, as(SAM), since),
    ).toMatchObject(refused);
    expect(await deleteSharedEntry(APP, "results", { id: "r1" }, as(SAM), since)).toMatchObject(
      refused,
    );
    expect(await entries("results")).toMatchObject([{ points: 43 }]);
  });

  it("an entry that does not exist, or no longer", async () => {
    const refused = { ok: false, cloudRequired: false, reason: "missing", status: 404 };
    const change = (key: string) =>
      changeSharedEntry(APP, "results", { id: key }, { points: 1 }, as(SAM));
    expect(await change("r9")).toMatchObject(refused);
    await deleteSharedEntry(APP, "results", { id: "r1" }, as(SAM));
    expect(await change("r1")).toMatchObject(refused);
    // A repeated deletion succeeds, so an app may send it again after a lost answer.
    expect((await deleteSharedEntry(APP, "results", { id: "r1" }, as(SAM))).ok).toBe(true);
  });

  it("an ID that an entry holds already, deleted or not", async () => {
    const add = () => addSharedEntry(APP, "results", { id: "r1", points: 1 }, as(SAM));
    expect(await add()).toEqual({ ok: true, value: { added: false, found: "live" } });
    await deleteSharedEntry(APP, "results", { id: "r1" }, as(SAM));
    expect(await add()).toEqual({ ok: true, value: { added: false, found: "deleted" } });
    expect(await entries("results")).toEqual([]);

    expect(await putSharedEntry(APP, "results", { id: "r1", points: 5 }, as(SAM))).toEqual({
      ok: true,
      value: null,
    });
    expect(await entries("results")).toMatchObject([{ points: 5, created_by: SAM }]);
  });

  it("an entry that is too large, at once or after a small change (APP-DATA-745)", async () => {
    const refused = {
      ok: false,
      cloudRequired: false,
      reason: "too-large",
      status: 400,
      error: "An entry may hold at most 16 KiB",
    };
    const title = "x".repeat(16_383);
    expect(await addSharedEntry(APP, "todos", { id: "22", title }, as(SAM))).toEqual(refused);
    expect(await addSharedEntry(APP, "todos", { id: "1", title }, as(SAM))).toMatchObject({
      ok: true,
    });
    const grow = { done: true };
    expect(await changeSharedEntry(APP, "todos", { id: "1" }, grow, as(KIM))).toEqual(refused);
    expect(await putSharedEntry(APP, "todos", { id: "1", ...grow }, as(KIM))).toEqual(refused);
    // The conditions of the request come first, as in the cloud.
    expect(await addSharedEntry(APP, "todos", { id: "1", title }, as(KIM))).toEqual({
      ok: true,
      value: { added: false, found: "live" },
    });
    expect(await changeSharedEntry(APP, "todos", { id: "9" }, { title }, as(KIM))).toMatchObject({
      reason: "missing",
    });
    expect(await deleteSharedEntry(APP, "todos", { id: "1" }, as(KIM))).toMatchObject({ ok: true });
  });

  it("a cloud that keeps no shared entries for the app, and any other refusal", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "Not found" }, { status: 404 }));
    const listed = await listSharedEntries(APP, "results", as(SAM));
    expect(listed).toMatchObject({ ok: false, cloudRequired: false, reason: "other", status: 404 });
    expect(listed).toHaveProperty("error", expect.stringContaining("may need an update"));

    vi.stubGlobal("fetch", cloud.fetch);
    expect(await listSharedEntries(APP, "drafts", as(SAM))).toMatchObject({
      ok: false,
      reason: "other",
      status: 400,
      error: expect.stringContaining('did not declare app-syncable table "drafts"'),
    });
    people[0]!.mayUseApp = false;
    expect(await listSharedEntries(APP, "results", as(SAM))).toMatchObject({
      ok: false,
      reason: "not-allowed",
      status: 403,
    });
  });
});

describe("the people of the app", () => {
  it("hold everyone with a name who may use the app, and the names behind older entries", async () => {
    people[1]!.name = null;
    people[2]!.mayUseApp = false;
    expect(await listPeople(APP, as(SAM))).toEqual({
      ok: true,
      value: [{ id: SAM, name: "Sam" }],
    });
    expect(await listPeople(APP, as(SAM), { ids: [ALEX, KIM] })).toEqual({
      ok: true,
      value: [
        { id: ALEX, name: "Alex" },
        { id: KIM, name: null },
      ],
    });
    expect(await listPeople(APP, as(SAM), { ids: [] })).toEqual({ ok: true, value: [] });
  });

  it("asks once for each author of a full page of entries", async () => {
    const asked = vi.spyOn(globalThis, "fetch");
    const authors = Array.from({ length: 500 }, (_, i) => (i % 2 ? SAM : KIM));
    expect(await listPeople(APP, as(SAM), { ids: authors })).toEqual({
      ok: true,
      value: [
        { id: KIM, name: "Kim" },
        { id: SAM, name: "Sam" },
      ],
    });
    // The IDs stand in the address, which must stay short.
    expect(String(asked.mock.calls[0]![0]).length).toBeLessThan(500);
  });
});

describe("an app on a computer", () => {
  const local = {
    userToken: null,
    creds: { appId: APP, hmacSecret: "s", dataServerUrl: "http://x" },
  };
  const required = { ok: false, cloudRequired: true };

  it("learns that shared entries need the cloud (APP-DATA-637)", async () => {
    vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "");
    for (const answer of [
      () => Response.json({ error: "Not found" }, { status: 404 }),
      () => Response.json({ error: "x", code: "cloud-required" }, { status: 501 }),
    ]) {
      vi.stubGlobal("fetch", async () => answer());
      const where = { id: "r1" };
      expect(await listSharedEntries(APP, "results", local)).toEqual(required);
      expect(await addSharedEntry(APP, "results", where, local)).toEqual(required);
      expect(await putSharedEntry(APP, "results", where, local)).toEqual(required);
      expect(await changeSharedEntry(APP, "results", where, {}, local)).toEqual(required);
      expect(await deleteSharedEntry(APP, "results", where, local)).toEqual(required);
      expect(await listPeople(APP, local)).toEqual(required);
      expect(await signedInPerson(APP, local)).toEqual(required);
      expect(await listRefusedChanges(APP, local)).toEqual(required);
      expect(await removeRefusedChange(APP, "1", local)).toEqual(required);
    }
  });

  it("learns why the copy is closed (APP-DATA-985)", async () => {
    vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "");
    for (const [status, code, reason] of [
      [401, "sign-in", "sign-in"],
      [403, "APP_NOT_ALLOWED", "not-allowed"],
      [503, "not-loaded", "not-loaded"],
      [503, "sign-in", "other"],
      [503, undefined, "other"],
    ] as const) {
      vi.stubGlobal("fetch", async () => Response.json({ error: "x", code }, { status }));
      const refusal = { ok: false, cloudRequired: false, reason, status };
      expect(await listSharedEntries(APP, "results", local)).toMatchObject(refusal);
      expect(await addSharedEntry(APP, "results", { id: "r1" }, local)).toMatchObject(refusal);
    }
  });

  it("learns who signed in, and nobody in the cloud", async () => {
    vi.stubEnv("STARKEEP_APP_CLIENT_MODE", "");
    const sets = [{ id: "set-everyone", kind: "everyone" }];
    vi.stubGlobal("fetch", async () => Response.json({ sets, personId: "sam" }));
    expect(await signedInPerson(APP, local)).toEqual({ ok: true, value: "sam" });
    vi.stubGlobal("fetch", async () => Response.json({ sets }));
    expect(await signedInPerson(APP, local)).toEqual({ ok: true, value: null });
  });
});
