/**
 * The entries of groups in the copies of several people's browsers (STA-675),
 * through whole requests to a cloud in this process. The browser's part is the
 * code that the worker of a page runs. The property that leads: no entry of a
 * group reaches the browser of a person outside the group's list.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSharedTable } from "@starkeep/admin-manifest";
import { ALL_GROUPS_ID, EVERYONE_SET_ID, serializeHLC } from "@starkeep/protocol-primitives";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import {
  createBrowserNode,
  syncBothChannels,
  type BrowserNode,
} from "../../../../../app-client/src/browser/node.js";
import { CLOUD, openLocalCloud, type Answer, type LocalCloud } from "../local-cloud.js";

const APP = "league";
const OTHER_APP = "planner";
const SETS = "app-data/sets";
const id = (n: number) => `set-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [TRIP, GARDEN, DIARY, NOBODYS] = [id(1), id(2), id(3), id(9)];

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
  offline: true,
  ...(groups ? { in: "groups" as const } : {}),
});
const LEAGUE = {
  shared: [
    table("tasks", "everyone"),
    table("comments", "author"),
    table("labels", "everyone", false),
    { ...table("drafts", "everyone"), offline: undefined },
  ],
};

type Person = "olga" | "will" | "rita" | "nora";
let cloud: LocalCloud<Person>;
const copies: BrowserNode[] = [];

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
    },
  );
});
afterAll(() => cloud.close());
afterEach(async () => {
  for (const copy of copies.splice(0)) await copy.close();
});

// ---- The cloud, as the app's server asks it ----

const ask = (who: Person, method: string, path: string, body?: unknown, app = APP) =>
  cloud.ask(who, app, method, `/${SETS}${path}`, body);
const done = (answer: Answer) =>
  expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });
const right = async (group: string, who: Person, can: string, by: Person = "olga") =>
  done(await ask(by, "PUT", `/${group}/members/${who}`, { can }));
const takeOff = async (group: string, who: Person) =>
  done(await ask("olga", "DELETE", `/${group}/members/${who}`));
const inCloud = async (group: string, name = "tasks") =>
  (await ask("olga", "GET", `/${group}/db/${name}`)).body["rows"] as Record<string, unknown>[];
const entry = async (group: string, key: string, name = "tasks") =>
  (await inCloud(group, name)).find((row) => row["id"] === key);

// ---- A person's browser ----

/** The registered key of each person's browser. */
const keys = new Map<Person, Awaited<ReturnType<typeof cloud.browserOf>>>();
const registerKey = async (who: Person) => keys.set(who, await cloud.browserOf(who, APP));

async function copyOf(who: Person): Promise<BrowserNode> {
  await registerKey(who);
  const copy = await createBrowserNode({
    driver: nodeSqliteDriver,
    path: ":memory:",
    appId: APP,
    declaration: { tables: [], shared: LEAGUE.shared },
    userId: who,
    cloudOrigin: CLOUD,
    // The copy keeps this function, so a test can replace the page's `fetch` later.
    fetch: (input, init) => globalThis.fetch(input, init),
    sign: (channel, _path, body) => keys.get(who)!.headers(body, APP, channel),
  });
  copies.push(copy);
  return copy;
}
async function sync(copy: BrowserNode): Promise<void> {
  const { sharedError, driveError } = await syncBothChannels(copy, 0);
  expect([sharedError, driveError].map(String)).toEqual(["undefined", "undefined"]);
}
/** A request of the page without a connection. Null stands for one that needs the cloud. */
async function offline(copy: BrowserNode, method: string, path: string, body: object = {}) {
  const [address, search = ""] = path.split("?");
  return copy.shared!.answer({
    method,
    path: `${SETS}/${address}`,
    search,
    body: JSON.stringify(body),
  });
}
const groupsIn = async (copy: BrowserNode) => {
  const answer = await offline(copy, "GET", "groups");
  return (answer!.body as { groups: { id: string; can: string }[] }).groups;
};
/** The titles of a group's table, or null when the copy does not show the group. */
async function shown(copy: BrowserNode, group: string, name = "tasks") {
  const answer = await offline(copy, "GET", `${group}/db/${name}`);
  return answer && (answer.body as { rows: { title: string }[] }).rows.map((r) => r.title).sort();
}
const rename = (copy: BrowserNode, group: string, key: string, title: string) =>
  offline(copy, "PATCH", `${group}/db/tasks`, { where: { id: key }, patch: { title } });
const refusedIn = async (copy: BrowserNode, group: string) =>
  ((await offline(copy, "GET", `${group}/refused`))!.body as { refused: object[] }).refused;

