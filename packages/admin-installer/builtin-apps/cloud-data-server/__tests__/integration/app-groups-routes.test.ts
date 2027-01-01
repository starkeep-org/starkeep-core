/**
 * Groups in app shared data (STA-625), through whole requests to a cloud in this
 * process. The property that leads: no entry of a group reaches a person outside
 * the group's list, by any route.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { serializeHLC } from "@starkeep/protocol-primitives";
import { openLocalCloud, type Answer, type LocalCloud } from "../local-cloud.js";

const APP = "league";
const OTHER_APP = "planner";
const SETS = "/app-data/sets";
const id = (n: number) => `set-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [TRIP, GARDEN, DIARY, LATE, NOBODYS] = [id(1), id(2), id(3), id(5), id(9)];

const text = (name: string, primaryKey = false) =>
  ({ name, type: "text", notNull: primaryKey, primaryKey }) as const;
const table = (
  name: string,
  changeBy: AppSharedTable["changeBy"],
  groups = true,
): AppSharedTable => ({
  name,
  columns: [text("id", true), text("title"), text("state")],
  indexes: [],
  changeBy,
  ...(groups ? { in: "groups" as const } : {}),
});
const LEAGUE = {
  personal: [{ name: "drafts", columns: [text("id", true), text("title")], indexes: [] }],
  shared: [
    table("tasks", "everyone"),
    table("comments", "author"),
    table("labels", "everyone", false),
  ],
};

type Person = "olga" | "will" | "rita" | "nora" | "ada" | "zoe" | "max";
let cloud: LocalCloud<Person>;

beforeAll(async () => {
  for (const method of ["error", "warn", "log"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  cloud = await openLocalCloud<Person>(
    { [APP]: LEAGUE, [OTHER_APP]: { shared: [table("tasks", "everyone")] } },
    {
      olga: { name: "Olga" },
      will: { name: "Will" },
      rita: { name: "Rita" },
      nora: { name: "Nora" },
      ada: { name: "Ada", admin: true },
      // Neither may use the app with groups: one has a name, and one has none.
      zoe: { name: "Zoe", apps: [OTHER_APP] },
      max: { name: null, apps: [] },
    },
  );
});
afterAll(() => cloud.close());

const ask = (who: Person, method: string, path: string, body?: unknown, app = APP) =>
  cloud.ask(who, app, method, `${SETS}${path}`, body);
const right = (group: string, who: Person, can: string, by: Person = "olga") =>
  ask(by, "PUT", `/${group}/members/${who}`, { can });
const add = (who: Person, group: string, name: string, row: Record<string, unknown>) =>
  ask(who, "POST", `/${group}/db/${name}`, { row });
const titles = async (who: Person, group: string, name = "tasks") => {
  const { status, body } = await ask(who, "GET", `/${group}/db/${name}`);
  if (status !== 200) return status;
  return (body["rows"] as Record<string, unknown>[]).map((r) => String(r["title"])).sort();
};
const groupsOf = async (who: Person) =>
  ((await ask(who, "GET", "/groups")).body["groups"] as { id: string }[]).map((g) => g.id);
const OK = { status: 200 };
const done = (answer: Answer) => expect(answer, JSON.stringify(answer.body)).toMatchObject(OK);
const NOT_FOUND = { status: 404, body: { error: "Not found" } };

/** Everything that a request about a group could change. */
const everything = async () => {
  const rows: Record<string, unknown> = {};
  for (const [name, order] of [
    ["app_data.league___starkeep_group_tasks", "user_id, id"],
    ["app_data.league___starkeep_group_comments", "user_id, id"],
    ["app_data.league___starkeep_set_labels", "user_id, id"],
    ["app_data.planner___starkeep_group_tasks", "user_id, id"],
    ["platform.app_groups", "app_id, id"],
    ["platform.app_group_members", "app_id, group_id, user_id"],
  ] as const) {
    rows[name] = (await cloud.database.query(`SELECT * FROM ${name} ORDER BY ${order}`)).rows;
  }
  return rows;
};

/** Olga owns "Trip", where Will writes and Rita reads. Each table of it has one entry. */
beforeEach(async () => {
  await cloud.reset();
  done(await ask("olga", "POST", "/groups", { id: TRIP }));
  done(await right(TRIP, "will", "write"));
  done(await right(TRIP, "rita", "read"));
  done(await add("olga", TRIP, "tasks", { id: "t1", title: "Book hotel" }));
  done(await add("will", TRIP, "comments", { id: "c1", title: "Which one?" }));
});

