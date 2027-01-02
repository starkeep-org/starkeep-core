/**
 * Random histories of tasks with numbers and of their comments, in one cloud and
 * in the browsers of three people (STA-679). The cloud and the copies run their
 * real code on PGlite and SQLite. The properties have the names of the model in
 * `specs/shared-copy/OneAction.tla`, and hold after each step:
 *
 * - PartsGoAlong: the cloud shows no comment of a deleted task.
 * - OneNumber: each task of the cloud has a number, and no two have the same. A
 *   task that arrives as deleted needs none.
 * - NumberStays: a task keeps its number for ever.
 * - HiddenWithTask: no copy shows a comment of a task that it holds as deleted.
 *
 * At the end all copies show what the cloud shows, and every change that the
 * cloud refused stands in the person's list (LatePartTold).
 */
import { DatabaseSync } from "node:sqlite";
import type { PGlite } from "@electric-sql/pglite";
import {
  createAppSpecificFactory,
  queryParamsFrom,
  sharedTableInfo,
  type DeclaredSharedTable,
} from "@starkeep/common-data-api";
import {
  EVERYONE_SET_ID,
  PARENT_DELETED,
  createHLCClock,
  type HLCClock,
  type SharedExchangeAnswer,
} from "@starkeep/protocol-primitives";
import { writerInGroup, type RawDatabase } from "@starkeep/storage-adapter";
import {
  LOCAL_MIGRATIONS,
  SqliteSharedEntryApplier,
  buildSharedRequest,
  createSharedCopyTables,
  getSharedNamespace,
  listSharedRefusals,
  migrateLocalStore,
  sharedCopyTableName,
  takeSharedAnswer,
  upsertAppSyncableNamespace,
  type SentSharedSets,
} from "@starkeep/storage-sqlite";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { DsqlSharedEntryApplier } from "../../src/app-syncable/apply-shared.js";
import { loadGroupNamespace, loadSharedNamespace } from "../../src/app-syncable/namespace.js";
import { answerSharedExchange } from "../../src/app-syncable/shared-exchange.js";
import type { DatabaseClient } from "../../src/types.js";
import { createDatabasePool } from "../pglite-pool.js";
import { guardedClient, installSharedTables } from "../shared-entries-cloud.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(releaseAll);
afterAll(closeAll);

const HISTORIES = Number(process.env["LINKED_HISTORIES"] ?? 60);
const STEPS = 30;
const APP = "app";
const GROUP = "set-00000000-0000-4000-8000-000000000001";
const PEOPLE = ["anna", "ben", "carla"] as const;
const TASKS = ["t1", "t2", "t3"] as const;
const COMMENTS = ["c1", "c2", "c3", "c4"] as const;
const SECOND = 1_000;

type Row = Record<string, unknown>;
type Where = "cloud" | "copy";
interface Flight {
  readonly sent: SentSharedSets;
  readonly answer: SharedExchangeAnswer;
}

const key = { name: "id", type: "text", primaryKey: true, notNull: true } as const;
const text = (name: string) => ({ name, type: "text" }) as const;
/** With `tasks: "author"`, the cloud refuses the deletion of another person's task. */
const tablesOf = (ofGroup: boolean, tasks: "author" | "everyone"): DeclaredSharedTable[] => {
  const all = { offline: true, ...(ofGroup ? { in: "groups" as const } : {}) };
  return [
    {
      ...all,
      name: "tasks",
      changeBy: tasks,
      numberedBy: "number",
      columns: [key, text("title"), { name: "number", type: "integer" }],
    },
    {
      ...all,
      name: "comments",
      changeBy: "everyone",
      belongsTo: [{ table: "tasks", field: "task_id" }],
      columns: [key, text("title"), text("task_id")],
    },
  ];
};