/** Until the returned function runs, each exchange meets `answer` in place of the cloud. */
async function meeting(answer: (sent: () => Promise<Response>) => Promise<Response>) {
  const cloudFetch = globalThis.fetch;
  const replaced = vi.spyOn(globalThis, "fetch");
  replaced.mockImplementation((input, init) =>
    String(input).includes("/sync/exchange")
      ? answer(() => cloudFetch(input, init))
      : cloudFetch(input, init),
  );
  return () => replaced.mockRestore();
}
/** A connection that ends in the middle of each answer, after the cloud has done its work. */
const cutOff = () =>
  meeting(async (sent) => {
    const whole = await (await sent()).text();
    return new Response(whole.slice(0, whole.length / 2), {
      headers: { "content-type": "application/json" },
    });
  });

/** Olga owns "Trip" and "Garden". Will writes in both, and Rita reads "Trip". */
beforeEach(async () => {
  await cloud.reset();
  for (const group of [TRIP, GARDEN]) {
    done(await ask("olga", "POST", "/groups", { id: group }));
    await right(group, "will", "write");
  }
  await right(TRIP, "rita", "read");
  const add = async (who: Person, group: string, name: string, key: string, title: string) =>
    done(await ask(who, "POST", `/${group}/db/${name}`, { row: { id: key, title } }));
  await add("olga", TRIP, "tasks", "1", "Book hotel");
  await add("will", TRIP, "comments", "1", "Which one?");
  await add("olga", GARDEN, "tasks", "1", "Buy seeds");
});