/** Each request that names a group. `person` is somebody whom a change of the list names. */
const requestsOf = (group: string, person: Person = "nora") =>
  [
    ["GET", `/${group}/db/tasks`],
    ["GET", `/${group}/db/comments`],
    ["GET", `/${group}/db/tasks?where=${encodeURIComponent('{"id":"t1"}')}`],
    ["GET", `/${group}/db/tasks?aggregate=${encodeURIComponent('{"n":{"fn":"count"}}')}`],
    ["POST", `/${group}/db/tasks`, { row: { id: "t9", title: "x" } }],
    ["POST", `/${group}/db/tasks`, { row: { id: "t1", title: "x" }, ifAbsent: true }],
    ["PATCH", `/${group}/db/tasks`, { where: { id: "t1" }, patch: { title: "x" } }],
    ["DELETE", `/${group}/db/tasks`, { where: { id: "t1" } }],
    ["DELETE", `/${group}/db/comments`, { where: { id: "c1" } }],
    ["GET", `/${group}/people?ids=will,olga`],
    ["PUT", `/${group}/members/${person}`, { can: "write" }],
    ["DELETE", `/${group}/members/will`],
    ["DELETE", `/${group}`],
  ] as const;

describe("a person outside a group's list", () => {
  /** Each request gets the answer of an ID that no group ever had, and changes nothing. */
  async function learnsNothing(who: Person, group: string, app = APP) {
    const before = await everything();
    for (const [i, [method, path, body]] of requestsOf(group, who).entries()) {
      const answer = await ask(who, method, path, body, app);
      expect(answer, `${who}: ${method} ${path}`).toEqual(NOT_FOUND);
      const [m, unknownPath, b] = requestsOf(NOBODYS, who)[i]!;
      expect(await ask(who, m, unknownPath, b, app), `${m} ${unknownPath}`).toEqual(answer);
    }
    const all = await ask(who, "GET", "/groups/db/tasks", undefined, app);
    const list = await ask(who, "GET", "/groups", undefined, app);
    for (const { body } of [all, list]) expect(JSON.stringify(body)).not.toContain(group);
    expect(JSON.stringify(all.body)).not.toContain("Book hotel");
    expect(await everything()).toEqual(before);
  }

  it("learns nothing of a group to which the person never belonged (ACCESS-957)", async () => {
    await learnsNothing("nora", TRIP);
  });

  it("learns nothing after the owner took the person off the list (ACCESS-957)", async () => {
    expect(await titles("will", TRIP)).toEqual(["Book hotel"]);
    done(await ask("olga", "DELETE", `/${TRIP}/members/will`));
    await learnsNothing("will", TRIP);
  });

  it("learns nothing of a deleted group, not even as its owner (ACCESS-957)", async () => {
    done(await ask("olga", "DELETE", `/${TRIP}`));
    for (const who of ["olga", "will", "rita", "nora"] as const) await learnsNothing(who, TRIP);
  });

  it("learns nothing at another app's address, also with a place in the group (ACCESS-957)", async () => {
    for (const who of ["olga", "will"] as const) await learnsNothing(who, TRIP, OTHER_APP);
  });

  it("learns nothing as an admin (APP-DATA-954)", async () => {
    await learnsNothing("ada", TRIP);
  });

  it.each([
    ["a right that this version does not know", "admin"],
    ["an empty right", ""],
    ["the word for the owner", "owner"],
  ])("gains nothing from %s in the list", async (_name, can) => {
    await cloud.database.query(
      `INSERT INTO platform.app_group_members (app_id, group_id, user_id, can) VALUES ($1, $2, 'nora', $3)`,
      [APP, TRIP, can],
    );
    await learnsNothing("nora", TRIP);
    const { body } = await ask("olga", "GET", "/groups");
    expect(JSON.stringify(body)).not.toContain("nora");
  });

  it.each(["", "set-1", "SET-EVERYONE", "olga", TRIP.toUpperCase(), `${TRIP}%20`, `${TRIP}'--`])(
    "gets a 404 for the ID %j, without a read of the lists",
    async (group) => {
      cloud.sent.length = 0;
      expect((await ask("olga", "GET", `/${group}/db/tasks`)).status).toBe(404);
      expect(cloud.sent.filter((sql) => /app_group/.test(sql))).toEqual([]);
    },
  );

  it("gets no entry while the cloud cannot read the lists", async () => {
    const before = await everything();
    await cloud.without(/app_groups/, async () => {
      for (const who of ["olga", "nora"] as const) {
        for (const [method, path, body] of requestsOf(TRIP)) {
          const answer = await ask(who, method, path, body);
          expect(answer.status, `${method} ${path}`).toBe(503);
          expect(JSON.stringify(answer.body)).not.toContain("Book hotel");
        }
        expect((await ask(who, "GET", "/groups/db/tasks")).status).toBe(503);
        expect((await ask(who, "GET", "/groups")).status).toBe(503);
      }
    });
    expect(await everything()).toEqual(before);
  });
});

