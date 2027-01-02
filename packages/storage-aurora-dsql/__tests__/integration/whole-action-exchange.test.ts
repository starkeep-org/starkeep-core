/**
 * One change that finishes the whole action (STA-679), for the changes that a
 * browser's copy sends. The first part sends each case through an app's server and
 * through a sync, and both have to leave the same entries.
 */
import type { PGlite } from "@electric-sql/pglite";
import type { DeclaredSharedTable } from "@starkeep/common-data-api";
import {
  SHARED_EXCHANGE_MAX_NEWS,
  createHLCClock,
  serializeHLC,
  type HLCClock,
  type SharedChange,
} from "@starkeep/protocol-primitives";
import type { SharedEntryWriter } from "@starkeep/storage-adapter";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DsqlSharedEntryApplier } from "../../src/app-syncable/apply-shared.js";
import { loadGroupNamespace, loadSharedNamespace } from "../../src/app-syncable/namespace.js";
import { answerSharedExchange } from "../../src/app-syncable/shared-exchange.js";
import type { DatabaseClient } from "../../src/types.js";
import { createDatabasePool } from "../pglite-pool.js";
import { guardedClient, installSharedTables } from "../shared-entries-cloud.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const ANNA: SharedEntryWriter = { personId: "anna", mayWrite: true, mayDeleteAny: false };
const BEN: SharedEntryWriter = { personId: "ben", mayWrite: true, mayDeleteAny: false };
const READER: SharedEntryWriter = { personId: "ben", mayWrite: false, mayDeleteAny: false };
const KINDS = ["everyone", "groups"] as const;
type Kind = (typeof KINDS)[number];

const key = { name: "id", type: "text", primaryKey: true, notNull: true } as const;
const text = (name: string) => ({ name, type: "text" }) as const;
const tablesOf = (kind: Kind): DeclaredSharedTable[] => {
  const all = {
    changeBy: "everyone",
    offline: true,
    ...(kind === "groups" ? { in: "groups" as const } : {}),
  };
  const belongsTo = [{ table: "tasks", field: "task_id" }];
  return [
    {
      ...all,
      name: "tasks",
      numberedBy: "number",
      columns: [key, text("title"), { name: "number", type: "integer" }],
    },
    {
      ...all,
      name: "comments",
      changeBy: "author",
      belongsTo,
      columns: [key, text("title"), text("task_id")],
    },
    // Browsers keep no copy of this one.
    {
      ...all,
      name: "votes",
      offline: false,
      belongsTo,
      columns: [key, text("title"), text("task_id")],
    },
  ];
};

let kind: Kind;
let pg: PGlite;
let client: DatabaseClient;
let before: (sql: string) => Promise<void> | void;
let clock: HLCClock;
let now: number;

const setId = () =>
  kind === "groups" ? "set-00000000-0000-4000-8000-000000000001" : "set-everyone";
const stored = (name: string) =>
  `app_data.app___starkeep_${kind === "groups" ? "group" : "set"}_${name}`;

async function open(of: Kind): Promise<void> {
  kind = of;
  pg = await takeDatabase();
  now = 1_800_000_000_000;
  before = () => {};
  clock = createHLCClock({ nodeId: "cloud-1", wallClockFunction: () => now });
  await installSharedTables(pg, "app", tablesOf(kind));
  await pg.exec(
    `CREATE UNIQUE INDEX "tasks$number$number" ON ${stored("tasks")} (user_id, number)`,
  );
  client = guardedClient(pg, (sql) => before(sql));
}

type Op = "add" | "change" | "delete";
interface Write {
  readonly who: SharedEntryWriter;
  readonly op: Op;
  readonly table: string;
  readonly id: string;
  readonly values?: Record<string, unknown>;
}
const write = (
  who: SharedEntryWriter,
  op: Op,
  table: string,
  id: string,
  values: Record<string, unknown> = {},
): Write => ({ who, op, table, id, values });