describe("a person's groups in the browser", () => {
  it("come with their older entries after one contact (APP-DATA-1236)", async () => {
    const nora = await copyOf("nora");
    await sync(nora);
    expect(await groupsIn(nora)).toEqual([]);
    await right(TRIP, "nora", "write");
    await sync(nora);
    expect(await shown(nora, TRIP)).toEqual(["Book hotel"]);
    expect(await shown(nora, TRIP, "comments")).toEqual(["Which one?"]);
    expect(await shown(nora, GARDEN)).toBeNull();
  });

  it("show the rights, the people and the names as the cloud does (APP-DATA-1238)", async () => {
    done(await ask("will", "POST", "/groups", { id: DIARY }));
    await right(TRIP, "will", "read");
    const will = await copyOf("will");
    await sync(will);
    const online = (await ask("will", "GET", "/groups")).body["groups"];
    const byId = (groups: unknown) =>
      [...(groups as { id: string }[])].sort((a, b) => a.id.localeCompare(b.id));
    expect(byId(await groupsIn(will))).toEqual(byId(online));
    expect(new Set((await groupsIn(will)).map(({ can }) => can))).toEqual(
      new Set(["owner", "write", "read"]),
    );
    for (const who of ["olga", "will", "rita"]) {
      const named = await ask("will", "GET", `/${TRIP}/people?ids=${who}`);
      const answer = await offline(will, "GET", `${TRIP}/people?ids=${who}`);
      expect(answer!.body, who).toEqual(named.body);
    }
  });

  it("answer one read over all groups as the cloud does", async () => {
    const will = await copyOf("will");
    await sync(will);
    const query = `order=${encodeURIComponent('[{"col":"title"}]')}`;
    const path = `${ALL_GROUPS_ID}/db/tasks?${query}`;
    const { body } = await ask("will", "GET", `/${path}`);
    expect((await offline(will, "GET", path))!.body).toMatchObject({ rows: body["rows"] });
    expect(body["rows"]).toMatchObject([{ title: "Book hotel" }, { title: "Buy seeds" }]);
  });

  it("take changes that reach the others, and never mix although two groups use one ID", async () => {
    const [will, rita] = [await copyOf("will"), await copyOf("rita")];
    await sync(will);
    await sync(rita);
    await rename(will, TRIP, "1", "Book a cabin");
    await rename(will, GARDEN, "1", "Buy bulbs");
    await offline(will, "POST", `${GARDEN}/db/tasks`, { row: { id: "2", title: "Dig" } });
    await sync(will);
    await sync(rita);
    expect(await shown(rita, TRIP)).toEqual(["Book a cabin"]);
    expect((await inCloud(GARDEN)).map((row) => row["title"]).sort()).toEqual(["Buy bulbs", "Dig"]);
    expect(await entry(GARDEN, "1")).toMatchObject({ created_by: "olga" });
    expect(will.shared!.waiting()).toBe(0);
  });

  it("answer a join, a subquery and a count from one group alone, as the cloud does", async () => {
    // Both groups have a task "1", and only one has a comment on it.
    const comment = { row: { id: "2", title: "Which bulbs?", state: "1" } };
    done(await ask("olga", "POST", `/${GARDEN}/db/comments`, comment));
    const will = await copyOf("will");
    await sync(will);
    const ofTask = { "comments.state": { eq: { col: "tasks.id" } } };
    const forms = {
      join: {
        join: [{ table: "comments", kind: "left", on: ofTask }],
        select: "title,comments.title",
      },
      exists: { where: { exists: [{ table: "comments", where: ofTask }] } },
      in: { where: { id: { in: { table: "comments", select: "comments.state" } } } },
      count: { aggregate: { n: { fn: "count" } } },
    };
    for (const [form, params] of Object.entries(forms)) {
      const answers = [];
      for (const group of [TRIP, GARDEN]) {
        const query = Object.entries(params).map(([name, value]): [string, string] => [
          name,
          typeof value === "string" ? value : JSON.stringify(value),
        ]);
        const path = `${group}/db/tasks?${new URLSearchParams(query)}`;
        const { status, body } = await ask("will", "GET", `/${path}`);
        expect(status, `${form}: ${JSON.stringify(body)}`).toBe(200);
        expect((await offline(will, "GET", path))!.body, form).toEqual(body);
        answers.push(JSON.stringify(body));
      }
      if (form !== "count") expect(answers[0], form).not.toContain("bulbs");
      if (form !== "count") expect(answers[0], form).not.toEqual(answers[1]);
    }
  });

  it("keep a table to its own kind of address", async () => {
    const will = await copyOf("will");
    await sync(will);
    for (const path of [`${EVERYONE_SET_ID}/db/tasks`, `${TRIP}/db/labels`]) {
      expect(await offline(will, "GET", path), path).toBeNull();
      const row = { id: "9", title: "x" };
      expect(await offline(will, "POST", path, { row }), path).toBeNull();
    }
    expect(will.shared!.waiting()).toBe(0);
  });

  it("answer no query that names a table of the other kind, or one without a copy", async () => {
    const will = await copyOf("will");
    await sync(will);
    const naming = (other: string) => {
      const where = { [`${other}.state`]: { eq: { col: "tasks.id" } } };
      const query = new URLSearchParams({
        where: JSON.stringify({ exists: [{ table: other, where }] }),
      });
      return `${TRIP}/db/tasks?${query}`;
    };
    // The cloud refuses the one and answers the other.
    expect((await ask("will", "GET", `/${naming("labels")}`)).status).toBe(400);
    expect(await offline(will, "GET", naming("labels"))).toMatchObject({ status: 400 });
    expect((await ask("will", "GET", `/${naming("drafts")}`)).status).toBe(200);
    expect(await offline(will, "GET", naming("drafts"))).toBeNull();
  });

  it("need the cloud for a change of the group itself, and stay as they are (APP-DATA-1237)", async () => {
    const olga = await copyOf("olga");
    await sync(olga);
    const before = [await groupsIn(olga), await shown(olga, TRIP)];
    for (const [method, path, body] of [
      ["POST", "groups", { id: DIARY }],
      ["PUT", `${TRIP}/members/nora`, { can: "write" }],
      ["PUT", `${TRIP}/members/will`, { can: "read" }],
      ["DELETE", `${TRIP}/members/will`],
      ["DELETE", TRIP],
      ["POST", `${TRIP}/files`, { size: 1 }],
      ["GET", `${TRIP}/files/note`],
      ["DELETE", `${TRIP}/files/note`],
    ] as const) {
      expect(await offline(olga, method, path, body), `${method} ${path}`).toBeNull();
    }
    expect([await groupsIn(olga), await shown(olga, TRIP)]).toEqual(before);
    expect(olga.shared!.waiting()).toBe(0);
  });
});