describe("the entries of a group", () => {
  it("come to a person whom the owner adds, with the older ones (APP-DATA-940)", async () => {
    expect(await groupsOf("nora")).toEqual([]);
    expect(await titles("nora", TRIP)).toBe(404);
    done(await right(TRIP, "nora", "read"));
    expect(await groupsOf("nora")).toEqual([TRIP]);
    expect(await titles("nora", TRIP)).toEqual(["Book hotel"]);
    done(await add("will", TRIP, "tasks", { id: "t2", title: "Pack" }));
    expect(await titles("nora", TRIP)).toEqual(["Book hotel", "Pack"]);
  });

  it("change as far as the right and the rule allow (APP-DATA-941)", async () => {
    done(await add("will", TRIP, "tasks", { id: "t2", title: "Pack" }));
    const patch = (who: Person, name: string, key: string, title: string) =>
      ask(who, "PATCH", `/${TRIP}/db/${name}`, { where: { id: key }, patch: { title } });
    const remove = (who: Person, name: string, key: string) =>
      ask(who, "DELETE", `/${TRIP}/db/${name}`, { where: { id: key } });
    done(await patch("will", "tasks", "t1", "Book a flat"));
    done(await patch("olga", "tasks", "t2", "Pack bags"));
    done(await patch("will", "comments", "c1", "Which flat?"));
    expect(await titles("rita", TRIP)).toEqual(["Book a flat", "Pack bags"]);
    expect(await titles("rita", TRIP, "comments")).toEqual(["Which flat?"]);
    const { body } = await ask("rita", "GET", `/${TRIP}/db/tasks`);
    expect(body["rows"]).toMatchObject([
      { id: "t1", created_by: "olga" },
      { id: "t2", created_by: "will" },
    ]);
    done(await remove("will", "tasks", "t1"));
    done(await remove("olga", "tasks", "t2"));
    done(await remove("olga", "comments", "c1"));
    expect(await titles("rita", TRIP)).toEqual([]);
    expect(await titles("rita", TRIP, "comments")).toEqual([]);
  });

  it("refuse a change beyond the right (APP-DATA-942)", async () => {
    done(await right(TRIP, "nora", "write"));
    done(await add("nora", TRIP, "comments", { id: "c2", title: "Mine" }));
    done(await right(TRIP, "nora", "read"));
    done(await add("olga", TRIP, "comments", { id: "c3", title: "Olga's" }));
    const before = await everything();
    const change = (key: string) => ({ where: { id: key }, patch: { title: "x" } });
    for (const [who, method, name, body, code] of [
      ["rita", "POST", "tasks", { row: { id: "t9", title: "x" } }, "read-only"],
      ["rita", "POST", "tasks", { row: { id: "t1", title: "x" }, ifAbsent: true }, "read-only"],
      ["rita", "PATCH", "tasks", change("t1"), "read-only"],
      ["rita", "DELETE", "tasks", { where: { id: "t1" } }, "read-only"],
      ["nora", "POST", "comments", { row: { id: "c2", title: "x" } }, "read-only"],
      ["nora", "PATCH", "comments", change("c2"), "read-only"],
      ["nora", "DELETE", "comments", { where: { id: "c2" } }, "read-only"],
      ["will", "PATCH", "comments", change("c3"), "not-author"],
      ["will", "DELETE", "comments", { where: { id: "c3" } }, "not-author"],
      ["olga", "PATCH", "comments", change("c1"), "not-author"],
    ] as const) {
      const answer = await ask(who, method, `/${TRIP}/db/${name}`, body);
      expect(answer, `${who} ${method} ${name}`).toMatchObject({ status: 403, body: { code } });
    }
    expect(await everything()).toEqual(before);
  });

  it("stay with the group that the request names (APP-DATA-950)", async () => {
    done(await ask("will", "POST", "/groups", { id: GARDEN }));
    done(await add("will", GARDEN, "tasks", { id: "t1", title: "Plant" }));
    const garden = async () =>
      (
        await cloud.database.query(
          `SELECT * FROM app_data.league___starkeep_group_tasks WHERE user_id = $1`,
          [GARDEN],
        )
      ).rows;
    const before = await garden();
    const path = `/${TRIP}/db/tasks`;
    expect(await titles("will", TRIP)).toEqual(["Book hotel"]);
    done(await ask("will", "PATCH", path, { where: { id: "t1" }, patch: { title: "Book it" } }));
    done(await ask("will", "DELETE", path, { where: { id: "t1" } }));
    expect(await titles("will", TRIP)).toEqual([]);
    // A row that names another owner or group stays in the group of the address.
    const row = { id: "t1", title: "Again" };
    await ask("will", "POST", path, { row: { ...row, user_id: GARDEN } });
    done(await ask("will", "POST", path, { row }));
    expect(await titles("will", TRIP)).toEqual(["Again"]);
    expect(await garden()).toEqual(before);
    const joined = new URLSearchParams({
      select: "title,o.title",
      join: JSON.stringify([
        { kind: "left", table: "tasks", as: "o", on: { "o.id": { eq: { col: "tasks.id" } } } },
      ]),
    });
    expect((await ask("will", "GET", `${path}?${joined}`)).body["rows"]).toEqual([
      { title: "Again", "o.title": "Again" },
    ]);
  });

  it("get a time after every earlier change of their own group", async () => {
    done(await ask("olga", "POST", "/groups", { id: LATE }));
    // This container has a clock for "Trip" already. Another one, an hour ahead, wrote in this group.
    const ahead = serializeHLC({
      wallTime: Date.now() + 3_600_000,
      counter: 0,
      nodeId: "cloud-other",
    });
    await cloud.database.query(
      `INSERT INTO app_data.league___starkeep_node_watermarks (user_id, table_name, node_id, updated_at)
       VALUES ($1, '_starkeep_group_tasks', 'cloud-other', $2)`,
      [LATE, ahead],
    );
    done(await add("olga", LATE, "tasks", { id: "t1", title: "Later" }));
    const { rows } = (await ask("olga", "GET", `/${LATE}/db/tasks`)).body as {
      rows: { updated_at: string }[];
    };
    expect(rows[0]!.updated_at > ahead).toBe(true);
  });

  it("never mix with the entries of all users, or a person's own (APP-DATA-951)", async () => {
    done(await add("will", "set-everyone", "labels", { id: "l1", title: "red" }));
    const before = await everything();
    const row = { id: "x", title: "x" };
    const patch = { where: { id: "t1" }, patch: { title: "x" } };
    const join = (other: string) =>
      `?${new URLSearchParams({
        select: "id",
        join: JSON.stringify([{ kind: "left", table: other, on: { id: "id" }, as: "o" }]),
      })}`;
    for (const path of [
      `${SETS}/set-everyone/db/tasks`,
      `${SETS}/${TRIP}/db/labels`,
      `${SETS}/${TRIP}/db/drafts`,
      `${SETS}/${TRIP}/db/_starkeep_group_tasks`,
      "/app-data/db/tasks",
      "/app-data/db/_starkeep_group_tasks",
    ]) {
      for (const [method, body] of [
        ["GET"],
        ["POST", { row }],
        ["PATCH", patch],
        ["DELETE", { where: { id: "t1" } }],
      ] as const) {
        const answer = await cloud.ask("will", APP, method, path, body);
        expect(answer.status, `${method} ${path}`).toBe(400);
        expect(answer.body["error"], `${method} ${path}`).toMatch(/did not declare/);
      }
    }
    for (const path of [
      `${SETS}/${TRIP}/db/tasks${join("labels")}`,
      `${SETS}/set-everyone/db/labels${join("tasks")}`,
      `/app-data/db/drafts${join("tasks")}`,
    ]) {
      const answer = await cloud.ask("will", APP, "GET", path);
      expect(answer.status, path).toBe(400);
      expect(answer.body["error"], path).toMatch(/did not declare/);
    }
    expect((await ask("will", "GET", "/groups/db/labels")).status).toBe(400);
    expect(await everything()).toEqual(before);
  });

  it("have no files, and no request of a group opens one", async () => {
    for (const [method, path] of [
      ["POST", `/${TRIP}/files/links`],
      ["GET", `/${TRIP}/files/a`],
      ["GET", `/${TRIP}/refused`],
      ["GET", `/${TRIP}`],
      ["PATCH", `/${TRIP}`],
      ["GET", `/${TRIP}/members/will`],
      ["GET", `/${TRIP}/people`],
    ] as const) {
      expect((await ask("olga", method, path, {})).status, `${method} ${path}`).toBe(404);
    }
    expect(cloud.files.calls()).toHaveLength(0);
  });
});

