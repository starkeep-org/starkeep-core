/**
 * Two histories of the model in `specs/shared-copy` (STA-463), with the cloud's
 * real half on PGlite and a computer's real copy on SQLite.
 */
import { DatabaseSync } from "node:sqlite";
import { sharedTableInfo, type DeclaredSharedTable } from "@starkeep/common-data-api";
import { EVERYONE_SET_ID, createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import {
  LOCAL_MIGRATIONS,
  SqliteSharedEntryApplier,
  buildSharedRequest,
  createSharedCopyTables,
  listSharedRefusals,
  migrateLocalStore,
  sharedCopyTableName,
  takeSharedAnswer,
  upsertAppSyncableNamespace,
} from "@starkeep/storage-sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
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

const APP = "league";
const OWNER = { appId: APP, setId: EVERYONE_SET_ID, personId: "ben" };
const SECOND = 1000;
const TODOS: DeclaredSharedTable = {
  name: "todos",
  changeBy: "everyone",
  offline: true,
  columns: [
    { name: "id", type: "text", primaryKey: true, notNull: true },
    { name: "title", type: "text" },
  ],
};

type Request = NonNullable<ReturnType<typeof buildSharedRequest>>;
type Answer = Awaited<ReturnType<typeof answerSharedExchange>>;

let now: number;
/** How far the clock of the computer runs ahead. */
let ahead: number;
/** Runs before each statement of the cloud. */
let before: (sql: string) => Promise<void> | void;
let pg: Awaited<ReturnType<typeof takeDatabase>>;
let client: DatabaseClient;
let computer: RawDatabase;

const cloudClock = createHLCClock({ nodeId: "cloud", wallClockFunction: () => now });
const computerClock = createHLCClock({ nodeId: "computer", wallClockFunction: () => now + ahead });

beforeEach(async () => {
  now = 1_800_000_000_000;
  ahead = 0;
  before = () => {};
  pg = await takeDatabase();
  await installSharedTables(pg, APP, [TODOS]);
  client = guardedClient(pg, (sql) => before(sql));
  computer = new DatabaseSync(":memory:") as unknown as RawDatabase;
  migrateLocalStore(computer as never, { migrations: LOCAL_MIGRATIONS });
  createSharedCopyTables(computer, APP, [TODOS]);
  upsertAppSyncableNamespace(computer, APP, [], false, [sharedTableInfo(TODOS)]);
});

const ask = () => buildSharedRequest(computer, OWNER)!;
const answer = ({ request }: Request) =>
  answerSharedExchange(request, {
    appId: APP,
    sets: [
      {
        id: EVERYONE_SET_ID,
        writer: { personId: "ben", mayWrite: true, mayDeleteAny: false },
      },
    ],
    client,
    clockOf: async () => cloudClock,
    roomBytes: Infinity,
    now: () => now,
  });
const take = ({ sent }: Request, reply: Answer) =>
  takeSharedAnswer(computer, OWNER, sent, reply, computerClock);

async function sync() {
  for (let more = true; more; ) {
    const request = ask();
    more = take(request, await answer(request)).more;
  }
}

function write(op: "insert" | "update", title: string) {
  const applier = new SqliteSharedEntryApplier(computer, EVERYONE_SET_ID, OWNER, computerClock);
  const named =
    op === "insert" ? { row: { id: "1", title } } : { where: { id: "1" }, row: { title } };
  const outcome = applier.apply({
    appId: APP,
    table: "todos",
    op,
    timestamp: serializeHLC(computerClock.now()),
    ...named,
  } as never);
  expect(outcome).toEqual({ changes: 1 });
}

const here = () =>
  computer.prepare(`SELECT id, title FROM "${sharedCopyTableName(APP, "todos")}"`).all();
const inCloud = async () =>
  (await pg.query(`SELECT id, title FROM app_data.league___starkeep_set_todos`)).rows;

describe("a computer whose clock runs a little more than five minutes ahead", () => {
  // STA-647: the cloud refuses the time of the second change, gives it a time of
  // its own, and then takes the first change with the time that it had. The
  // model `finding-fast-way-back` holds the history.
  it.fails(
    "keeps the person's last change when the request of an earlier one comes late",
    async () => {
      await sync();
      ahead = 5 * 60 * SECOND + 10 * SECOND;
      write("insert", "first");
      // The connection breaks, and the cloud has not read the request yet.
      const lateRequest = ask();
      now += SECOND;
      write("update", "second");
      const second = ask();
      const given = await answer(second);
      expect(given.sets[0]!.answers).toMatchObject([{ result: "clock" }]);
      take(second, given);
      // The first request arrives when its time is no longer too far ahead.
      now += 15 * SECOND;
      expect((await answer(lateRequest)).sets[0]!.answers).toMatchObject([{ result: "kept" }]);
      await sync();
      expect(here()).toEqual(await inCloud());
      expect(listSharedRefusals(computer, OWNER)).toEqual([]);
      expect(here()).toEqual([{ id: "1", title: "second" }]);
    },
  );
});

describe("a table that gets its mark for computers back", () => {
  // STA-647: the judgment reads the marks before the news does. The model
  // `finding-mark-returns` holds the history.
  it.fails("within one request leaves the entry of a refused change on the computer", async () => {
    await sync();
    write("insert", "first");
    await sync();
    expect(here()).toEqual([{ id: "1", title: "first" }]);
    write("update", "second");
    const request = ask();
    await registerSharedTables(pg, APP, [{ ...TODOS, offline: false }]);
    let begins = 0;
    before = async (sql) => {
      // The transaction of the news. The change has its answer by then.
      if (sql !== "BEGIN" || (begins += 1) > 1) return;
      await registerSharedTables(pg, APP, [TODOS]);
    };
    const reply = await answer(request);
    expect(reply.sets[0]!.answers).toMatchObject([{ result: "refused", entry: null }]);
    take(request, reply);
    await sync();
    expect(await inCloud()).toEqual([{ id: "1", title: "first" }]);
    expect(here()).toEqual([{ id: "1", title: "first" }]);
  });
});