describe("a right that changed while the browser had no connection", () => {
  it("refuses the change and names it, and the copy refuses the next one (APP-DATA-1234)", async () => {
    const will = await copyOf("will");
    await sync(will);
    await rename(will, TRIP, "1", "Will's name");
    await right(TRIP, "will", "read");
    await sync(will);
    expect(await refusedIn(will, TRIP)).toMatchObject([
      { table: "tasks", key: { id: "1" }, changes: { title: "Will's name" }, code: "read-only" },
    ]);
    expect(await refusedIn(will, GARDEN)).toEqual([]);
    expect(await shown(will, TRIP)).toEqual(["Book hotel"]);
    expect(await entry(TRIP, "1")).toMatchObject({ title: "Book hotel" });
    for (const again of [
      await rename(will, TRIP, "1", "Again"),
      await offline(will, "POST", `${TRIP}/db/tasks`, { row: { id: "2", title: "New" } }),
      await offline(will, "DELETE", `${TRIP}/db/tasks`, { where: { id: "1" } }),
    ]) {
      expect(again).toMatchObject({ status: 403, body: { code: "read-only" } });
    }
    expect(will.shared!.waiting()).toBe(0);
  });

  it("names no change that the cloud had taken before the right went (APP-DATA-1234)", async () => {
    const will = await copyOf("will");
    await sync(will);
    await rename(will, TRIP, "1", "Taken");
    await offline(will, "POST", `${TRIP}/db/tasks`, { row: { id: "2", title: "New" } });
    const end = await cutOff();
    await syncBothChannels(will, 0)
      .catch(() => {})
      .finally(end);
    expect(await entry(TRIP, "1")).toMatchObject({ title: "Taken" });
    expect(will.shared!.waiting()).toBe(2);
    await offline(will, "PATCH", `${TRIP}/db/tasks`, { where: { id: "1" }, patch: { state: "x" } });
    await right(TRIP, "will", "read");
    await sync(will);
    expect(await refusedIn(will, TRIP)).toMatchObject([
      { key: { id: "1" }, changes: { state: "x" }, code: "read-only" },
    ]);
    expect(await refusedIn(will, TRIP)).not.toHaveProperty("0.changes.title");
    expect(await shown(will, TRIP)).toEqual(["New", "Taken"]);
    expect(will.shared!.waiting()).toBe(0);
  });

  it("keeps the changes when the person can write again before the contact (APP-DATA-1235)", async () => {
    const will = await copyOf("will");
    await sync(will);
    await rename(will, TRIP, "1", "Will's name");
    await takeOff(TRIP, "will");
    await right(TRIP, "will", "write");
    await sync(will);
    expect(await entry(TRIP, "1")).toMatchObject({ title: "Will's name" });
    expect(await refusedIn(will, TRIP)).toEqual([]);
  });

  it("takes one group from the browser, and leaves the others (ACCESS-1242)", async () => {
    const will = await copyOf("will");
    await sync(will);
    await rename(will, TRIP, "1", "Lost");
    await rename(will, GARDEN, "1", "Kept");
    await takeOff(TRIP, "will");
    await sync(will);
    expect(await shown(will, TRIP)).toBeNull();
    expect((await groupsIn(will)).map((group) => group.id)).toEqual([GARDEN]);
    expect(await refusedIn(will, TRIP)).toEqual([]);
    expect(await entry(TRIP, "1")).toMatchObject({ title: "Book hotel" });
    expect(await shown(will, GARDEN)).toEqual(["Kept"]);
    expect(await entry(GARDEN, "1")).toMatchObject({ title: "Kept" });
    expect(will.shared!.waiting()).toBe(0);
    // The person comes back, and the group loads whole.
    await right(TRIP, "will", "write");
    await sync(will);
    expect(await shown(will, TRIP)).toEqual(["Book hotel"]);
  });
});