describe("the owner of a group", () => {
  it("alone changes the people and deletes the group (APP-DATA-943)", async () => {
    const before = await everything();
    for (const [who, method, path, body] of [
      ["will", "PUT", `/${TRIP}/members/nora`, { can: "read" }],
      ["will", "DELETE", `/${TRIP}/members/rita`],
      ["will", "DELETE", `/${TRIP}`],
      ["rita", "PUT", `/${TRIP}/members/rita`, { can: "write" }],
    ] as const) {
      const answer = await ask(who, method, path, body);
      expect(answer).toMatchObject({ status: 403, body: { code: "not-owner" } });
    }
    expect(await everything()).toEqual(before);
  });

  it("gives no right that cannot exist (APP-DATA-944)", async () => {
    const before = await everything();
    for (const [who, body] of [
      ["zoe", { can: "read" }],
      ["max", { can: "read" }],
      ["stranger", { can: "read" }],
      ["olga", { can: "read" }],
      ["nora", { can: "owner" }],
      ["nora", { can: "" }],
      ["nora", { can: ["read"] }],
      ["nora", {}],
      ["nora", null],
    ] as const) {
      const answer = await ask("olga", "PUT", `/${TRIP}/members/${who}`, body);
      expect(answer.status, `${who} ${JSON.stringify(body)}`).toBe(400);
      expect(answer.body["error"]).toEqual(expect.any(String));
    }
    expect((await ask("olga", "DELETE", `/${TRIP}/members/olga`)).status).toBe(400);
    // Max may use the app, but no admin typed a name, so no list of people shows Max.
    await cloud.allow("max", undefined);
    const nameless = await ask("olga", "PUT", `/${TRIP}/members/max`, { can: "read" });
    expect(nameless).toEqual({
      status: 400,
      body: { error: "The app's list of people does not name this person" },
    });
    expect(await everything()).toEqual(before);
  });

  it("takes a right with the next request (APP-DATA-945)", async () => {
    done(await add("will", TRIP, "tasks", { id: "t2", title: "Will's" }));
    const tick = () =>
      ask("will", "PATCH", `/${TRIP}/db/tasks`, { where: { id: "t1" }, patch: { state: "done" } });
    done(await right(TRIP, "will", "read"));
    expect(await tick()).toMatchObject({ status: 403, body: { code: "read-only" } });
    expect(await titles("will", TRIP)).toEqual(["Book hotel", "Will's"]);
    done(await ask("olga", "DELETE", `/${TRIP}/members/will`));
    // A repeated removal, such as after a lost answer.
    done(await ask("olga", "DELETE", `/${TRIP}/members/will`));
    expect(await tick()).toEqual(NOT_FOUND);
    expect(await groupsOf("will")).toEqual([]);
    expect((await ask("will", "GET", "/groups/db/tasks")).body["rows"]).toEqual([]);
    expect(await titles("rita", TRIP)).toEqual(["Book hotel", "Will's"]);
    const { rows } = (await ask("rita", "GET", `/${TRIP}/db/tasks`)).body as { rows: object[] };
    expect(rows).toMatchObject([{ state: null }, { state: null }]);
  });

  it("removes the group for everybody in one step (APP-DATA-947)", async () => {
    done(await ask("olga", "POST", "/groups", { id: GARDEN }));
    done(await right(GARDEN, "will", "write"));
    done(await add("will", GARDEN, "tasks", { id: "t1", title: "Plant" }));
    const before = await everything();
    done(await ask("olga", "DELETE", `/${TRIP}`));
    const after = await everything();
    // One row of the lists changed, however many entries the group has.
    const { "platform.app_groups": lists, ...rest } = after;
    const { "platform.app_groups": earlier, ...others } = before;
    expect(rest).toEqual(others);
    expect(lists).toHaveLength((earlier as unknown[]).length);
    for (const who of ["olga", "will"] as const) {
      expect(await groupsOf(who)).toEqual([GARDEN]);
      expect(await add(who, TRIP, "tasks", { id: "t9", title: "Late" })).toEqual(NOT_FOUND);
      expect(await titles(who, GARDEN)).toEqual(["Plant"]);
    }
  });

  it("creates one group for one ID, also after a lost answer (APP-DATA-946)", async () => {
    const again = await ask("olga", "POST", "/groups", { id: TRIP });
    expect(again).toMatchObject({
      status: 200,
      body: { group: { id: TRIP, can: "owner", owner: "olga" } },
    });
    done(await ask("olga", "POST", "/groups", { id: GARDEN }));
    done(await ask("olga", "DELETE", `/${GARDEN}`));
    const before = await everything();
    // Another person's group, a deleted one and an own deleted one answer alike.
    const conflicts = [
      await ask("nora", "POST", "/groups", { id: TRIP }),
      await ask("will", "POST", "/groups", { id: TRIP }),
      await ask("nora", "POST", "/groups", { id: GARDEN }),
      await ask("olga", "POST", "/groups", { id: GARDEN }),
    ];
    expect(conflicts[0]).toMatchObject({ status: 409, body: { code: "group-exists" } });
    for (const conflict of conflicts) expect(conflict).toEqual(conflicts[0]);
    for (const wrong of ["", "set-everyone", "groups", "set-1", TRIP.toUpperCase(), 7, null]) {
      const answer = await ask("nora", "POST", "/groups", { id: wrong });
      expect(answer.status, String(wrong)).toBe(400);
    }
    expect(await everything()).toEqual(before);
    // The same ID in another app names another group.
    done(await ask("nora", "POST", "/groups", { id: TRIP }, OTHER_APP));
    expect(await titles("nora", TRIP)).toBe(404);
  });

  it("creates a group with its first entries, which nobody else ever lacks (APP-DATA-1300)", async () => {
    const first = [
      { table: "comments", row: { id: "name", title: "Diary" } },
      { table: "tasks", row: { id: "t1", title: "Write" } },
    ];
    const created = await ask("nora", "POST", "/groups", { id: DIARY, entries: first });
    expect(created).toMatchObject({ status: 200, body: { group: { id: DIARY }, entries: 2 } });
    const named = { rows: [{ id: "name", title: "Diary", created_by: "nora" }] };
    expect((await ask("nora", "GET", `/${DIARY}/db/comments`)).body).toMatchObject(named);

    // The database fails before the last step, and the same request completes the group.
    const late = { id: LATE, entries: first };
    await cloud.without(/^insert into "platform"\."app_groups"/, async () => {
      expect((await ask("nora", "POST", "/groups", late)).status).toBe(503);
    });
    expect(await groupsOf("nora")).toEqual([DIARY]);
    expect(await ask("nora", "GET", `/${LATE}/db/tasks`)).toEqual(NOT_FOUND);
    done(await ask("nora", "POST", "/groups", late));
    done(await ask("nora", "POST", "/groups", late));
    expect(await titles("nora", LATE)).toEqual(["Write"]);
  });

  it("stores no first entry in a group of somebody else, or of another form (APP-DATA-1301)", async () => {
    const entries = [{ table: "tasks", row: { id: "t1", title: "Nora was here" } }];
    done(await ask("olga", "POST", "/groups", { id: GARDEN }));
    done(await ask("olga", "DELETE", `/${GARDEN}`));
    const before = await everything();
    for (const taken of [TRIP, GARDEN]) {
      const answer = await ask("nora", "POST", "/groups", { id: taken, entries });
      expect(answer).toMatchObject({ status: 409, body: { code: "group-exists" } });
    }
    for (const wrong of [
      "tasks",
      [{ table: "tasks" }],
      [{ table: "tasks", row: [] }],
      [{ table: "unknown", row: { id: "1" } }],
      [{ table: "labels", row: { id: "1" } }],
      Array.from({ length: 21 }, (_, n) => ({ table: "tasks", row: { id: `${n}` } })),
    ]) {
      const answer = await ask("nora", "POST", "/groups", { id: DIARY, entries: wrong });
      expect(answer.status, JSON.stringify(wrong)).toBe(400);
    }
    expect(await everything()).toEqual(before);
  });

  it("is missed by nobody while the account has no app (ACCESS-960)", async () => {
    await cloud.allow("olga", [OTHER_APP]);
    expect(await groupsOf("will")).toEqual([TRIP]);
    done(await add("will", TRIP, "tasks", { id: "t2", title: "Pack" }));
    expect(await titles("rita", TRIP)).toEqual(["Book hotel", "Pack"]);
    expect((await ask("olga", "PUT", `/${TRIP}/members/nora`, { can: "read" })).status).toBe(403);
    expect(await ask("will", "DELETE", `/${TRIP}`)).toMatchObject({ status: 403 });
    // The people still learn whose group it is.
    expect((await ask("will", "GET", `/${TRIP}/people?ids=olga`)).body).toEqual([
      { id: "olga", name: "Olga" },
    ]);
    await cloud.allow("olga", undefined);
    done(await right(TRIP, "nora", "read"));
  });
});

