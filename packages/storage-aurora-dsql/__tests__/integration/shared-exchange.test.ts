/**
 * The cloud's half of a sync of shared entries (STA-463): what a changed program
 * on a member's computer can reach, what happens to each change, and which news
 * leaves the cloud.
 */
import type { PGlite } from "@electric-sql/pglite";
import { sharedTableInfo, type DeclaredSharedTable } from "@starkeep/common-data-api";
import {
  SHARED_ENTRY_MAX_BYTES,
  createHLCClock,
  deserializeHLC,
  serializeHLC,
  type SharedChange,
} from "@starkeep/protocol-primitives";
import type { SharedEntryWriter } from "@starkeep/storage-adapter";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerSharedExchange } from "../../src/app-syncable/shared-exchange.js";
import type { DatabaseClient } from "../../src/types.js";
import { createDatabasePool } from "../pglite-pool.js";
import {
  guardedClient,
  installSharedTables,
  registerSharedTables,
} from "../shared-entries-cloud.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const SET = "set-everyone";
const ANNA: SharedEntryWriter = { personId: "anna", mayWrite: true, mayDeleteAny: false };
const BEN: SharedEntryWriter = { personId: "ben", mayWrite: true, mayDeleteAny: false };
const ADMIN: SharedEntryWriter = { personId: "carla", mayWrite: true, mayDeleteAny: true };
const MINUTE = 60_000;

const table = (name: string, changeBy: string, offline?: boolean): DeclaredSharedTable => ({
  name,
  changeBy,
  ...(offline === undefined ? {} : { offline }),
  columns: [
    { name: "id", type: "text", primaryKey: true, notNull: true },
    { name: "title", type: "text", notNull: true },
    { name: "done", type: "boolean" },
    { name: "size", type: "bigint" },
  ],
});
const RESULTS = table("results", "author", true);
const TODOS = table("todos", "everyone", true);
const NOTES = table("notes", "everyone");
const stored = (name: string) => `app_data.app___starkeep_set_${name}`;

let pg: PGlite;
let client: DatabaseClient;
let before: (sql: string) => Promise<void> | void;
let now: number;

beforeEach(async () => {
  pg = await takeDatabase();
  now = 1_800_000_000_000;
  before = () => {};
  await installSharedTables(pg, "app", [RESULTS, TODOS, NOTES]);
  client = guardedClient(pg, (sql) => before(sql));
});

const clock = createHLCClock({ nodeId: "cloud-1", wallClockFunction: () => now });
const at = (wallTime = now, nodeId = "computer", counter = 0) =>
  serializeHLC({ wallTime, counter, nodeId });

const exchange = (request: unknown, writer = BEN, roomBytes = Infinity) =>
  answerSharedExchange(request, {
    appId: "app",
    setsOf: async () => [{ id: SET, writer }],
    client,
    clockOf: async () => clock,
    roomBytes,
    now: () => now,
  });
/** One exchange of the set, whose part of the answer comes back. */
async function sync(
  changes: readonly unknown[] = [],
  { writer = BEN, mark = null as unknown, roomBytes = Infinity } = {},
) {
  const { sets } = await exchange({ sets: [{ id: SET, mark, changes }] }, writer, roomBytes);
  expect(sets).toHaveLength(1);
  return sets[0]!;
}
const change = (
  name: string,
  id: string,
  values: Record<string, unknown>,
  when = at(),
  added = false,
): SharedChange => ({
  table: name,
  key: { id },
  added,
  fields: Object.fromEntries(Object.entries(values).map(([f, value]) => [f, { value, at: when }])),
});
const fresh = (name: string, id: string, values: Record<string, unknown>, when = at()) =>
  change(name, id, { title: "", done: null, size: null, deleted_at: null, ...values }, when, true);