/** The change as an app's server sends it. */
async function online({ who, op, table, id, values }: Write): Promise<string> {
  const namespace = (await (kind === "groups" ? loadGroupNamespace : loadSharedNamespace)(
    client,
    "app",
  ))!;
  return new DsqlSharedEntryApplier(client, namespace, setId(), who, clock)
    .apply({
      appId: "app",
      table,
      op: op === "add" ? "insert" : op === "change" ? "update" : "delete",
      timestamp: { wallTime: 1, counter: 0, nodeId: "ignored" },
      ...(op === "add"
        ? { row: { id, ...values, deleted_at: null } }
        : { where: { id }, ...(op === "change" ? { row: values } : {}) }),
    })
    .then(
      () => "kept",
      (error: { code?: string }) => String(error.code),
    );
}

const at = (ago = 0) => serializeHLC({ wallTime: now - ago, counter: 0, nodeId: "browser" });
const asChange = ({ op, table, id, values }: Write, when = at()): SharedChange => {
  const fields =
    op === "add"
      ? { ...values, deleted_at: null }
      : op === "delete"
        ? { deleted_at: when }
        : values!;
  return {
    table,
    key: { id },
    added: op === "add",
    fields: Object.fromEntries(Object.entries(fields).map(([f, v]) => [f, { value: v, at: when }])),
  };
};
async function sync(who: SharedEntryWriter, changes: SharedChange[], mark: string | null = null) {
  const id = setId();
  const group = { id, can: "write", owner: "olga", people: [] } as const;
  const { sets } = await answerSharedExchange(
    { sets: [{ id, mark, changes }] },
    {
      appId: "app",
      setsOf: async () => [{ id, writer: who, ...(kind === "groups" ? { group } : {}) }],
      client,
      clockOf: async () => clock,
      roomBytes: Infinity,
      now: () => now,
    },
  );
  expect(sets).toHaveLength(1);
  return sets[0]!;
}
/** The change as a browser's copy sends it. */
const offline = async (one: Write) => {
  const { answers } = await sync(one.who, [asChange(one)]);
  return answers[0]!.code ?? answers[0]!.result;
};

const rowsOf = async (name: string) =>
  (await pg.query<Record<string, unknown>>(`SELECT * FROM ${stored(name)} ORDER BY id`)).rows;
/** What people see of the cloud: no time and no device. */
const everything = async () => {
  const lines: string[] = [];
  for (const { name } of tablesOf(kind)) {
    for (const row of await rowsOf(name)) {
      const state = row["deleted_at"] === null ? "live" : "deleted";
      const { id, created_by: by, number = "-", task_id: task = "-", title } = row;
      lines.push(`${name} ${id} ${state} by ${by}, number ${number}, task ${task}, ${title}`);
    }
  }
  return lines;
};

const task = (id: string, who = ANNA) => write(who, "add", "tasks", id, { title: id });
const comment = (id: string, of: string, who = BEN) =>
  write(who, "add", "comments", id, { title: id, task_id: of });