describe("a group whose people lose an account", () => {
  /** What `clear-user-cloud-data.ts` and the deletion of the account leave. */
  async function deleteAccount(who: Person) {
    await cloud.database.query(`DELETE FROM platform.app_group_members WHERE user_id = $1`, [who]);
    await cloud.database.query(
      `UPDATE platform.accounts SET display_name = NULL WHERE user_id = $1`,
      [who],
    );
    await cloud.allow(who, []);
  }

  it("keeps the entries of a member who is gone (ACCESS-959)", async () => {
    done(await add("will", TRIP, "tasks", { id: "t2", title: "Will's" }));
    await deleteAccount("will");
    const { groups } = (await ask("rita", "GET", "/groups")).body as {
      groups: { people: object[] }[];
    };
    expect(groups[0]!.people).toEqual([{ id: "rita", can: "read" }]);
    expect(await titles("rita", TRIP)).toEqual(["Book hotel", "Will's"]);
    // An account of a new person, also with the same email address, has another ID.
    expect(await groupsOf("nora")).toEqual([]);
  });

  it("goes on without its owner, and nobody manages it (ACCESS-961)", async () => {
    done(await ask("olga", "POST", "/groups", { id: DIARY }));
    done(await add("olga", DIARY, "tasks", { id: "t1", title: "Alone" }));
    await deleteAccount("olga");
    done(await add("will", TRIP, "tasks", { id: "t2", title: "Pack" }));
    expect(await titles("will", TRIP)).toEqual(["Book hotel", "Pack"]);
    for (const who of ["will", "ada"] as const) {
      const wanted = who === "will" ? 403 : 404;
      expect((await ask(who, "DELETE", `/${TRIP}`)).status).toBe(wanted);
      expect((await right(TRIP, "nora", "read", who)).status).toBe(wanted);
      expect(await titles(who, DIARY)).toBe(404);
    }
    const { rows } = await cloud.database.query(
      "SELECT title FROM app_data.league___starkeep_group_tasks WHERE title = 'Alone'",
    );
    expect(rows).toHaveLength(1);
  });
});

