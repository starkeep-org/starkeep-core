/**
 * Random histories of an app's rows in two tables, on three devices with real
 * SQLite stores and two containers of the cloud on one Postgres. A device's
 * program and a container stop between any two steps, a statement fails, an
 * answer gets lost, and the other container writes between any two statements
 * of an exchange outside a transaction, the scans of its tables included.
 *
 * Every node ends with the latest write of each field, and one more sync sends
 * nothing. A history's number is its seed, and a failure names it.
 */
import { afterAll, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { DatabaseSync } from "node:sqlite";
import {
  createHLCClock,
  FIELD_HLCS_COLUMN,
  type HLCClock,
  type HLCClockState,
} from "@starkeep/protocol-primitives";
import { MockDatabaseAdapter, MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import {
  createInProcessSyncTransport,
  createSyncEngine,
  type AppSyncableNamespace,
  type SyncEngine,
  type SyncTransport,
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
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { createAppNodeWatermarks } from "../pg-cloud-schema.js";

/** Seeds 60 and 388 lost a row for good before a round held back what landed during its scans. */
const SEEDS = [...Array.from({ length: 99 }, (_, i) => i + 1), 388];
const STEPS = 45;

type Row = Record<string, unknown>;
const APP = "app";
const TABLES = ["todos", "extras"];
const FIELDS = ["title", "due", "done", "rank"];
const COLUMNS = [
  { name: "id", type: "text", primaryKey: true, notNull: true },
  { name: "title", type: "text", primaryKey: false, notNull: false },
  { name: "due", type: "timestamp", primaryKey: false, notNull: false },
  { name: "done", type: "boolean", primaryKey: false, notNull: false },
  { name: "rank", type: "integer", primaryKey: false, notNull: false },
];
const NAMESPACE = {
  appId: APP,
  filesEnabled: false,
  tableNames: TABLES,
  tables: TABLES.map((name) => ({ name, pkColumns: ["id"], fieldHlcs: true, columns: COLUMNS })),
} as unknown as AppSyncableNamespace;
const cloudNamespaces = { get: () => NAMESPACE, list: () => [NAMESPACE] };
const CREATE_CLOUD_TABLES = `
  DROP SCHEMA IF EXISTS app_data CASCADE;
  CREATE SCHEMA app_data;
  ${TABLES.map(
    (t) => `CREATE TABLE app_data.${APP}__${t} (user_id TEXT NOT NULL, id TEXT NOT NULL,
      title TEXT, due TIMESTAMP, done BOOLEAN, rank INTEGER, updated_at TEXT NOT NULL,
      node_id TEXT NOT NULL, deleted_at TEXT, ${FIELD_HLCS_COLUMN} TEXT,
      PRIMARY KEY (user_id, id));`,
  ).join("\n")}`;

const pg = new PGlite();
afterAll(() => pg.close());

/** The time that every clock follows, each device's with its own offset. */
const time = { now: 1_700_000_000_000 };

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

/** The app's row API over one store, which both sides use. */
const viewOver = (namespace: unknown, applier: unknown, clock: HLCClock) =>
  createAppSpecificFactory({
    namespace: namespace as never,
    applier: applier as never,
    fileStorage: {} as never,
    clock,
    userId: () => "u",
  })({ subjectType: "app", subjectId: APP } as never)!;
type View = ReturnType<typeof viewOver>;

/** What happens at a statement: the container stops before or after it, or the statement fails. */
type Fault = "stop before" | "stop after" | "fail";
type AtStatement = (text: string, inTransaction: boolean) => Promise<Fault | undefined>;

/** One container's request, with a client that `at` watches. */
function createContainer(clock: HLCClock, at: AtStatement = async () => undefined) {
  let inTransaction = false;
  const state = { stopped: false };
  const stop = async (): Promise<never> => {
    state.stopped = true;
    if (inTransaction) await pg.query("ROLLBACK");
    throw new Error("the container stopped");
  };
  const client = guardNodeWatermarks({
    async query(text: string, values?: unknown[]) {
      if (state.stopped) throw new Error("the container stopped");
      const fault = await at(text, inTransaction);
      if (fault === "stop before") return stop();
      if (fault === "fail") throw new Error("one statement failed");
      const { rows } = await pg.query<Row>(text, values, { parsers: PG_RAW_PARSERS });
      if (text === "BEGIN") inTransaction = true;
      if (text === "COMMIT" || text === "ROLLBACK") inTransaction = false;
      if (fault === "stop after") return stop();
      return { rows };
    },
    async end() {},
  });
  const applier = new DsqlAppSyncableApplier(client, cloudNamespaces, "u");
  return { state, clock, applier, view: viewOver(cloudNamespaces, applier, clock) };
}

const cloudRows = async (table: string): Promise<Row[]> =>
  (
    await pg.query<Row>(
      `SELECT * FROM app_data.${APP}__${table} WHERE user_id = 'u' ORDER BY id`,
      [],
      { parsers: PG_RAW_PARSERS },
    )
  ).rows;

/** The two sides' rows in one form: SQLite and Postgres return dates and booleans differently. */
const inOneForm = (row: Row): Row => ({
  id: row["id"],
  title: row["title"],
  done: row["done"] == null ? null : Boolean(row["done"]),
  rank: row["rank"] == null ? null : Number(row["rank"]),
  due:
    row["due"] == null
      ? null
      : new Date(String(row["due"]).replace(" ", "T").replace(/Z?$/, "Z")).toISOString(),
  deleted_at: row["deleted_at"],
  updated_at: row["updated_at"],
});

async function runHistory(seed: number): Promise<void> {
  const { below, chance, pick } = randomFrom(seed);
  await pg.exec(CREATE_CLOUD_TABLES);
  await createAppNodeWatermarks(pg, `app_data.${APP}__`);
  const files = new MockObjectStorageAdapter();
  const records = new MockDatabaseAdapter();
  const clocks = [0, 1].map((i) =>
    createHLCClock({ nodeId: `cloud-${i}`, wallClockFunction: () => time.now }),
  );

  const createDevice = (name: string) => {
    const db = new DatabaseSync(":memory:");
    initializeLocalSchema(db);
    registerAppSyncableNamespace(db, APP, {
      tables: TABLES.map((table) => ({ name: table, columns: COLUMNS })),
    } as never);
    const namespaces = new SqliteAppSyncableNamespaceStore(db);
    const applier = new SqliteAppSyncableApplier(db, namespaces);
    const skew = chance(0.3) ? below(100_000) - 50_000 : 0;
    const syncState = createMemorySyncStateStore();
    const maxItems = 1 + below(5);
    let clockState: HLCClockState | undefined;
    const device = {
      name,
      sent: 0,
      received: 0,
      /** The program stops at this write of its sync, before it or just after it. */
      stop: { atWrite: Infinity, after: false, writes: 0, stopped: false },
      /** The container that does not answer this device's exchange. */
      otherClock: clocks[0]!,
      atStatement: undefined as AtStatement | undefined,
      loseAnswer: false,
      view: undefined as unknown as View,
      engine: undefined as unknown as SyncEngine,
      rows: async (table: string): Promise<Row[]> =>
        db
          .prepare(`SELECT * FROM ${appSyncableTableName(APP, table)} ORDER BY id`)
          .all()
          .map((row) => ({ ...row })),
      start: () => {},
    };
    /** A store whose writes the program may not survive. */
    const stoppable = <T extends object>(store: T): T =>
      new Proxy(store, {
        get(target, property) {
          const value = Reflect.get(target, property) as unknown;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const { stop } = device;
            if (stop.stopped) throw new Error("the device stopped");
            const writes = property === "apply" || String(property).startsWith("set");
            if (writes && ++stop.writes === stop.atWrite) {
              stop.stopped = true;
              if (stop.after) value.apply(target, args);
              throw new Error("the device stopped");
            }
            return value.apply(target, args) as unknown;
          };
        },
      });
    const transport: SyncTransport = {
      async exchange(request) {
        device.sent += (request.appSyncableRows ?? []).length;
        const at = below(2);
        device.otherClock = clocks[1 - at]!;
        const container = createContainer(clocks[at]!, device.atStatement);
        const responder = createInProcessSyncTransport({
          databaseAdapter: records,
          clock: container.clock,
          objectStorage: files,
          syncCommonRecords: false,
          appSyncableSource: { namespaces: cloudNamespaces, applier: container.applier },
        });
        const response = json(await responder.exchange(json(request)));
        if (container.state.stopped || device.loseAnswer) throw new Error("the answer got lost");
        device.received += response.appSyncableRows.length;
        return response;
      },
    };
    device.start = () => {
      device.stop = { atWrite: Infinity, after: false, writes: 0, stopped: false };
      const clock = createHLCClock({
        nodeId: name,
        wallClockFunction: () => time.now + skew,
        ...(clockState ? { initialState: clockState } : {}),
        onTick: (state) => void (clockState = state),
      });
      device.view = viewOver(namespaces, applier, clock);
      device.engine = createSyncEngine({
        localDatabaseAdapter: new MockDatabaseAdapter(),
        localObjectStorage: new MockObjectStorageAdapter(),
        remoteObjectStorage: files,
        transport,
        clock,
        syncState: stoppable(syncState),
        syncCommonRecords: false,
        appSyncableSource: { namespaces, applier: stoppable(applier) },
        maxItems,
      });
    };
    device.start();
    return device;
  };
  const devices = ["a", "b", "c"].map(createDevice);

  /** The latest write of each field, by table and row. */
  const latest = new Map<string, Record<string, { at: string; value: unknown }>>();
  const values = (): Row => ({
    title: chance(0.2) ? null : `title ${below(1000)}`,
    due: chance(0.3) ? null : new Date(time.now + below(1000) * 86_400_000).toISOString(),
    done: chance(0.5),
    rank: below(100),
  });
  const someOf = (row: Row): Row => {
    const names = FIELDS.filter(() => chance(0.4));
    return Object.fromEntries((names.length > 0 ? names : [pick(FIELDS)]).map((n) => [n, row[n]]));
  };
  const write = async (view: View, rows: (table: string) => Promise<Row[]>) => {
    const table = pick(TABLES);
    const id = pick(["1", "2", "3"]);
    const stored = async () => (await rows(table)).find((row) => row["id"] === id);
    const before = await stored();
    const kind = pick(["post", "patch", "patch", "patch", "remove"] as const);
    const row = kind === "post" && chance(0.5) ? values() : someOf(values());
    if (kind === "post") await view.insertRow(table, { id, ...row });
    else if (kind === "patch") await view.updateRow(table, { id }, row);
    else await view.deleteRow(table, { id });
    const after = await stored();
    if (!after || after["updated_at"] === before?.["updated_at"]) return;
    const starts = !before || before["deleted_at"] !== null;
    const names = kind === "remove" ? [] : Object.keys(row);
    if (kind === "remove" || starts) names.push("deleted_at");
    const at = String(after["updated_at"]);
    const written = inOneForm(after);
    const fields = latest.get(`${table}/${id}`) ?? {};
    for (const name of names) {
      if (!fields[name] || fields[name].at < at) fields[name] = { at, value: written[name] };
    }
    latest.set(`${table}/${id}`, fields);
  };

  /** One change time stands for one content, wherever it is stored. */
  const contents = new Map<string, Row>();
  const checkContents = (table: string, node: string, rows: Row[]) => {
    for (const row of rows.map(inOneForm)) {
      const name = `${table}/${String(row["id"])} at ${String(row["updated_at"])}`;
      const known = contents.get(name);
      if (known) expect(row, `seed ${seed}: ${name} on ${node}`).toEqual(known);
      else contents.set(name, row);
    }
  };

  /** One sync, with at most one kind of trouble in it. */
  const syncWithTrouble = async (device: (typeof devices)[number]) => {
    const atStatement = 1 + below(30);
    const trouble = pick([
      "none",
      "stop before",
      "stop after",
      "fail",
      "device stops",
      "answer lost",
      "other writer",
      "other writer",
    ] as const);
    let statements = 0;
    device.atStatement = async (_text, inTransaction) => {
      statements += 1;
      if (trouble === "stop before" || trouble === "stop after" || trouble === "fail") {
        return statements === atStatement ? trouble : undefined;
      }
      // PGlite has one connection, so the other container cannot write inside a transaction.
      if (trouble === "other writer" && !inTransaction && chance(0.3)) {
        await write(createContainer(device.otherClock).view, cloudRows);
      }
      return undefined;
    };
    device.loseAnswer = trouble === "answer lost";
    if (trouble === "device stops") {
      device.stop.atWrite = 1 + below(12);
      device.stop.writes = 0;
      device.stop.after = chance(0.5);
    }
    await device.engine.sync().catch(() => {});
    device.atStatement = undefined;
    device.loseAnswer = false;
    device.stop.atWrite = Infinity;
    if (device.stop.stopped) device.start();
  };

  for (let step = 0; step < STEPS; step += 1) {
    time.now += below(4000);
    if (chance(0.5)) {
      if (chance(0.12)) await write(createContainer(clocks[below(2)]!).view, cloudRows);
      else {
        const device = pick(devices);
        await write(device.view, device.rows);
      }
      continue;
    }
    const device = pick(devices);
    await syncWithTrouble(device);
    for (const table of TABLES) {
      checkContents(table, "the cloud", await cloudRows(table));
      checkContents(table, device.name, await device.rows(table));
    }
  }

  for (let round = 0; round < 5; round += 1) {
    for (const device of devices) {
      time.now += 10;
      await device.engine.sync();
    }
  }
  for (const device of devices) device.sent = device.received = 0;
  for (const device of devices) await device.engine.sync();
  for (const { name, sent, received } of devices) {
    expect({ sent, received }, `seed ${seed}: one more sync of ${name}`).toEqual({
      sent: 0,
      received: 0,
    });
  }
  const fieldHlcs = (rows: Row[]) => rows.map((row) => row[FIELD_HLCS_COLUMN]);
  for (const table of TABLES) {
    const cloud = await cloudRows(table);
    for (const device of devices) {
      const rows = await device.rows(table);
      const where = `seed ${seed}: ${table} on ${device.name}`;
      expect(rows.map(inOneForm), where).toEqual(cloud.map(inOneForm));
      expect(fieldHlcs(rows), where).toEqual(fieldHlcs(cloud));
    }
    for (const row of cloud.map(inOneForm)) {
      const id = `${table}/${String(row["id"])}`;
      for (const [field, { value }] of Object.entries(latest.get(id) ?? {})) {
        expect(row[field], `seed ${seed}: ${id}, ${field}`).toEqual(value);
      }
    }
  }
}

it("every node ends with the latest write of each field", async () => {
  const failed: string[] = [];
  for (const seed of SEEDS) {
    await runHistory(seed).catch((error: Error) => failed.push(error.message));
  }
  expect(failed).toEqual([]);
}, 240_000);