const gone = (id: string, who = ANNA) => write(who, "delete", "tasks", id);
const TWO = [task("t1"), task("t2"), comment("c1", "t1"), comment("c2", "t2", ANNA)];
/** The steps, the answer to each and what people then see: each task with its number. */
const CASES: Record<string, readonly [steps: readonly Write[], answers: string, seen: string]> = {
  "a deletion with the comment of another person": [
    [...TWO, gone("t1", BEN)],
    "kept kept kept kept kept",
    "t2=2 c2",
  ],
  "a deletion with an entry of a table without a copy": [
    [...TWO, write(BEN, "add", "votes", "v1", { title: "v", task_id: "t1" }), gone("t1")],
    "kept kept kept kept kept kept",
    "t2=2 c2",
  ],
  "a new comment on a deleted task": [
    [...TWO, gone("t1"), comment("c3", "t1")],
    "kept kept kept kept kept parent-deleted",
    "t2=2 c2",
  ],
  "an earlier comment again": [
    [...TWO, gone("t1"), comment("c1", "t1")],
    "kept kept kept kept kept parent-deleted",
    "t2=2 c2",
  ],
  "a comment that moves to a deleted task": [
    [...TWO, gone("t2"), write(BEN, "change", "comments", "c1", { task_id: "t2" })],
    "kept kept kept kept kept parent-deleted",
    "t1=1 c1",
  ],
  "a comment before its task": [[comment("c1", "t1"), task("t1")], "kept kept", "t1=1 c1"],
  "a comment that names no task": [
    [write(BEN, "add", "comments", "c1", { title: "c" })],
    "kept",
    "c1",
  ],
  "a task that comes back": [
    [...TWO, gone("t1"), task("t1", BEN), comment("c3", "t1")],
    "kept kept kept kept kept kept kept",
    "t1=1 t2=2 c2 c3",
  ],
  "a deletion without the right": [
    [...TWO, gone("t1", READER)],
    "kept kept kept kept read-only",
    "t1=1 t2=2 c1 c2",
  ],
  "a deletion of a foreign comment": [
    [...TWO, write(ANNA, "delete", "comments", "c1")],
    "kept kept kept kept not-author",
    "t1=1 t2=2 c1 c2",
  ],
  "a number from the app": [
    [
      task("t1"),
      write(BEN, "add", "tasks", "t2", { title: "t", number: 9 }),
      write(ANNA, "change", "tasks", "t1", { title: "new", number: 7 }),
      write(ANNA, "change", "tasks", "t2", { number: 5 }),
    ],
    "kept kept kept kept",
    "t1=1 t2=2",
  ],
  "a number after a deletion": [
    [task("t1"), task("t2"), gone("t2"), task("t3"), task("t2")],
    "kept kept kept kept kept",
    "t1=1 t2=2 t3=3",
  ],
};

describe.each(KINDS)("the entries of %s", (of) => {
  it.each(Object.entries(CASES))(
    "end alike online and after a sync: %s",
    async (_name, [steps, answers, seen]) => {
      const ends: string[][] = [];
      for (const way of [online, offline]) {
        await open(of);
        const got: string[] = [];
        for (const step of steps) {
          now += 1000;
          got.push(await (step.table === "votes" ? online : way)(step));
        }
        expect(got.join(" ")).toBe(answers);
        ends.push(await everything());
      }
      expect(ends[1]).toEqual(ends[0]);
      const live = [
        ...(await rowsOf("tasks")),
        ...(await rowsOf("comments")),
        ...(await rowsOf("votes")),
      ]
        .filter((row) => row["deleted_at"] === null)
        .map(({ id, number }) => (number === undefined ? id : `${id}=${number}`));
      expect(live.join(" ")).toBe(seen);
    },
  );
});