describe("an admin who uses the app", () => {
  it("has the rights of the list and no more (APP-DATA-954)", async () => {
    done(await right(TRIP, "ada", "write"));
    const remove = await ask("ada", "DELETE", `/${TRIP}/db/comments`, { where: { id: "c1" } });
    expect(remove).toMatchObject({ status: 403, body: { code: "not-author" } });
    expect(await ask("ada", "DELETE", `/${TRIP}`)).toMatchObject({
      status: 403,
      body: { code: "not-owner" },
    });
    expect(await titles("rita", TRIP, "comments")).toEqual(["Which one?"]);
  });
});

describe("a person without the app", () => {
  it.each([
    ["rita", "read"],
    ["will", "write"],
  ] as const)(
    "pauses in the group and comes back with the right (ACCESS-958)",
    async (who, can) => {
      const before = await everything();
      await cloud.allow(who, [OTHER_APP]);
      for (const [method, path, body] of requestsOf(TRIP)) {
        const answer = await ask(who, method, path, body);
        expect(answer, `${method} ${path}`).toMatchObject({ status: 403 });
        expect(JSON.stringify(answer.body)).not.toContain("Book hotel");
      }
      for (const path of ["/groups", "/groups/db/tasks"]) {
        expect((await ask(who, "GET", path)).status).toBe(403);
      }
      expect(await titles("olga", TRIP)).toEqual(["Book hotel"]);
      expect(await everything()).toEqual(before);
      await cloud.allow(who, undefined);
      const { groups } = (await ask(who, "GET", "/groups")).body as { groups: object[] };
      expect(groups).toMatchObject([{ id: TRIP, can }]);
      expect(await titles(who, TRIP)).toEqual(["Book hotel"]);
    },
  );
});