describe("a request that a changed page builds itself", () => {
  const change = (key: string, title: string) => {
    const at = serializeHLC({ wallTime: Date.now(), counter: 0, nodeId: "browser" });
    return {
      table: "tasks",
      key: { id: key },
      added: key !== "1",
      fields: { title: { value: title, at } },
    };
  };
  /** One exchange with a key of the person's browser, which names any groups. */
  async function exchange(who: Person, groups: readonly string[], changes: unknown[]) {
    const body = JSON.stringify({
      watermarks: {},
      limit: 1000,
      appSyncableWatermarks: {},
      appSyncableRows: [],
      shared: {
        sets: groups.map((group) => ({ id: group, mark: null, changes })),
        people: { ids: ["olga", "will"] },
      },
    });
    const { headers } = await cloud.browserOf(who, APP);
    const url = `${CLOUD}/apps/${APP}/sync/exchange`;
    const res = await fetch(url, { method: "POST", headers: await headers(body, APP), body });
    return { status: res.status, ...((await res.json()) as { shared: object }) };
  }

  it.each([
    ["to which the person never belonged", async () => TRIP],
    [
      "whose owner took the person off the list",
      async () => {
        await right(TRIP, "nora", "write");
        await takeOff(TRIP, "nora");
        return TRIP;
      },
    ],
    [
      "that its owner deleted",
      async () => {
        await right(TRIP, "nora", "write");
        done(await ask("olga", "DELETE", `/${TRIP}`));
        return TRIP;
      },
    ],
    [
      "of another app in which the person can write",
      async () => {
        done(await ask("nora", "POST", "/groups", { id: DIARY }, OTHER_APP));
        const row = { id: "1", title: "Planner's" };
        done(await ask("nora", "POST", `/${DIARY}/db/tasks`, { row }, OTHER_APP));
        return DIARY;
      },
    ],
  ])("brings nothing of a group %s, and changes nothing (ACCESS-1243)", async (_, prepare) => {
    const group = await prepare();
    const everything = async () => {
      const rows: unknown[] = [];
      for (const app of [APP, OTHER_APP]) {
        const name = `app_data.${app}___starkeep_group_tasks`;
        rows.push((await cloud.database.query(`SELECT * FROM ${name} ORDER BY user_id, id`)).rows);
      }
      return rows;
    };
    const before = await everything();
    const changes = [change("1", "Nora was here"), change("7", "Nora's")];
    const answer = await exchange("nora", [group], changes);
    expect(answer.status).toBe(200);
    expect(answer.shared).toMatchObject({
      member: [{ id: EVERYONE_SET_ID, kind: "everyone" }],
      sets: [],
    });
    expect(JSON.stringify(answer.shared)).not.toMatch(/Book hotel|Planner's|Will|set-0000/);
    expect(await everything()).toEqual(before);
    // An ID that no group ever had gets the same answer.
    expect((await exchange("nora", [NOBODYS], changes)).shared).toEqual(answer.shared);
  });

  it("gets the same judgment as a request of the app's server", async () => {
    const comment = (title: string) => ({ ...change("1", title), table: "comments" });
    for (const [who, sent, path, patch] of [
      ["will", change("1", "a"), "tasks", { title: "a" }],
      ["rita", change("1", "b"), "tasks", { title: "b" }],
      ["rita", comment("c"), "comments", { title: "c" }],
      ["olga", comment("d"), "comments", { title: "d" }],
      ["will", comment("e"), "comments", { title: "e" }],
    ] as const) {
      const online = await ask(who, "PATCH", `/${TRIP}/db/${path}`, { where: { id: "1" }, patch });
      const { shared } = await exchange(who, [TRIP], [sent]);
      const [{ result, code }] = (
        shared as { sets: { answers: { result: string; code?: string }[] }[] }
      ).sets[0]!.answers as [{ result: string; code?: string }];
      expect([result, code], `${who} ${path}`).toEqual(
        online.status === 200 ? ["kept", undefined] : ["refused", online.body["code"]],
      );
    }
  });
});

describe("a cloud that cannot answer (ACCESS-1248)", () => {
  it.each([
    [
      "is too busy",
      async (run: () => Promise<void>) => {
        const end = await meeting(async () => Response.json({ error: "busy" }, { status: 503 }));
        await run().finally(end);
      },
    ],
    [
      "cannot read the list of groups",
      (run: () => Promise<void>) => cloud.without(/app_groups|app_group_members/, run),
    ],
    [
      "cannot read which apps the person may use",
      async (run: () => Promise<void>) => {
        await cloud.allow("will", undefined);
        await cloud.without(/"?platform"?\."?accounts"?/, run);
      },
    ],
    [
      "loses the connection in the middle of the answer",
      async (run: () => Promise<void>) => {
        const end = await cutOff();
        await run().finally(end);
      },
    ],
    [
      "has the app no more, until an operator installs it again",
      async (run: () => Promise<void>) => {
        await cloud.uninstall(APP);
        await run();
        await cloud.install(APP, LEAGUE);
        // The uninstall removed the key, and the page registers a new one.
        await registerKey("will");
      },
    ],
  ])("takes no group and no waiting change when it %s", async (_, failing) => {
    const will = await copyOf("will");
    await sync(will);
    await rename(will, TRIP, "1", "New name");
    await failing(async () => {
      await syncBothChannels(will, 0).catch(() => {});
      expect(will.shared!.waiting()).toBe(1);
      expect(await shown(will, TRIP)).toEqual(["New name"]);
      expect(await shown(will, GARDEN)).toEqual(["Buy seeds"]);
      expect(await groupsIn(will)).toHaveLength(2);
    });
    await sync(will);
    expect(await entry(TRIP, "1")).toMatchObject({ title: "New name" });
    expect(await shown(will, TRIP)).toEqual(["New name"]);
    expect(await shown(will, GARDEN)).toEqual(["Buy seeds"]);
    expect(will.shared!.waiting()).toBe(0);
  });
});