describe("a sync", () => {
  beforeEach(() => open("groups"));

  it("refuses a comment that came too late, and brings no entry back (APP-DATA-1281)", async () => {
    for (const step of [...TWO, gone("t1")]) await online(step);
    const { answers } = await sync(BEN, [asChange(comment("c3", "t1"), at(5000))]);
    expect(answers).toEqual([
      {
        table: "comments",
        key: { id: "c3" },
        result: "refused",
        code: "parent-deleted",
        refused: ["title", "task_id", "deleted_at"],
        entry: null,
      },
    ]);
    expect((await rowsOf("comments")).map((row) => row["id"])).toEqual(["c1", "c2"]);
  });

  it("keeps a comment that arrives before its task (APP-DATA-1284)", async () => {
    const { answers } = await sync(BEN, [
      asChange(comment("c1", "t1"), at(2000)),
      asChange(task("t1", BEN), at(1000)),
    ]);
    expect(answers.map(({ result }) => result)).toEqual(["kept", "kept"]);
    expect(await everything()).toEqual([
      "tasks t1 live by ben, number 1, task -, t1",
      "comments c1 live by ben, number -, task t1, c1",
    ]);
  });

  it("answers a new task with its number (APP-DATA-1282)", async () => {
    const first = await sync(ANNA, [asChange(task("t1"))]);
    const second = await sync(BEN, [asChange(task("t2", BEN))]);
    expect(first.answers[0]!.entry!.row["number"]).toBe(1);
    expect(second.answers[0]!.entry!.row["number"]).toBe(2);
    // A lost answer: the browser sends the change again.
    const again = await sync(BEN, [asChange(task("t2", BEN))]);
    expect(again.answers[0]).toMatchObject({ result: "kept", entry: { row: { number: 2 } } });
  });

  it.each([
    ["the same right", ANNA],
    ["the right to read alone by now", { ...ANNA, mayWrite: false }],
  ])("counts a repeated deletion as kept, with %s", async (_right, later) => {
    for (const step of [...TWO, comment("c3", "t1")]) await online(step);
    now += 1000;
    const deletion = asChange(gone("t1"));
    expect((await sync(ANNA, [deletion])).answers[0]!.result).toBe("kept");
    const before = [await rowsOf("tasks"), await rowsOf("comments")];
    expect(before.map((rows) => rows.filter((row) => row["deleted_at"] !== null).length)).toEqual([
      1, 2,
    ]);

    // The answer got lost, so the browser sends the deletion again.
    now += 1000;
    const { answers } = await sync(later, [deletion]);
    expect(answers[0]).toMatchObject({ result: "kept", entry: { row: { id: "t1" } } });
    expect(answers[0]!.entry!.row["deleted_at"]).not.toBeNull();
    expect([await rowsOf("tasks"), await rowsOf("comments")]).toEqual(before);
  });

  it("leaves a task alone that came back before its deletion arrives again", async () => {
    for (const step of TWO) await online(step);
    now += 1000;
    const deletion = asChange(gone("t1"));
    await sync(ANNA, [deletion]);
    now += 1000;
    for (const step of [task("t1", BEN), comment("c3", "t1")]) await online(step);
    const before = await everything();
    expect((await sync(ANNA, [deletion])).answers[0]!.result).toBe("kept");
    expect(await everything()).toEqual(before);
    expect(before).toContain("comments c3 live by ben, number -, task t1, c3");
  });

  it("deletes the comments of a task that arrives already deleted", async () => {
    const both = asChange(task("t1", BEN));
    const deleted = { ...both.fields, deleted_at: { value: at(), at: at() } };
    await sync(BEN, [asChange(comment("c1", "t1"), at(3000))]);
    const { answers } = await sync(BEN, [{ ...both, fields: deleted }]);
    expect(answers[0]).toMatchObject({ result: "kept" });
    expect((await rowsOf("comments"))[0]!["deleted_at"]).not.toBeNull();
    expect((await rowsOf("tasks"))[0]!["number"]).toBeNull();
  });

  it("brings each of 1,200 deleted comments, over the cuts of the news", async () => {
    await online(task("t1"));
    await pg.query(
      `INSERT INTO ${stored("comments")}
         (user_id, id, task_id, title, updated_at, node_id, created_by)
       SELECT $1, 'c' || i, 't1', 'x', $2 || lpad(to_hex(i), 4, '0') || ':old', 'old', 'anna'
       FROM generate_series(1, 1200) i`,
      [setId(), at(5000).slice(0, 13)],
    );
    /** What a copy holds after it has asked until nothing is left. */
    const loads = async (mark: string | null, changes: SharedChange[] = []) => {
      const held = new Map<string, unknown>();
      let rounds = 0;
      for (let more = true; more; rounds += 1) {
        const part = await sync(BEN, rounds === 0 ? changes : [], mark);
        for (const { table, row } of part.news) {
          if (table === "comments") held.set(String(row["id"]), row["deleted_at"]);
        }
        ({ mark, more } = part);
      }
      return { held, mark, rounds };
    };
    const first = await loads(null);
    expect([...first.held.values()].filter((deleted) => deleted === null)).toHaveLength(1200);
    now += 1000;
    const after = await loads(first.mark, [asChange(gone("t1", BEN))]);
    expect(after.rounds).toBeGreaterThan(1200 / SHARED_EXCHANGE_MAX_NEWS);
    expect([...after.held.values()].filter((deleted) => deleted !== null)).toHaveLength(1200);
  });

  it("keeps a task waiting when the unique index refuses each number", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    before = (sql) => {
      if (!sql.startsWith("insert into") || !sql.includes("_group_tasks")) return;
      throw Object.assign(new Error("duplicate key"), {
        code: "23505",
        constraint: "tasks$number$number",
      });
    };
    const { answers } = await sync(ANNA, [asChange(task("t1"))]);
    expect(answers[0]).toMatchObject({ result: "later" });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  }, 20_000);
});