describe("one request for all groups of a person", () => {
  beforeEach(async () => {
    // Will owns "Garden", writes in "Trip" and does not know "Diary".
    done(await ask("will", "POST", "/groups", { id: GARDEN }));
    done(await ask("olga", "POST", "/groups", { id: DIARY }));
    done(await add("will", GARDEN, "tasks", { id: "t1", title: "Plant", state: "open" }));
    done(await add("will", GARDEN, "tasks", { id: "t2", title: "Water", state: "done" }));
    done(await add("olga", TRIP, "tasks", { id: "t1", title: "Book hotel", state: "open" }));
    done(await add("olga", DIARY, "tasks", { id: "t1", title: "Secret", state: "open" }));
  });

  it("lists each with the right, the owner and the people (APP-DATA-948)", async () => {
    done(await right(DIARY, "nora", "write"));
    done(await right(DIARY, "rita", "write"));
    done(await right(GARDEN, "rita", "write", "will"));
    done(await ask("rita", "POST", "/groups", { id: id(4) }));
    expect((await ask("rita", "GET", "/groups")).body).toEqual({
      groups: [
        {
          id: TRIP,
          can: "read",
          owner: "olga",
          people: [
            { id: "rita", can: "read" },
            { id: "will", can: "write" },
          ],
        },
        { id: GARDEN, can: "write", owner: "will", people: [{ id: "rita", can: "write" }] },
        {
          id: DIARY,
          can: "write",
          owner: "olga",
          people: [
            { id: "nora", can: "write" },
            { id: "rita", can: "write" },
          ],
        },
        { id: id(4), can: "owner", owner: "rita", people: [] },
      ],
    });
    expect(await groupsOf("will")).toEqual([TRIP, GARDEN]);
  });

  it("names the people of a group to a person who can only read it (APP-DATA-964)", async () => {
    const { groups } = (await ask("rita", "GET", "/groups")).body as { groups: object[] };
    expect(groups).toEqual([
      {
        id: TRIP,
        can: "read",
        owner: "olga",
        people: [
          { id: "rita", can: "read" },
          { id: "will", can: "write" },
        ],
      },
    ]);
  });

  const all = (who: Person, params: Record<string, string> = {}) =>
    ask(who, "GET", `/groups/db/tasks?${new URLSearchParams(params)}`);

  it("reads one table over them, and each entry names its group (APP-DATA-949)", async () => {
    const { body } = await all("will", { where: '{"state":"open"}' });
    expect(body["rows"]).toMatchObject([
      { id: "t1", title: "Book hotel", created_by: "olga", group_id: TRIP },
      { id: "t1", title: "Plant", created_by: "will", group_id: GARDEN },
    ]);
    expect(JSON.stringify(body)).not.toContain("user_id");
    expect((await all("nora")).body).toEqual({ rows: [], truncated: false, page_token: null });
    const chosen = await all("will", { select: "title", where: '{"id":"t1"}' });
    expect(chosen.body["rows"]).toEqual([
      { title: "Book hotel", group_id: TRIP },
      { title: "Plant", group_id: GARDEN },
    ]);
  });

  it("loses and repeats no entry over pages, although two groups use one ID", async () => {
    const seen: unknown[] = [];
    let token: unknown = null;
    do {
      const page: Answer = await all("will", {
        limit: "1",
        ...(token ? { page_token: String(token) } : {}),
      });
      seen.push(...(page.body["rows"] as { title: string }[]).map((r) => r.title));
      token = page.body["page_token"];
    } while (token && seen.length < 10);
    expect(seen).toEqual(["Book hotel", "Plant", "Water"]);
  });

  it("takes no change, no join, no subquery and no sum", async () => {
    const before = await everything();
    for (const method of ["POST", "PATCH", "DELETE", "PUT"]) {
      const answer = await ask("will", method, "/groups/db/tasks", { row: { id: "x" } });
      expect(answer.status, method).toBe(404);
    }
    for (const params of [
      { select: "id", join: '[{"kind":"left","table":"comments","on":{"id":"id"},"as":"c"}]' },
      {
        where:
          '{"exists":[{"table":"comments","where":{"comments.id":{"eq":{"col":"tasks.id"}}}}]}',
      },
      { aggregate: '{"n":{"fn":"count"}}' },
    ]) {
      const answer = await all("will", params as unknown as Record<string, string>);
      expect(answer.status).toBe(400);
      expect(answer.body["error"]).toMatch(/^A read over all groups reads one table/);
    }
    expect(await everything()).toEqual(before);
  });

  it("reads groups alone, whatever the request asks for", async () => {
    for (const where of [`{"user_id":"${DIARY}"}`, `{"group_id":"${DIARY}"}`]) {
      const { body } = await all("will", { where });
      expect(JSON.stringify(body)).not.toContain("Secret");
    }
  });
});