async function add(name: string, id: string, title: string, writer = ANNA) {
  const { answers } = await sync([fresh(name, id, { title })], { writer });
  expect(answers[0]).toMatchObject({ result: "kept" });
  now += 1000;
}
async function rowOf(name: string, id: string) {
  const { rows } = await pg.query<Record<string, unknown>>(
    `SELECT * FROM ${stored(name)} WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

describe("what leaves the cloud", () => {
  it("is nothing about a group, whatever a changed program asks for (ACCESS-635)", async () => {
    const group = "set-00000000-0000-4000-8000-000000000001";
    // An install stores a table with groups under another name and in another column.
    await pg.exec(`
      CREATE TABLE app_data.app___starkeep_group_tasks (LIKE ${stored("todos")} INCLUDING ALL);
      INSERT INTO app_data.app___starkeep_group_tasks
        (user_id, id, title, updated_at, node_id, created_by) VALUES ('${group}', '1', 'secret', '${at()}', 'c', 'ben')`);
    const tasks = sharedTableInfo({ ...table("tasks", "everyone"), in: "groups" });
    await pg.query(`UPDATE platform.app_syncable_namespaces SET group_tables_json = $1`, [
      JSON.stringify([tasks]),
    ]);
    const changes = [
      change("tasks", "1", { title: "mine" }),
      fresh("tasks", "2", { title: "new" }),
    ];
    const mark = JSON.stringify({ v: 1, tables: { tasks: { f: "", n: [] } } });
    // The group in the place of the set, and its table in the set.
    expect(await exchange({ sets: [{ id: group, mark, changes }] })).toMatchObject({ sets: [] });
    const answer = await sync(changes, { mark });
    expect(answer.tables).toEqual(["results", "todos"]);
    expect(answer.answers.map((one) => one.result)).toEqual(["refused", "refused"]);
    expect(JSON.stringify(answer)).not.toContain("secret");
    const { rows } = await pg.query(`SELECT id, title FROM app_data.app___starkeep_group_tasks`);
    expect(rows).toEqual([{ id: "1", title: "secret" }]);
  });

  it("is nothing about a table without the mark, not even that it exists", async () => {
    await pg.exec(`INSERT INTO ${stored("notes")}
      (user_id, id, title, updated_at, node_id, created_by) VALUES ('${SET}', '1', 'secret', '${at()}', 'c', 'anna')`);
    const forged = JSON.stringify({ v: 1, tables: { notes: { f: "", n: [] } } });
    const answer = await sync(
      [
        change("notes", "1", { title: "mine" }),
        change("nowhere", "1", { title: "mine" }),
        fresh("notes", "2", { title: "new" }),
      ],
      { mark: forged },
    );
    expect(answer.tables).toEqual(["results", "todos"]);
    expect(answer.news).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain("secret");
    const refused = { result: "refused", code: "no-copy", entry: null };
    expect(answer.answers).toEqual([
      { table: "notes", key: { id: "1" }, ...refused },
      { table: "nowhere", key: { id: "1" }, ...refused },
      { table: "notes", key: { id: "2" }, ...refused },
    ]);
    expect(await rowOf("notes", "1")).toMatchObject({ title: "secret" });
    expect(await rowOf("notes", "2")).toBeNull();
  });

  it("is nothing at all for an app that marks no table, whatever the mark holds", async () => {
    await add("todos", "1", "Milk");
    for (const tables of [
      [{ ...TODOS, offline: "true" as never }, NOTES],
      [{ ...TODOS, offline: false }],
      [],
    ]) {
      await registerSharedTables(pg, "app", tables);
      expect(await exchange({ sets: [{ id: SET, mark: null, changes: [] }] })).toEqual({
        member: [],
        sets: [],
      });
      expect(await exchange({ sets: [] })).toEqual({ member: [], sets: [] });
      expect(await rowOf("todos", "1")).toMatchObject({ title: "Milk" });
    }
    // A registry that holds another value than `true` counts as without the mark.
    await pg.query(`UPDATE platform.app_syncable_namespaces SET shared_tables_json = $1`, [
      JSON.stringify([
        {
          name: "todos",
          pkColumns: ["id"],
          columns: [{ name: "id", type: "text" }],
          offline: "true",
        },
      ]),
    ]);
    expect(await exchange({ sets: [{ id: SET, mark: null, changes: [] }] })).toEqual({
      member: [],
      sets: [],
    });
  });

  it("ends no copy and judges nothing while the registry lacks the app, as during a reinstall", async () => {
    await add("todos", "1", "Milk");
    const drop = () => pg.query("DELETE FROM platform.app_syncable_namespaces");
    const member = [{ id: SET, kind: "everyone" }];
    const rename = {
      sets: [{ id: SET, mark: null, changes: [change("todos", "1", { title: "Bread" })] }],
    };
    // The row goes after the change has landed. The computer sends the change again.
    let begins = 0;
    before = async (sql) => {
      if (sql === "BEGIN" && ++begins === 2) await drop();
    };
    expect(await exchange(rename)).toEqual({ member, sets: [] });
    expect(await rowOf("todos", "1")).toMatchObject({ title: "Bread" });
    before = () => {};
    for (const request of [rename, { sets: [] }]) {
      expect(await exchange(request)).toEqual({ member, sets: [] });
    }
  });

  it("is nothing of a table that loses its mark while the cloud answers", async () => {
    await add("todos", "1", "Milk");
    let begins = 0;
    before = async (sql) => {
      if (sql === "BEGIN" && ++begins === 2) await registerSharedTables(pg, "app", [RESULTS]);
    };
    const answer = await sync([change("todos", "1", { title: "Bread" })]);
    expect(answer.tables).toEqual(["results"]);
    expect(answer.news).toEqual([]);
  });

  it("is nothing about another set, and a set that comes twice changes nothing", async () => {
    await add("todos", "1", "Milk");
    const rename = [change("todos", "1", { title: "Bread" })];
    const one = (id: unknown) => ({ id, mark: null, changes: rename });
    const member = [{ id: SET, kind: "everyone" }];
    for (const sets of [
      [one("set-other")],
      [one("anna")],
      [one(null)],
      [one(SET), one(SET)],
      [null, 5, "x"],
      "all",
      undefined,
    ]) {
      expect(await exchange({ sets })).toEqual({ member, sets: [] });
    }
    for (const request of [null, 5, "x", [], {}]) {
      expect(await exchange(request)).toEqual({ member, sets: [] });
    }
    expect(await rowOf("todos", "1")).toMatchObject({ title: "Milk" });
  });

  it("holds no value of the owner column, and each value as its column declares it", async () => {
    await sync([fresh("todos", "1", { title: "Milk", done: 1, size: 5_000_000_000 })]);
    const { news } = await sync();
    expect(news[0]!.row).toMatchObject({
      id: "1",
      title: "Milk",
      done: true,
      size: 5_000_000_000,
      created_by: "ben",
      deleted_at: null,
    });
    expect(Object.keys(news[0]!.row)).not.toContain("user_id");
    expect(Object.keys(news[0]!.row)).not.toContain("_starkeep_field_hlcs");
  });
});

describe("a change", () => {
  it('of another person\'s entry is refused under "author", and the others go on', async () => {
    await add("results", "1", "42 points");
    await add("todos", "1", "Milk");
    const { answers } = await sync([
      change("results", "1", { title: "7 points" }),
      change("todos", "1", { title: "Bread" }),
      change("results", "1", { deleted_at: at() }),
      fresh("results", "1", { title: "7 points" }),
      fresh("results", "2", { title: "3 points" }),
    ]);
    expect(answers.map((a) => [a.result, a.code])).toEqual([
      ["refused", "not-author"],
      ["kept", undefined],
      ["refused", "not-author"],
      ["refused", "not-author"],
      ["kept", undefined],
    ]);
    expect(answers[0]).toMatchObject({
      refused: ["title"],
      entry: { row: { title: "42 points" } },
    });
    expect(await rowOf("results", "1")).toMatchObject({ title: "42 points", deleted_at: null });
    expect(await rowOf("results", "2")).toMatchObject({ created_by: "ben" });
  });

  it("of an entry that somebody deleted is refused with the deleted entry", async () => {
    await add("todos", "1", "Milk");
    await sync([change("todos", "1", { deleted_at: at() })], { writer: ANNA });
    const before = await rowOf("todos", "1");
    for (const [when, values] of [
      // Before the deletion and after it: the order of arrival decides.
      [at(now - 60_000), { title: "Bread" }],
      [at(now + 60_000), { title: "Bread", done: 1 }],
      [at(now - 60_000), { title: "Bread", deleted_at: null }],
    ] as const) {
      const { answers } = await sync([change("todos", "1", values, when)]);
      expect(answers[0]).toMatchObject({
        result: "refused",
        refused: Object.keys(values),
        code: "after-deletion",
        entry: { row: { title: "Milk", deleted_at: before!["deleted_at"] } },
      });
      expect(await rowOf("todos", "1")).toEqual(before);
    }
    // The same key may return after the deletion, as a new entry.
    now += 1000;
    const again = await sync([fresh("todos", "1", { title: "New" })]);
    expect(again.answers[0]).toMatchObject({ result: "kept" });
    expect(await rowOf("todos", "1")).toMatchObject({ title: "New", deleted_at: null });
  });

  it("of a deleted entry counts as kept when it deletes the entry too, or arrives a second time", async () => {
    await add("todos", "1", "Milk");
    await add("todos", "2", "Tea");
    const rename = change("todos", "1", { title: "Bread" });
    expect((await sync([rename])).answers[0]).toMatchObject({ result: "kept" });
    now += 1000;
    await sync([change("todos", "1", { deleted_at: at() })], { writer: ANNA });
    expect((await sync([rename])).answers[0]).toMatchObject({ result: "kept" });
    now += 1000;
    const both = change("todos", "1", { title: "Eggs", deleted_at: at() });
    expect((await sync([both])).answers[0]).toMatchObject({ result: "kept" });
    // A repeated field stands beside a later one.
    const mixed = {
      ...rename,
      fields: { ...rename.fields, done: { value: 1, at: at(now + 1000) } },
    };
    const { answers } = await sync([{ ...mixed, key: { id: "2" } }]);
    expect(answers[0]).toMatchObject({ result: "kept" });
    now += 2000;
    await sync([change("todos", "2", { deleted_at: at() })], { writer: ANNA });
    const late = { ...mixed.fields, size: { value: 3, at: at() } };
    expect((await sync([{ ...mixed, key: { id: "2" }, fields: late }])).answers[0]).toMatchObject({
      result: "refused",
      code: "after-deletion",
      refused: ["size"],
    });
  });

  it("of an admin deletes another person's entry, and changes no other field of it", async () => {
    await add("results", "1", "42 points");
    const mixed = change("results", "1", { title: "0", deleted_at: at() });
    const { answers } = await sync([mixed], { writer: ADMIN });
    expect(answers[0]).toMatchObject({
      result: "refused",
      refused: ["title"],
      code: "not-author",
      entry: { row: { title: "42 points", created_by: "anna" } },
    });
    expect((await rowOf("results", "1"))!["deleted_at"]).not.toBeNull();
    now += 1000;
    const back = change("results", "1", { deleted_at: null });
    const again = await sync([back], { writer: ADMIN });
    expect(again.answers[0]).toMatchObject({ result: "refused", refused: ["deleted_at"] });
    expect((await rowOf("results", "1"))!["deleted_at"]).not.toBeNull();
  });

  it("that cannot be one is refused with a code, and the others go on", async () => {
    await add("todos", "1", "Milk");
    const wrong: unknown[] = [
      null,
      "x",
      { table: "todos" },
      { ...change("todos", "1", { title: "x" }), key: {} },
      { ...change("todos", "1", { title: "x" }), key: { id: null } },
      { ...change("todos", "1", { title: "x" }), key: { id: 1 } },
      { ...change("todos", "1", { title: "x" }), key: { id: "1", title: "Milk" } },
      { ...change("todos", "1", { title: "x" }), key: { id: "1\0" } },
      { ...change("todos", "1", { title: "x" }), added: "yes" },
      { ...change("todos", "1", {}) },
      ...[
        "id",
        "created_by",
        "user_id",
        "updated_at",
        "node_id",
        "_starkeep_field_hlcs",
        "_starkeep_waiting",
        "Title",
        "du e",
      ].map((name) => change("todos", "1", { title: "x", [name]: "anna" })),
      change("todos", "1", { title: 5 }),
      change("todos", "1", { title: null }),
      change("todos", "1", { title: "a\0b" }),
      change("todos", "1", { deleted_at: true }),
      // The field that a later version may declare comes first.
      change("todos", "1", { due: "2027-01-01", title: 5 }),
      change("todos", "1", { deleted_at: 7 }),
      ...[
        "",
        "now",
        "1",
        `${at()}:x`,
        at().toUpperCase(),
        `0${at()}`,
        at(now, "n".repeat(300)),
      ].map((when) => change("todos", "1", { title: "x" }, when)),
      { ...change("todos", "1", {}), fields: { title: { value: "x" } } },
      { ...change("todos", "1", {}), fields: { title: "x" } },
      // A new entry without a required field, which the database refuses.
      change("todos", "9", { done: true }, at(), true),
    ];
    const { answers } = await sync([...wrong, change("todos", "1", { done: true })]);
    expect(answers).toHaveLength(wrong.length + 1);
    for (const [i, answer] of answers.slice(0, -1).entries()) {
      expect(answer, JSON.stringify(wrong[i])?.slice(0, 200)).toMatchObject({
        result: "refused",
        code: "invalid",
      });
    }
    expect(answers.at(-1)).toMatchObject({ result: "kept" });
    expect(await rowOf("todos", "1")).toMatchObject({
      title: "Milk",
      done: true,
      created_by: "anna",
      user_id: SET,
    });
    expect(await rowOf("todos", "9")).toBeNull();
  });

  it("with a field that a later version may declare goes on waiting as a whole", async () => {
    await add("todos", "1", "Milk");
    const due = { title: "Bread", due: 5 };
    const { answers } = await sync([change("todos", "1", due), fresh("todos", "2", due)]);
    expect(answers).toEqual([
      { table: "todos", key: { id: "1" }, result: "later" },
      { table: "todos", key: { id: "2" }, result: "later" },
    ]);
    expect(await rowOf("todos", "1")).toMatchObject({ title: "Milk" });
    expect(await rowOf("todos", "2")).toBeNull();
    // A change that no version could take does not wait.
    const wrong = { ...change("todos", "1", due), fields: { due: { value: 5, at: "now" } } };
    for (const one of [wrong, change("todos", "1", { title: 5, due: 5 })]) {
      expect((await sync([one])).answers).toMatchObject([{ result: "refused", code: "invalid" }]);
    }
  });

  it("of an entry that the cloud lacks never brings the entry back", async () => {
    const { answers } = await sync([change("todos", "gone", { title: "x" })]);
    expect(answers[0]).toMatchObject({ result: "refused", code: "missing", entry: null });
    expect(await rowOf("todos", "gone")).toBeNull();
  });

  it("above the size of an entry is refused, also when two changes together are too large", async () => {
    const half = "x".repeat(SHARED_ENTRY_MAX_BYTES - 100);
    await add("todos", "1", half);
    const { answers } = await sync([
      change("todos", "1", { title: half + "y".repeat(200) }),
      fresh("todos", "2", { title: "x".repeat(SHARED_ENTRY_MAX_BYTES + 1) }),
      change("todos", "1", { title: half + "y".repeat(200), deleted_at: at() }),
    ]);
    expect(answers[0]).toMatchObject({ result: "refused", code: "entry-too-large" });
    expect(answers[1]).toMatchObject({ result: "refused", code: "entry-too-large", entry: null });
    // The deletion beside it lands.
    expect(answers[2]).toMatchObject({ result: "refused", refused: ["title"] });
    expect(await rowOf("todos", "1")).toMatchObject({ title: half });
    expect((await rowOf("todos", "1"))!["deleted_at"]).not.toBeNull();
    expect(await rowOf("todos", "2")).toBeNull();
  });

  it("beyond the hundredth of one request gets no answer", async () => {
    const many = Array.from({ length: 103 }, (_, i) => fresh("todos", `n${i}`, { title: "x" }));
    const { answers } = await sync(many);
    expect(answers).toHaveLength(100);
    expect(await rowOf("todos", "n99")).not.toBeNull();
    expect(await rowOf("todos", "n100")).toBeNull();
  });

  it("merges by field, and a repeated send changes nothing", async () => {
    await add("todos", "1", "Milk");
    const early = at(now);
    now += MINUTE;
    const late = change("todos", "1", { title: "Bread" });
    await sync([late], { writer: ANNA });
    now += 1000;
    const { answers } = await sync([change("todos", "1", { title: "Salt", done: true }, early)]);
    expect(answers[0]).toMatchObject({
      result: "kept",
      entry: { row: { title: "Bread", done: true } },
    });
    const first = await rowOf("todos", "1");
    now += 1000;
    const again = await sync([change("todos", "1", { title: "Salt", done: true }, early), late]);
    expect(again.answers.map((a) => a.result)).toEqual(["kept", "kept"]);
    expect(await rowOf("todos", "1")).toEqual(first);
    // The time of a delivery is the cloud's own.
    expect(first!["node_id"]).toBe("cloud-1");
  });

  it("that the cloud had taken is no refused one under a later rule or right", async () => {
    await add("todos", "1", "Milk");
    const rename = change("todos", "1", { title: "Bread" });
    await sync([rename]);
    const size = { size: { value: 3, at: at(now + 1000) } };
    const more = { ...rename, fields: { ...rename.fields, ...size } };
    const asks = async (writer: SharedEntryWriter, code: string) => {
      expect((await sync([rename], { writer })).answers[0]).toMatchObject({
        result: "kept",
        entry: { row: { title: "Bread" } },
      });
      expect((await sync([more], { writer })).answers[0]).toMatchObject({
        ...{ result: "refused", refused: ["size"], code },
        entry: { row: { title: "Bread", size: null } },
      });
    };
    await asks({ ...BEN, mayWrite: false }, "read-only");
    await registerSharedTables(pg, "app", [table("todos", "author", true)]);
    await asks(BEN, "not-author");
  });

  it("with a time too far ahead changes nothing and gets the cloud's time", async () => {
    await add("todos", "1", "Milk");
    await sync([change("todos", "1", { done: true }, at(now + 4 * MINUTE))]);
    const held = await rowOf("todos", "1");
    const wallOf = (row: typeof held) => deserializeHLC(String(row!["updated_at"])).wallTime;
    expect(wallOf(held)).toBeGreaterThan(now);
    for (const when of [at(now + 5 * MINUTE + 1), at(now, "computer", 0xf000)]) {
      const { answers } = await sync([
        change("todos", "1", { title: "Later" }, when),
        fresh("todos", "2", { title: "Later" }, when),
      ]);
      // The change of an entry comes after the entry, also when that one's clock ran ahead.
      expect(answers).toEqual([
        { table: "todos", key: { id: "1" }, result: "clock", now: wallOf(held) + 1 },
        { table: "todos", key: { id: "2" }, result: "clock", now },
      ]);
    }
    expect(await rowOf("todos", "1")).toMatchObject({ title: "Milk" });
    const { answers } = await sync([change("todos", "1", { title: "x" }, at(now + 5 * MINUTE))]);
    expect(answers[0]).toMatchObject({ result: "kept" });
  });

  it("goes on waiting while the database fails for it alone", async () => {
    await add("todos", "1", "Milk");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    before = (sql) => {
      if (/^update .*todos/i.test(sql)) throw new Error("the connection dropped");
    };
    const { answers } = await sync([
      change("todos", "1", { title: "Bread" }),
      fresh("todos", "2", { title: "Salt" }),
    ]);
    expect(answers[0]).toEqual({ table: "todos", key: { id: "1" }, result: "later" });
    expect(answers[1]).toMatchObject({ result: "kept" });
    quiet.mockRestore();
  });

  it("goes on waiting under a rule that the cloud does not know", async () => {
    await add("todos", "1", "Milk");
    await registerSharedTables(pg, "app", [table("todos", "app", true)]);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const { answers, news } = await sync([change("todos", "1", { title: "Bread" })]);
    expect(answers[0]).toMatchObject({ result: "later" });
    expect(news).toHaveLength(1);
    quiet.mockRestore();
  });

  it("meets another one at the same moment, and both fields stay", async () => {
    await add("todos", "1", "Milk");
    let tries = 0;
    before = async (sql) => {
      if (sql !== "COMMIT" || ++tries !== 1) return;
      await pg.exec("ROLLBACK");
      before = () => {};
      await pg.query(`UPDATE ${stored("todos")} SET done = true, updated_at = $1`, [
        at(now + 5, "cloud-2"),
      ]);
      throw Object.assign(new Error("change conflicts with another transaction"), {
        code: "OC000",
      });
    };
    const { answers } = await sync([change("todos", "1", { title: "Bread" }, at(now + 10))]);
    expect(answers[0]).toMatchObject({ entry: { row: { title: "Bread", done: true } } });
  });
});

describe("the news", () => {
  /** Every entry, from as many answers as it takes. */
  async function all(roomBytes = Infinity, first: unknown = null) {
    const ids: string[] = [];
    const sizes: number[] = [];
    let mark = first;
    for (let more = true; more; ) {
      const answer = await sync([], { mark, roomBytes });
      ids.push(...answer.news.map((e) => `${e.table} ${String(e.row["id"])}`));
      sizes.push(answer.news.length);
      ({ mark, more } = answer);
      expect(sizes.length).toBeLessThan(100);
    }
    return { ids, sizes, mark };
  }
  const fill = (name: string, count: number, title = "'x'") =>
    pg.exec(`INSERT INTO ${stored(name)} (user_id, id, title, updated_at, node_id, created_by)
      SELECT '${SET}', 'e' || i, ${title}, lpad(to_hex(${now - 100_000} + i), 12, '0') || ':0000:cloud-9',
        'cloud-9', 'anna' FROM generate_series(1, ${count}) i`);

  it("comes in parts, cut inside a table and between two, with nothing twice", async () => {
    await fill("results", 1000);
    await fill("todos", 1500);
    const { ids, sizes, mark } = await all();
    expect(sizes).toEqual([1000, 1000, 500]);
    expect(new Set(ids).size).toBe(2500);
    expect((await all(Infinity, mark)).ids).toEqual([]);
    await add("todos", "new", "Milk");
    expect((await all(Infinity, mark)).ids).toEqual(["todos new"]);
  });

  it("ends an answer at its room, and still sends one entry above it", async () => {
    await fill("todos", 30, "repeat('x', 16000)");
    const { ids, sizes } = await all(100_000);
    expect(ids).toHaveLength(30);
    expect(Math.max(...sizes)).toBe(6);
    expect((await all(10)).sizes).toEqual(Array.from({ length: 30 }, () => 1));
    const full = await sync([], { roomBytes: 0 });
    expect(full).toMatchObject({ news: [], more: true });
    // An answer holds at most 1 MB of news.
    await fill("results", 200, "repeat('x', 16000)");
    expect((await sync()).news.length).toBeLessThan(70);
  });

  it("leaves its room to the names, which come whole or not at all", async () => {
    await fill("todos", 2, "repeat('x', 5000)");
    const names = { users: [{ id: "anna", name: "A".repeat(1000) }], authors: [] };
    const asked: unknown[] = [];
    const ask = async (roomBytes: number, people: unknown = { ids: ["anna"] }) => {
      const answer = await answerSharedExchange(
        { sets: [{ id: SET, mark: null, changes: [] }], people },
        {
          appId: "app",
          setsOf: async () => [{ id: SET, writer: BEN }],
          client,
          clockOf: async () => clock,
          roomBytes,
          now: () => now,
          peopleOf: async (_sets, ids) => {
            asked.push(ids);
            return names;
          },
        },
      );
      return { ...answer, news: answer.sets[0]!.news };
    };
    expect(await ask(20_000)).toMatchObject({ news: [{}, {}], people: names });
    const small = await ask(11_000);
    expect(small.news).toHaveLength(2);
    expect(small).not.toHaveProperty("people");
    expect(asked).toEqual([["anna"], ["anna"]]);
    // Without any room, and without a question, nobody reads the names.
    expect(await ask(6_000)).not.toHaveProperty("people");
    expect(await ask(20_000, null)).not.toHaveProperty("people");
    expect(asked).toHaveLength(2);

    // The authors of the answer's entries join the question, up to 100 people in all.
    await add("todos", "extra", "Milk");
    const ids = Array.from({ length: 99 }, (_, n) => `p${n}`);
    await ask(20_000, { ids });
    expect(asked[2]).toHaveLength(100);
    const [author] = (asked[2] as string[]).slice(99);
    expect(ids).not.toContain(author);
    expect((await ask(20_000, { ids: [] })).news.map(({ row }) => row["created_by"])).toEqual(
      expect.arrayContaining(asked[3] as string[]),
    );
    expect(asked[3]).not.toEqual([]);
    await ask(20_000, { ids: [...ids, "p99", "p100"] });
    expect(asked[4]).toEqual([...ids, "p99"]);
  });

  it("says that more is to come when the judged changes leave no room for the rest", async () => {
    const adds = ["1", "2", "3"].map((id) => change("todos", id, { title: "Milk" }, at(), true));
    // The computer asks again for this word alone.
    expect(await sync(adds, { roomBytes: 10 })).toMatchObject({ answers: [{}], more: true });
    expect(await sync(adds)).toMatchObject({ answers: [{}, {}, {}], more: false });
  });

  it("loads few entries at once, because 500 large ones nearly fill the function's memory", async () => {
    await fill("todos", 1200, "repeat('x', 16000)");
    const loaded: number[] = [];
    const inner = client;
    client = {
      async query(text, values) {
        const result = await inner.query(text, values);
        loaded.push(result.rows.length);
        return result;
      },
      end: () => inner.end(),
    };
    const { news, more } = await sync();
    expect(more).toBe(true);
    expect(news.length).toBeGreaterThan(50);
    expect(Math.max(...loaded)).toBeLessThanOrEqual(101);
  });

  it("starts again with a mark about data that somebody deleted, in each table alone", async () => {
    await fill("results", 3);
    await fill("todos", 1500);
    const old = await all();
    expect(await sync([], { mark: old.mark })).toMatchObject({
      news: [],
      data: { results: "first", todos: "first" },
    });
    // The first IDs of an update name the same data.
    await registerSharedTables(pg, "app", [RESULTS, TODOS, NOTES], "first");
    expect((await sync([], { mark: old.mark })).news).toEqual([]);

    await registerSharedTables(pg, "app", [RESULTS, TODOS, NOTES], "second");
    const first = await sync([], { mark: old.mark });
    expect(first).toMatchObject({ data: { results: "second", todos: "second" }, more: true });
    const again = await all(Infinity, old.mark);
    expect(new Set(again.ids).size).toBe(1503);
    expect((await all(Infinity, again.mark)).ids).toEqual([]);
    // The mark of a cut answer says so for the table that has not begun yet.
    const cut = await sync([], { mark: old.mark, roomBytes: 10 });
    expect(cut.news).toHaveLength(1);
    expect((await all(Infinity, cut.mark)).ids).toHaveLength(1502);
  });

  it("holds deleted entries, and starts again with a mark that nobody made", async () => {
    await add("todos", "1", "Milk");
    await sync([change("todos", "1", { deleted_at: at() })]);
    for (const mark of [null, 5, "x", '{"v":9}']) {
      const { news } = await sync([], { mark });
      expect(news).toHaveLength(1);
      expect(news[0]!.row["deleted_at"]).not.toBeNull();
    }
  });

  it.each([
    ["integer", "1", "2"],
    ["bigint", "9007199254740990", "9007199254740991"],
    ["real", "0.1", "0.10000000000000002"],
    ["text", "'null'", "''"],
    ["timestamp", "'2026-01-01 00:00:00'", "'2026-01-01 00:00:00.001'"],
    ["boolean", "false", "true"],
  ] as const)("find each entry by a key of the type %s", async (type, one, other) => {
    const key = (name: string) => ({ name, type, primaryKey: true, notNull: true });
    const title = { name: "title", type: "text" } as const;
    const tables = [
      { name: "single", changeBy: "everyone", offline: true, columns: [key("a"), title] },
      { name: "pair", changeBy: "everyone", offline: true, columns: [key("a"), key("b"), title] },
    ];
    await pg.exec("DROP SCHEMA app_data CASCADE");
    await installSharedTables(pg, "app", tables);
    const rest = (n: number) => `'x${n}', '${at(now - 1000 + n, "cloud-9")}', 'cloud-9', 'anna'`;
    await pg.exec(`
      INSERT INTO ${stored("single")} (user_id, a, title, updated_at, node_id, created_by)
      VALUES ('${SET}', ${one}, ${rest(1)}), ('${SET}', ${other}, ${rest(2)});
      INSERT INTO ${stored("pair")} (user_id, a, b, title, updated_at, node_id, created_by)
      VALUES ('${SET}', ${one}, ${other}, ${rest(1)}), ('${SET}', ${other}, ${one}, ${rest(2)}),
        ('${SET}', ${other}, ${other}, ${rest(3)})`);
    const { news } = await sync();
    expect(news.map(({ table, row }) => [table, row["title"]])).toEqual([
      ...["x1", "x2"].map((text) => ["single", text]),
      ...["x1", "x2", "x3"].map((text) => ["pair", text]),
    ]);
  });

  it("come from one transaction, and nothing comes when its two reads differ", async () => {
    await fill("todos", 3);
    const sent: string[] = [];
    before = (sql) => void sent.push(sql);
    const first = await sync();
    expect(first.news).toHaveLength(3);
    const reads = sent.flatMap((sql, i) => (/^select .*_todos"/.test(sql) ? [i] : []));
    expect(reads).toHaveLength(2);
    expect(sent.slice(reads[0], reads[1]! + 1).some((sql) => /BEGIN|COMMIT/.test(sql))).toBe(false);

    // PGlite has one connection, so the change stands for a database that reads two moments.
    let read = 0;
    before = async (sql) => {
      if (!/^select .*_todos"/.test(sql) || (read += 1) !== 2) return;
      await pg.query(`UPDATE ${stored("todos")} SET updated_at = $1 WHERE id = 'e2'`, [at()]);
    };
    await expect(sync()).rejects.toThrow("in one transaction differ");
    before = () => {};
    expect((await sync()).news).toEqual(first.news);
  });

  it("fails as a whole when the database fails, and leaves no transaction open", async () => {
    before = (sql) => {
      if (/from "app_data"/.test(sql)) throw new Error("the connection dropped");
    };
    await expect(sync()).rejects.toThrow("the connection dropped");
    before = () => {};
    await expect(pg.query("SAVEPOINT open")).rejects.toThrow("transaction block");
  });
});

describe("several sets in one request", () => {
  const SECOND = "set-00000000-0000-4000-8000-000000000002";
  const FOREIGN = "set-00000000-0000-4000-8000-000000000003";
  const names = { users: [{ id: "anna", name: "Anna" }], authors: [] };
  let clocks: string[];
  beforeEach(() => void (clocks = []));
  const ask = (
    sets: readonly { id: string; changes?: readonly unknown[]; mark?: unknown }[],
    { roomBytes = Infinity, second = BEN, people = undefined as unknown } = {},
  ) =>
    answerSharedExchange(
      { sets: sets.map((set) => ({ mark: null, changes: [], ...set })), people },
      {
        appId: "app",
        setsOf: async () => [
          { id: SET, writer: BEN },
          { id: SECOND, writer: second },
        ],
        client,
        clockOf: async (id) => {
          clocks.push(id);
          return clock;
        },
        roomBytes,
        peopleOf: async () => names,
        now: () => now,
      },
    );
  const titles = async (id: string) => {
    const { rows } = await pg.query<{ title: string }>(
      `SELECT title FROM ${stored("todos")} WHERE user_id = $1 ORDER BY id`,
      [id],
    );
    return rows.map(({ title }) => title);
  };

  it("holds the same key in two sets apart, each with the person's right in it", async () => {
    await ask([
      {
        id: SET,
        changes: [fresh("results", "1", { title: "one" }), fresh("todos", "1", { title: "A" })],
      },
      { id: SECOND, changes: [fresh("todos", "1", { title: "B" })] },
    ]);
    expect([await titles(SET), await titles(SECOND)]).toEqual([["A"], ["B"]]);
    now += 1000;
    await pg.exec(`UPDATE ${stored("results")} SET created_by = 'anna'`);
    await ask([{ id: SECOND, changes: [fresh("results", "1", { title: "two" })] }]);
    await pg.exec(`UPDATE ${stored("results")} SET created_by = 'anna'`);
    now += 1000;
    const remove = change("results", "1", { deleted_at: at() });
    const answer = await ask(
      [
        { id: SET, changes: [remove] },
        { id: SECOND, changes: [remove] },
      ],
      { second: { ...BEN, mayDeleteAny: true } },
    );
    expect(answer.member).toEqual([
      { id: SET, kind: "everyone" },
      { id: SECOND, kind: "everyone", mayDeleteAny: true },
    ]);
    expect(answer.sets.map(({ id, answers }) => [id, answers[0]!.result])).toEqual([
      [SET, "refused"],
      [SECOND, "kept"],
    ]);
  });

  it("says nothing about a set that the person lacks, and changes nothing there", async () => {
    const answer = await ask([
      { id: FOREIGN, changes: [fresh("todos", "1", { title: "mine" })] },
      { id: SET },
    ]);
    expect(answer.sets.map(({ id }) => id)).toEqual([SET]);
    expect(JSON.stringify(answer)).not.toContain(FOREIGN);
    expect(await titles(FOREIGN)).toEqual([]);
    // A set of the person without its part is named, so its copy stays.
    expect(answer.member.map(({ id }) => id)).toEqual([SET, SECOND]);
  });

  it("shares one limit of changes, and the next request carries the others", async () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => fresh("todos", String(i), { title: "x" }));
    const answer = await ask([
      { id: SET, changes: many(70) },
      { id: SECOND, changes: many(70) },
    ]);
    expect(answer.sets.map(({ answers }) => answers.length)).toEqual([70, 30]);
  });

  it("shares one limit of news and one room, and every entry comes once", async () => {
    for (const id of [SET, SECOND]) {
      await pg.exec(`INSERT INTO ${stored("todos")} (user_id, id, title, updated_at, node_id, created_by)
        SELECT '${id}', 'e' || i, repeat('x', 1500), lpad(to_hex(${now - 100_000} + i), 12, '0') || ':0000:cloud-9',
          'cloud-9', 'anna' FROM generate_series(1, 700) i`);
    }
    const seen: string[] = [];
    const marks: Record<string, unknown> = { [SET]: null, [SECOND]: null };
    let rounds = 0;
    for (let more = true; more; rounds += 1) {
      const answer = await ask(
        [SET, SECOND].map((id) => ({ id, mark: marks[id] })),
        { people: { ids: [] } },
      );
      const news = answer.sets.flatMap((set) => set.news);
      expect(news.length).toBeLessThanOrEqual(1000);
      expect(JSON.stringify(news).length).toBeLessThan(1_100_000);
      for (const set of answer.sets) {
        marks[set.id] = set.mark;
        seen.push(...set.news.map((entry) => `${set.id} ${String(entry.row["id"])}`));
      }
      more = answer.sets.some((set) => set.more);
      // The names of both sets come once, with the last part.
      expect(answer.people).toEqual(more ? undefined : names);
      expect(rounds).toBeLessThan(20);
    }
    expect(seen).toHaveLength(1400);
    expect(new Set(seen).size).toBe(1400);
    expect(rounds).toBeGreaterThan(1);
  });

  it("sends an entry above the room alone, and never beside the news of another set", async () => {
    await ask([
      { id: SET, changes: [fresh("todos", "1", { title: "a".repeat(900) })] },
      { id: SECOND, changes: [fresh("todos", "1", { title: "b".repeat(900) })] },
    ]);
    const answer = await ask([{ id: SET }, { id: SECOND }], { roomBytes: 500 });
    expect(answer.sets.map(({ news, more }) => [news.length, more])).toEqual([
      [1, false],
      [0, true],
    ]);
  });

  it("reads the clock of a set for its changes alone", async () => {
    await ask([{ id: SET }, { id: SECOND }]);
    expect(clocks).toEqual([]);
    await ask([{ id: SET }, { id: SECOND, changes: [fresh("todos", "1", {})] }]);
    expect(clocks).toEqual([SECOND]);
  });
});