/** Numbers that a failure can repeat (mulberry32). */
function numbers(seed: number) {
  let a = seed;
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

class World {
  private now = 1_800_000_000_000;
  private readonly client: DatabaseClient;
  private readonly computers: RawDatabase[];
  private readonly clocks: HLCClock[];
  private readonly cloudClock: HLCClock;
  private readonly flights: (Flight | null)[] = [null, null, null];
  private readonly numberOf = new Map<unknown, unknown>();
  /** What happened, for the message of a failure. */
  readonly steps: string[] = [];
  /** The comments of each person that the cloud refused because of their task. */
  readonly refusedParts = PEOPLE.map(() => new Set<unknown>());

  constructor(
    private readonly pg: PGlite,
    private readonly ofGroup: boolean,
    tables: readonly DeclaredSharedTable[],
    private readonly pick: (below: number) => number,
  ) {
    this.client = guardedClient(pg);
    const clockOf = (nodeId: string, ahead: number) =>
      createHLCClock({ nodeId, wallClockFunction: () => this.now + ahead });
    this.cloudClock = clockOf("cloud", 0);
    this.clocks = PEOPLE.map((name) => clockOf(name, (pick(240) - 120) * SECOND));
    this.computers = PEOPLE.map(() => {
      const db = new DatabaseSync(":memory:") as unknown as RawDatabase;
      migrateLocalStore(db as never, { migrations: LOCAL_MIGRATIONS });
      createSharedCopyTables(db, APP, tables);
      upsertAppSyncableNamespace(db, APP, [], false, tables.map(sharedTableInfo));
      return db;
    });
  }

  private get setId() {
    return this.ofGroup ? GROUP : EVERYONE_SET_ID;
  }
  private stored(table: string) {
    return `app_data.${APP}___starkeep_${this.ofGroup ? "group" : "set"}_${table}`;
  }
  /** Carla owns the group, and may delete everything in both kinds. */
  private writer(who: number) {
    const personId = PEOPLE[who]!;
    if (this.ofGroup) return writerInGroup(personId, who === 2 ? "owner" : "write");
    return { personId, mayWrite: true, mayDeleteAny: who === 2 };
  }

  private async entries(who: number, where: Where) {
    if (where === "copy") {
      const db = this.computers[who]!;
      const clock = this.clocks[who]!;
      return createAppSpecificFactory({
        namespace: { get: (id) => getSharedNamespace(db, id), list: () => [] },
        applier: new SqliteSharedEntryApplier(db, this.setId, this.writer(who), clock),
        clock,
        userId: () => this.setId,
      })({ subjectType: "app", subjectId: APP })!;
    }
    const load = this.ofGroup ? loadGroupNamespace : loadSharedNamespace;
    const namespace = (await load(this.client, APP))!;
    const clock = this.cloudClock;
    return createAppSpecificFactory({
      namespace: { get: () => namespace, list: () => [namespace] },
      applier: new DsqlSharedEntryApplier(
        this.client,
        namespace,
        this.setId,
        this.writer(who),
        clock,
      ),
      clock,
      userId: () => this.setId,
    })({ subjectType: "app", subjectId: APP })!;
  }

  /** One random change of a person, in the browser's copy or straight in the cloud. */
  private async change(who: number, where: Where): Promise<void> {
    const entries = await this.entries(who, where);
    const title = `v${this.steps.length}`;
    const task_id = TASKS[this.pick(TASKS.length)]!;
    const comment = COMMENTS[this.pick(COMMENTS.length)]!;
    const [name, run] = [
      [`adds ${task_id}`, () => entries.insertRow("tasks", { id: task_id, title })],
      [`changes ${task_id}`, () => entries.updateRow("tasks", { id: task_id }, { title })],
      [`deletes ${task_id}`, () => entries.deleteRow("tasks", { id: task_id })],
      [
        `adds ${comment} to ${task_id}`,
        () => entries.insertRow("comments", { id: comment, title, task_id }),
      ],
      [`changes ${comment}`, () => entries.updateRow("comments", { id: comment }, { title })],
      [
        `moves ${comment} to ${task_id}`,
        () => entries.updateRow("comments", { id: comment }, { task_id }),
      ],
      [`deletes ${comment}`, () => entries.deleteRow("comments", { id: comment })],
    ][[0, 1, 2, 2, 3, 3, 3, 4, 5, 6][this.pick(10)]!] as [string, () => Promise<unknown>];
    const outcome = await run().then(
      () => "",
      (error: { code?: string; message: string }) => {
        if (error.code === undefined) throw error;
        return `: ${error.code}`;
      },
    );
    this.steps.push(`${PEOPLE[who]} ${name} in the ${where}${outcome}`);
  }

  private async send(who: number): Promise<void> {
    const person = { appId: APP, personId: PEOPLE[who]! };
    const { request, sent } = buildSharedRequest(this.computers[who]!, person)!;
    const can = (i: number) => (i === 2 ? "owner" : "write");
    const people = [0, 1].map((i) => ({ id: PEOPLE[i]!, can: "write" as const }));
    const group = { id: GROUP, can: can(who), owner: PEOPLE[2], people } as const;
    const everyone = { id: EVERYONE_SET_ID, writer: { ...this.writer(who), mayDeleteAny: false } };
    const answer = await answerSharedExchange(JSON.parse(JSON.stringify(request)), {
      appId: APP,
      setsOf: async () =>
        this.ofGroup
          ? [everyone, { id: GROUP, writer: this.writer(who), group }]
          : [{ id: EVERYONE_SET_ID, writer: this.writer(who) }],
      client: this.client,
      clockOf: async () => this.cloudClock,
      roomBytes: Infinity,
      now: () => this.now,
    });
    this.flights[who] = { sent, answer };
  }

  private take(who: number): { moved: boolean; more: boolean } {
    const { sent, answer } = this.flights[who]!;
    this.flights[who] = null;
    const person = { appId: APP, personId: PEOPLE[who]! };
    if ("error" in answer) throw new Error(answer.error);
    for (const part of answer.sets) {
      for (const one of part.answers) {
        if ("code" in one && one.code === PARENT_DELETED)
          this.refusedParts[who]!.add(one.key["id"]);
      }
    }
    return takeSharedAnswer(this.computers[who]!, person, sent, answer, this.clocks[who]!);
  }

  private async sync(who: number): Promise<boolean> {
    let moved = false;
    for (let round = 0; round < 5; round += 1) {
      await this.send(who);
      const taken = this.take(who);
      moved ||= taken.moved;
      if (!taken.more) break;
    }
    return moved;
  }

  async start(): Promise<void> {
    for (const who of PEOPLE.keys()) await this.sync(who);
  }

  async step(): Promise<void> {
    this.now += this.pick(60) * SECOND;
    const who = this.pick(PEOPLE.length);
    const kind = this.pick(10);
    if (kind < 5) await this.change(who, "copy");
    else if (kind < 7) await this.change(who, "cloud");
    else if (kind < 9) {
      await this.sync(who);
      this.steps.push(`${PEOPLE[who]} syncs`);
    } else if (this.flights[who]) {
      this.take(who);
      this.steps.push(`${PEOPLE[who]}'s answer arrives`);
    } else {
      // The next sync of the person stands for a lost answer.
      await this.send(who);
      this.steps.push(`${PEOPLE[who]}'s request arrives`);
    }
    await this.check();
  }

  private async inCloud(table: string): Promise<Row[]> {
    return (await this.pg.query<Row>(`SELECT * FROM ${this.stored(table)} ORDER BY id`)).rows;
  }
  private inCopy(who: number, table: string): Row[] {
    return this.computers[who]!.prepare(
      `SELECT * FROM "${sharedCopyTableName(APP, table)}" ORDER BY id`,
    ).all() as Row[];
  }
  /** What the app reads in the copy. */
  private async shown(who: number, table: string): Promise<Row[]> {
    const params = queryParamsFrom(new URLSearchParams("order=id.asc"));
    return (await (await this.entries(who, "copy")).query(table, params)).rows as Row[];
  }

  private async check(): Promise<void> {
    const [tasks, comments] = [await this.inCloud("tasks"), await this.inCloud("comments")];
    const deleted = (rows: readonly Row[]) =>
      rows.filter((row) => row["deleted_at"] !== null).map((row) => row["id"]);
    const visible = (rows: readonly Row[], gone: readonly unknown[]) =>
      rows
        .filter((row) => row["deleted_at"] === null && !gone.includes(row["task_id"]))
        .map((row) => row["id"]);

    expect(visible(comments, []), "PartsGoAlong").toEqual(visible(comments, deleted(tasks)));
    const unnumbered = tasks.filter((task) => task["number"] === null);
    expect(visible(unnumbered, []), "OneNumber").toEqual([]);
    const given = tasks.map((task) => task["number"]).filter((number) => number !== null);
    expect(new Set(given).size, "OneNumber").toBe(given.length);
    for (const { id, number } of tasks) {
      expect(number, "NumberStays").toBe(this.numberOf.get(id) ?? number);
      if (number !== null) this.numberOf.set(id, number);
    }
    for (const who of PEOPLE.keys()) {
      const gone = deleted(this.inCopy(who, "tasks"));
      const shown = (await this.shown(who, "comments")).map((row) => row["id"]);
      expect(shown, "HiddenWithTask").toEqual(visible(this.inCopy(who, "comments"), gone));
    }
  }

  /** Everybody syncs until nothing moves, and all see the same. */
  async settle(): Promise<void> {
    this.steps.push("everybody syncs");
    let moved = true;
    for (let round = 0; moved && round < 6; round += 1) {
      moved = false;
      for (const who of PEOPLE.keys()) moved = (await this.sync(who)) || moved;
      await this.check();
    }
    expect(moved, "the copies come to rest").toBe(false);
    const values = (rows: readonly Row[]) =>
      rows
        .filter((row) => (row["deleted_at"] ?? null) === null)
        .map(({ id, title, task_id, number }) => ({ id, title, task_id, number }));
    for (const table of ["tasks", "comments"]) {
      const cloud = values(await this.inCloud(table));
      for (const who of PEOPLE.keys()) {
        expect(values(await this.shown(who, table)), `${PEOPLE[who]}'s ${table}`).toEqual(cloud);
      }
    }
    for (const [who, personId] of PEOPLE.entries()) {
      const owner = { appId: APP, personId, setId: this.setId };
      const told = listSharedRefusals(this.computers[who]!, owner)
        .filter(({ code }) => code === PARENT_DELETED)
        .map((one) => one.key["id"]);
      expect(told, "LatePartTold").toEqual(expect.arrayContaining([...this.refusedParts[who]!]));
    }
  }
}

describe.each([
  ["all users", false],
  ["a group", true],
])("tasks with comments of %s", (_, ofGroup) => {
  it.each(["everyone", "author"] as const)(
    `end alike after ${HISTORIES} histories, and %s may delete a task`,
    async (changeBy) => {
      const pg = await takeDatabase();
      const tables = tablesOf(ofGroup, changeBy);
      await installSharedTables(pg, APP, tables);
      const prefix = `app_data.${APP}___starkeep_${ofGroup ? "group" : "set"}`;
      await pg.exec(
        `CREATE UNIQUE INDEX "tasks$number$number" ON ${prefix}_tasks (user_id, number)`,
      );
      let refusedParts = 0;
      for (let seed = 1; seed <= HISTORIES; seed += 1) {
        await pg.exec(
          `DELETE FROM ${prefix}_tasks; DELETE FROM ${prefix}_comments;
           DELETE FROM app_data.${APP}___starkeep_node_watermarks`,
        );
        const world = new World(pg, ofGroup, tables, numbers(seed));
        try {
          await world.start();
          for (let step = 0; step < STEPS; step += 1) await world.step();
          await world.settle();
        } catch (error) {
          const told = `History ${seed}:\n${world.steps.join("\n")}\n`;
          throw new Error(told + (error as Error).message, { cause: error });
        }
        refusedParts += world.refusedParts.reduce((sum, { size }) => sum + size, 0);
      }
      // The histories reach the case for which the list of refused changes exists.
      expect(refusedParts).toBeGreaterThan(0);
    },
    600_000,
  );
});