describe("the names behind the entries of a group", () => {
  it("stay after the author left the group and the app (APP-DATA-952)", async () => {
    done(await ask("olga", "DELETE", `/${TRIP}/members/will`));
    await cloud.allow("will", [OTHER_APP]);
    const names = await ask("rita", "GET", `/${TRIP}/people?ids=will,zoe,stranger,nora`);
    // Zoe has a name and no app, and added nothing here, so the app learns no name.
    expect(names.body).toEqual([
      { id: "will", name: "Will" },
      { id: "zoe" },
      { id: "stranger" },
      { id: "nora", name: "Nora" },
    ]);
    const { groups } = (await ask("rita", "GET", "/groups")).body as {
      groups: { people: object[] }[];
    };
    expect(groups[0]!.people).toEqual([{ id: "rita", can: "read" }]);
  });

  it("open the list of all people for an app that has groups alone", async () => {
    const { status, body } = await ask("olga", "GET", "/set-everyone/people", undefined, OTHER_APP);
    expect(status).toBe(200);
    expect((body as unknown as { id: string }[]).map((p) => p.id)).toContain("zoe");
    // An app without a table in groups knows no groups, and its entries stay separate.
    expect((await ask("olga", "GET", "", undefined, OTHER_APP)).status).toBe(404);
  });
});
