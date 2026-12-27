/**
 * Random histories of an app's rows while the app gains the field `due`, on
 * computers with real SQLite stores and the cloud's store on Postgres. Each
 * place updates at a moment of its own, the cloud also between two statements
 * of an exchange. Places step back to the older version and forward again, a
 * new computer joins, and members set, empty, delete and restore meanwhile.
 *
 * Once every place has the new version, every place ends with the latest write
 * of each field, and one more sync sends nothing. A history's number is its
 * seed, and a failure names it. Told stories come first.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { DatabaseSync } from "node:sqlite";
import { createHLCClock, type HLCClock } from "@starkeep/protocol-primitives";
import {
  MockDatabaseAdapter,
  MockObjectStorageAdapter,
  arrivingRowOf,
  mergeAppRows,
  storedVersionOf,
} from "@starkeep/storage-adapter";
import {
  createInProcessSyncTransport,
  createSyncEngine,
  type AppSyncableApplier,
} from "@starkeep/sync-engine";
import { createAppSpecificFactory } from "../../../common-data-api/src/index.js";
import {
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  appSyncableTableName,
  initializeLocalSchema,
  registerAppSyncableNamespace,
} from "../../../storage-sqlite/src/index.js";
import { createMemorySyncStateStore } from "../../../sync-engine/__tests__/sync-test-harness/memory-sync-state.js";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import { DsqlAppSyncableNamespaceStore } from "../../src/app-syncable/namespace.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { APP, TABLE, TASKS, V1, V2, createTodoCloud } from "../later-fields-cloud.js";

const STEPS = 45;
type Row = Record<string, unknown>;
type Version = 1 | 2;
const COLUMNS = { 1: V1, 2: V2 };

const pg = new PGlite();
afterAll(() => pg.close());

/** A small generator with a seed (mulberry32), so that a history can run again. */
function randomFrom(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return {
    below,
    chance: (p: number) => next() < p,
    pick: <T>(of: readonly T[]) => of[below(of.length)]!,
  };
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const viewOver = (namespace: unknown, applier: unknown, clock: HLCClock) =>
  createAppSpecificFactory({
    namespace: namespace as never,
    applier: applier as never,
    fileStorage: {} as never,
    clock,
    userId: () => "u",
  })({ subjectType: "app", subjectId: APP } as never)!;
type View = ReturnType<typeof viewOver>;

/** A row without its hidden columns. SQLite has 0 and 1 for a boolean, and an older place has no due date. */
const inOneForm = (row: Row): Row => ({
  id: row["id"],
  title: row["title"],
  done: row["done"] == null ? null : Boolean(row["done"]),
  due: row["due"] ?? null,
  deleted_at: row["deleted_at"],
  updated_at: row["updated_at"],
});

/**
 * Store a peer's rows as the platform before later fields did, in a table
 * without the field `due`. A merge dropped the value and kept its time. A row
 * that came whole named a missing column, so the database refused it.
 */
function asOlderPlatform(applier: AppSyncableApplier, rows: () => Promise<Row[]>): void {
  const apply = applier.apply.bind(applier);
  applier.apply = async (entry, conditions, merge) => {
    if (!merge || !entry.row || !("due" in entry.row)) return apply(entry, conditions, merge);
    const { due: _, ...row } = entry.row;
    const known = { ...entry, row };
    const held = (await rows()).find((r) => r["id"] === row["id"]);
    const outcome =
      held &&
      mergeAppRows(storedVersionOf(held), arrivingRowOf(known, ["id"])!.version, {
        info: { pkColumns: ["id"], columns: V1 },
        clock: createHLCClock({ nodeId: "nobody" }),
        table: TABLE,
      }).outcome;
    if (!outcome || outcome === "take") throw new Error("no such column: due");
    return apply(known, conditions, merge);
  };
}

interface Options {
  /** Whether the cloud, the computers or anybody updates first. */
  order: "cloud first" | "computers first" | "any order";
  stepsBack: boolean;
  newComputer: boolean;
  /** The places that run the platform before later fields until their first update. */
  older?: "the cloud" | "every place";
  /** The cloud got the app in version 2, so its column `due` is no later one. */
  newCloud?: boolean;
}

/** A cloud whose todo app has version 1, and computers beside it. `random` decides what goes wrong. */
async function createWorld(
  { below, chance }: ReturnType<typeof randomFrom>,
  { older, newCloud = false }: Pick<Options, "older" | "newCloud"> = {},
) {
  let now = 1_700_000_000_000;
  await pg.exec("DROP SCHEMA IF EXISTS app_data CASCADE; DROP SCHEMA IF EXISTS platform CASCADE;");
  const cloud = await createTodoCloud(pg, newCloud ? V2 : V1);
  const cloudClock = createHLCClock({ nodeId: "cloud", wallClockFunction: () => now });
  const files = new MockObjectStorageAdapter();
  const records = new MockDatabaseAdapter();
  let cloudVersion: Version = newCloud ? 2 : 1;
  let olderCloud = older !== undefined && !newCloud;
  /** The statements of the cloud's update that have not run. */
  let pending: (() => Promise<unknown>)[] = [];
  const log: string[] = [];

  const updateCloud = (to: Version) => {
    cloudVersion = to;
    olderCloud = false;
    pending = cloud.update(COLUMNS[to]);
    log.push(`the cloud goes to v${to}`);
  };
  const finishCloud = async () => {
    for (const step of pending.splice(0)) await step();
  };

  /** One request of the cloud data server, with the registry as it is now. */
  const request = async (
    atStatement: (inTransaction: boolean) => Promise<void> = async () => {},
  ) => {
    let inTransaction = false;
    const client = guardNodeWatermarks({
      async query(text: string, values?: unknown[]) {
        await atStatement(inTransaction);
        const { rows } = await pg.query<Row>(text, values, { parsers: PG_RAW_PARSERS });
        if (text === "BEGIN") inTransaction = true;
        if (text === "COMMIT" || text === "ROLLBACK") inTransaction = false;
        return { rows };
      },
      async end() {},
    });
    const namespaces = new DsqlAppSyncableNamespaceStore(client);
    await namespaces.load();
    const applier = new DsqlAppSyncableApplier(client, namespaces, "u");
    if (olderCloud) asOlderPlatform(applier, cloudRows);
    return { namespaces, applier, view: viewOver(namespaces, applier, cloudClock) };
  };
  const cloudRows = async (): Promise<Row[]> =>
    (await pg.query<Row>(`SELECT * FROM ${TASKS} ORDER BY id`, [], { parsers: PG_RAW_PARSERS }))
      .rows;

  const createComputer = (name: string, version: Version, page = 1 + below(5)) => {
    const db = new DatabaseSync(":memory:");
    initializeLocalSchema(db);
    const namespaces = new SqliteAppSyncableNamespaceStore(db);
    let applier = new SqliteAppSyncableApplier(db, namespaces);
    const skew = chance(0.3) ? below(100_000) - 50_000 : 0;
    const clock = createHLCClock({ nodeId: name, wallClockFunction: () => now + skew });
    const syncState = createMemorySyncStateStore();
    const computer = {
      name,
      version,
      syncState,
      moved: 0,
      view: undefined as unknown as View,
      rows: async (): Promise<Row[]> =>
        db
          .prepare(`SELECT * FROM ${appSyncableTableName(APP, TABLE)} ORDER BY id`)
          .all()
          .map((row) => ({ ...row })),
      update: (to: Version) => {
        computer.version = to;
        applier = new SqliteAppSyncableApplier(db, namespaces);
        registerAppSyncableNamespace(db, APP, {
          tables: [{ name: TABLE, columns: COLUMNS[to] }],
        } as never);
        computer.view = viewOver(namespaces, applier, clock);
        log.push(`${name} goes to v${to}`);
      },
      /**
       * `midway` runs the next statement of the cloud's update between two of the
       * exchange. `between` runs before each exchange of the sync.
       */
      sync: async (midway = false, between: () => Promise<unknown> = async () => {}) =>
        engineOf(midway, between).sync(),
    };
    const engineOf = (midway: boolean, between: () => Promise<unknown>) =>
      createSyncEngine({
        localDatabaseAdapter: new MockDatabaseAdapter(),
        localObjectStorage: new MockObjectStorageAdapter(),
        remoteObjectStorage: files,
        clock,
        syncState,
        syncCommonRecords: false,
        appSyncableSource: { namespaces, applier },
        maxItems: page,
        transport: {
          async exchange(sent) {
            await between();
            const container = await request(async (inTransaction) => {
              if (midway && !inTransaction && chance(0.4)) await pending.shift()?.();
            });
            const responder = createInProcessSyncTransport({
              databaseAdapter: records,
              clock: cloudClock,
              objectStorage: files,
              syncCommonRecords: false,
              appSyncableSource: container,
            });
            const response = json(await responder.exchange(json(sent)));
            computer.moved += (sent.appSyncableRows ?? []).length + response.appSyncableRows.length;
            if (midway && chance(0.2)) throw new Error("the answer got lost");
            return response;
          },
        },
      });
    computer.update(version);
    if (older === "every place" && version === 1) {
      asOlderPlatform(applier as AppSyncableApplier, computer.rows);
    }
    return computer;
  };
  return {
    log,
    cloudRows,
    createComputer,
    request,
    updateCloud,
    finishCloud,
    cloudVersion: () => cloudVersion,
    cloudUpdates: () => pending.length > 0,
    now: () => now,
    pass: (ms: number) => void (now += ms),
  };
}

async function runHistory(seed: number, options: Options) {
  const { order, stepsBack, newComputer } = options;
  const random = randomFrom(seed);
  const { below, chance, pick } = random;
  const world = await createWorld(random, options);
  const { log, cloudRows, createComputer, request, updateCloud, finishCloud } = world;
  const computers = ["ada", "ben", "cem"].map((name) => createComputer(name, 1));

  /** The latest write of each field, by row. */
  const latest = new Map<string, Record<string, { at: string; value: unknown }>>();
  const write = async (
    who: string,
    version: Version,
    view: View,
    rows: () => Promise<Row[]>,
  ): Promise<void> => {
    const id = pick(["1", "2", "3"]);
    const stored = async () => (await rows()).find((row) => row["id"] === id);
    const before = await stored();
    const kind = pick(["post", "patch", "patch", "patch", "remove"] as const);
    const all: Row = {
      title: chance(0.2) ? null : `title ${below(1000)}`,
      done: chance(0.5),
      due: chance(0.3) ? null : new Date(world.now() + below(1000) * 86_400_000).toISOString(),
    };
    const fields = version === 2 ? ["title", "done", "due"] : ["title", "done"];
    const some = fields.filter(() => chance(0.5));
    const names = some.length > 0 ? some : [pick(fields)];
    const row = Object.fromEntries(names.map((name) => [name, all[name]]));
    if (kind === "post") await view.insertRow(TABLE, { id, ...row });
    else if (kind === "patch") await view.updateRow(TABLE, { id }, row);
    else await view.deleteRow(TABLE, { id });
    const after = await stored();
    if (!after || after["updated_at"] === before?.["updated_at"]) return;
    log.push(`${who} ${kind} ${id} ${kind === "remove" ? "" : JSON.stringify(row)}`);
    const starts = !before || before["deleted_at"] !== null;
    const written = kind === "remove" ? [] : names;
    if (kind === "remove" || starts) written.push("deleted_at");
    const at = String(after["updated_at"]);
    const known = latest.get(id) ?? {};
    for (const name of written) {
      if (!known[name] || known[name].at < at) known[name] = { at, value: inOneForm(after)[name] };
    }
    latest.set(id, known);
  };

  const updateOne = () => {
    const old = computers.filter((c) => c.version === 1);
    const cloudMay =
      world.cloudVersion() === 1 &&
      !world.cloudUpdates() &&
      (order !== "computers first" || old.length === 0);
    const computerMay = old.length > 0 && (order !== "cloud first" || world.cloudVersion() === 2);
    if (cloudMay && (!computerMay || chance(0.4))) updateCloud(2);
    else if (computerMay) pick(old).update(2);
  };
  for (let step = 0; step < STEPS; step += 1) {
    world.pass(below(4000));
    const what = below(100);
    if (what < 8 && step > 4) updateOne();
    else if (what < 11 && stepsBack) {
      if (world.cloudVersion() === 2 && !world.cloudUpdates() && chance(0.4)) updateCloud(1);
      else pick(computers).update(1);
    } else if (what < 14 && newComputer && computers.length < 4 && step > 10) {
      computers.push(createComputer("new", 2));
    } else if (what < 20 && !world.cloudUpdates()) {
      await write("the cloud", world.cloudVersion(), (await request()).view, cloudRows);
    } else if (what < 58) {
      const { name, version, view, rows } = pick(computers);
      await write(name, version, view, rows);
    } else {
      const computer = pick(computers);
      log.push(`${computer.name} syncs${world.cloudUpdates() ? " during the cloud's update" : ""}`);
      // Another computer can reach the cloud between two exchanges of one sync.
      const other = pick(computers);
      const between = async () => {
        if (other === computer || !chance(0.4)) return;
        if (chance(0.7)) await write(other.name, other.version, other.view, other.rows);
        await other.sync().catch(() => {});
      };
      await computer.sync(true, between).catch(() => {});
    }
    if (chance(0.3)) await finishCloud();
  }

  await finishCloud();
  if (world.cloudVersion() === 1) updateCloud(2);
  await finishCloud();
  for (const computer of computers) if (computer.version === 1) computer.update(2);
  for (let round = 0; round < 6; round += 1) {
    for (const computer of computers) {
      world.pass(10);
      await computer.sync();
    }
  }
  const where = (name: string) => `seed ${seed}, ${name}: ${log.join("; ")}`;
  for (const computer of computers) computer.moved = 0;
  for (const computer of computers) await computer.sync();
  const kept = (await cloudRows()).map(inOneForm);
  for (const { name, moved, rows } of computers) {
    expect(moved, where(`one more sync of ${name}`)).toBe(0);
    expect((await rows()).map(inOneForm), where(name)).toEqual(kept);
  }
  for (const [id, fields] of latest) {
    const row = kept.find((r) => r["id"] === id);
    for (const [field, { value }] of Object.entries(fields)) {
      expect(row?.[field], where(`${field} of ${id}`)).toEqual(value);
    }
  }
}

describe("two computers and the cloud", () => {
  const DUE = "2026-12-31T00:00:00.000Z";
  type Computer = ReturnType<Awaited<ReturnType<typeof createWorld>>["createComputer"]>;
  const tasks = async ({ rows }: Computer) =>
    (await rows()).map(inOneForm).map(({ title, due }) => [title, due]);
  const start = async (
    sam: Version,
    kim: Version,
    options: Pick<Options, "older" | "newCloud"> = {},
  ) => {
    const calm = { ...randomFrom(1), chance: () => false };
    const world = await createWorld(calm, options);
    return {
      ...world,
      sam: world.createComputer("sam", sam, 500),
      kim: world.createComputer("kim", kim, 500),
      update: async () => {
        world.updateCloud(2);
        await world.finishCloud();
      },
    };
  };

  it("[SYNC-745] shows a task with a due date on the older computer after its update, and every other task at once", async () => {
    const { sam, kim, update } = await start(1, 1);
    await update();
    sam.update(2);
    await sam.view.insertRow(TABLE, { id: "2", title: "Call Alex", due: DUE });
    await sam.view.insertRow(TABLE, { id: "1", title: "Buy milk" });
    await sam.sync();
    expect((await kim.sync()).complete).toBe(false);
    expect(await tasks(kim)).toEqual([["Buy milk", null]]);
    kim.update(2);
    await kim.sync();
    expect(await tasks(kim)).toEqual([
      ["Buy milk", null],
      ["Call Alex", DUE],
    ]);
  });

  it("[SYNC-746] keeps a due date when an older computer changes the same task later", async () => {
    const { sam, kim, update, pass, cloudRows } = await start(1, 1);
    await sam.view.insertRow(TABLE, { id: "1", title: "Buy milk" });
    await sam.sync();
    await update();
    kim.update(2);
    await kim.sync();
    await kim.view.updateRow(TABLE, { id: "1" }, { due: DUE });
    pass(60_000);
    await sam.view.updateRow(TABLE, { id: "1" }, { title: "Buy oat milk" });
    sam.update(2);
    for (const computer of [sam, kim, sam]) await computer.sync();
    for (const computer of [sam, kim]) {
      expect(await tasks(computer)).toEqual([["Buy oat milk", DUE]]);
    }
    expect((await cloudRows()).map(inOneForm)).toMatchObject([{ title: "Buy oat milk", due: DUE }]);
  });

  it("brings the version that won over an older computer's push after its update", async () => {
    const { sam, kim, update, pass, now } = await start(1, 1);
    await update();
    sam.update(2);
    await sam.view.insertRow(TABLE, { id: "1", title: "Call Alex" });
    for (const computer of [sam, kim]) await computer.sync();
    pass(1000);
    await kim.view.updateRow(TABLE, { id: "1" }, { title: "Call Alexa" });
    pass(1000);
    await sam.view.updateRow(TABLE, { id: "1" }, { title: "Call Alex today", due: DUE });
    await sam.sync();
    // Kim's position lies above Sam's change, so only the answer to a push brings it.
    await kim.syncState.setWatermarks({ sam: { wallTime: now(), counter: 9, nodeId: "sam" } });
    const answers = vi.spyOn(DsqlAppSyncableApplier.prototype, "readRows");
    await kim.sync();
    expect(answers).toHaveBeenCalled();
    expect(await tasks(kim)).toEqual([["Call Alexa", null]]);
    kim.update(2);
    await kim.sync();
    expect(await tasks(kim)).toEqual([["Call Alex today", DUE]]);
    answers.mockRestore();
  });

  it("[SYNC-758] keeps a deleted task with a due date on the older computer until its update", async () => {
    const { sam, kim, update, pass } = await start(1, 1);
    await update();
    sam.update(2);
    await sam.view.insertRow(TABLE, { id: "1", title: "Buy milk" });
    await sam.view.insertRow(TABLE, { id: "2", title: "Call Alex" });
    for (const computer of [sam, kim]) await computer.sync();
    const shown = async () =>
      (await kim.rows()).filter((row) => row["deleted_at"] === null).map((row) => row["title"]);
    pass(1000);
    await sam.view.updateRow(TABLE, { id: "2" }, { due: DUE });
    await sam.view.deleteRow(TABLE, { id: "2" });
    await sam.view.deleteRow(TABLE, { id: "1" });
    for (const computer of [sam, kim]) await computer.sync();
    expect(await shown()).toEqual(["Call Alex"]);
    kim.update(2);
    await kim.sync();
    expect(await shown()).toEqual([]);
  });

  it("[APP-LIFE-757] brings every task to a new computer while the app keeps its unused field", async () => {
    const { sam, update, createComputer } = await start(2, 1);
    await update();
    await sam.view.insertRow(TABLE, { id: "1", title: "Buy milk", due: DUE });
    await sam.view.insertRow(TABLE, { id: "2", title: "Call Alex" });
    await sam.sync();
    const fresh = createComputer("new", 2, 500);
    expect((await fresh.sync()).complete).toBe(true);
    expect(await tasks(fresh)).toEqual([
      ["Buy milk", DUE],
      ["Call Alex", null],
    ]);
  });

  it("[SYNC-747] brings a newer computer's task to the cloud after the cloud's update", async () => {
    const { sam, update, cloudRows } = await start(2, 1);
    await sam.view.insertRow(TABLE, { id: "1", title: "Buy milk" });
    await sam.view.insertRow(TABLE, { id: "2", title: "Call Alex", due: DUE });
    await sam.sync();
    expect((await cloudRows()).map((row) => row["title"])).toEqual(["Buy milk"]);
    await update();
    await sam.sync();
    expect((await cloudRows()).map(inOneForm)).toMatchObject([
      { title: "Buy milk", due: null },
      { title: "Call Alex", due: DUE },
    ]);
  });

  it("keeps a due date that the cloud's older platform dropped in a merge", async () => {
    const { sam, kim, update, pass, cloudRows } = await start(1, 2, { older: "the cloud" });
    await sam.view.insertRow(TABLE, { id: "1", title: "Buy milk" });
    for (const computer of [sam, kim]) await computer.sync();
    pass(1000);
    await kim.view.updateRow(TABLE, { id: "1" }, { done: true });
    await kim.view.updateRow(TABLE, { id: "1" }, { due: DUE });
    pass(1000);
    await sam.view.updateRow(TABLE, { id: "1" }, { title: "Buy oat milk" });
    // Sam's change reaches the cloud between Kim's question and Kim's change.
    let exchanges = 0;
    await kim.sync(false, async () => {
      if ((exchanges += 1) === 2) await sam.sync();
    });
    expect((await cloudRows())[0]).toMatchObject({ title: "Buy oat milk", done: true });
    await update();
    pass(1000);
    for (const title of ["Buy soy milk", "Buy rice milk"]) {
      await sam.view.updateRow(TABLE, { id: "1" }, { title });
      for (const computer of [sam, kim]) await computer.sync();
    }
    expect(await tasks(kim)).toEqual([["Buy rice milk", DUE]]);
    expect((await cloudRows()).map(inOneForm)).toMatchObject([
      { title: "Buy rice milk", due: DUE },
    ]);
  });

  it("keeps a due date that a computer's older platform dropped before the update", async () => {
    const { sam, kim, pass, cloudRows } = await start(1, 2, {
      older: "every place",
      newCloud: true,
    });
    await sam.view.insertRow(TABLE, { id: "1", title: "Buy milk" });
    for (const computer of [sam, kim]) await computer.sync();
    pass(1000);
    await kim.view.updateRow(TABLE, { id: "1" }, { done: true });
    await kim.view.updateRow(TABLE, { id: "1" }, { due: DUE });
    await kim.sync();
    await sam.view.updateRow(TABLE, { id: "1" }, { title: "Buy oat milk" });
    // Kim's change reaches Sam's computer, and Sam's own one waits for a connection.
    let exchanges = 0;
    const offline = sam.sync(false, async () => {
      if ((exchanges += 1) === 2) throw new Error("no connection");
    });
    await offline.catch(() => {});
    expect((await sam.rows())[0]).toMatchObject({ title: "Buy oat milk", done: 1 });
    sam.update(2);
    pass(1000);
    for (const computer of [sam, kim, sam]) await computer.sync();
    for (const computer of [sam, kim]) {
      expect(await tasks(computer)).toEqual([["Buy oat milk", DUE]]);
    }
    expect((await cloudRows()).map(inOneForm)).toMatchObject([{ title: "Buy oat milk", due: DUE }]);
  });

  it("brings a due date in the form that the app wrote through a cloud that went back", async () => {
    const { sam, kim, update, updateCloud, finishCloud } = await start(2, 2);
    await update();
    updateCloud(1);
    await finishCloud();
    await sam.view.insertRow(TABLE, { id: "1", title: "Call Alex", due: DUE });
    for (const computer of [sam, kim]) await computer.sync();
    expect((await kim.rows()).map((row) => row["due"])).toEqual([DUE]);
  });
});

const orders = ["cloud first", "computers first", "any order"] as const;
const seedsOf = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

it.each(
  orders.flatMap((order): Options[] => [
    { order, stepsBack: false, newComputer: false },
    { order, stepsBack: true, newComputer: true },
    { order, stepsBack: true, newComputer: true, older: "the cloud" },
    { order, stepsBack: true, newComputer: true, older: "every place" },
    { order, stepsBack: true, newComputer: true, older: "every place", newCloud: true },
  ]),
)(
  "[SYNC-746] every place ends with the latest write of each field: $order, steps back: $stepsBack, a new computer: $newComputer, an older platform in: $older, a new cloud: $newCloud",
  async (options) => {
    const failed: string[] = [];
    for (const seed of seedsOf(Number(process.env["LATER_FIELD_HISTORIES"] ?? 40))) {
      await runHistory(seed, options).catch((error: Error) => failed.push(error.message));
    }
    expect(failed.length, `${failed.length} failed. ${failed[0]}`).toBe(0);
  },
  240_000,
);
