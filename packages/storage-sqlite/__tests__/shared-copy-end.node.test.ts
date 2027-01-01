/** The bytes that the end of a copy leaves in the database file and in the log beside it (STA-463). */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHLCClock,
  serializeHLC,
  type SharedExchangeAnswer,
  type SharedPeople,
} from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  dropSharedCopies,
  emptyLog,
  endClosedCopies,
  listSharedPeople,
  listSharedRefusals,
  removeSharedCopies,
  sharedCopyTableName,
  takeSharedRefusal,
} from "../src/index.js";
import { readSharedCopy } from "../src/app-syncable/shared-copy.js";
import {
  APP,
  SET,
  entriesOf,
  installShared,
  openStore,
  ownerOf,
  sharedTable,
  storedRow,
  requestOfSet,
  takeForSet,
} from "./helpers/shared-copy.js";

const ANNA = ownerOf("anna");
const clock = createHLCClock({ nodeId: "computer" });
const at = serializeHLC({ wallTime: 1_800_000_000_000, counter: 0, nodeId: "cloud-1" });

let folder: string;
let db: RawDatabase;
const take = (answer: SharedExchangeAnswer) =>
  takeForSet(db, ANNA, requestOfSet(db, ANNA)!.sent, answer, clock);
type Part = Exclude<SharedExchangeAnswer, { error: string }>["sets"][number];
const answerWith = ({
  people,
  ...part
}: Partial<Part> & { people?: SharedPeople }): SharedExchangeAnswer => ({
  member: [{ id: SET, kind: "everyone" }],
  sets: [{ id: SET, tables: ["todos"], answers: [], news: [], mark: "m", more: false, ...part }],
  ...(people ? { people } : {}),
});
/** Which words of other people the file and the log hold. */
const left = () => {
  const bytes = ["data.db", "data.db-wal"].map((name) =>
    readFileSync(join(folder, name), "latin1"),
  );
  return ["Quist", "Zucchini"].filter((word) => bytes.join().includes(word));
};

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "shared-copy-"));
  db = openStore(join(folder, "data.db"));
  installShared(db, [sharedTable("todos", "everyone", true)]);
  const row = { done: null, size: null, deleted_at: null, created_by: "ben" };
  const news = Array.from({ length: 150 }, (_, n) => ({
    table: "todos",
    row: { ...row, id: `z${n}`, title: `Zucchini ${n}`, updated_at: at, node_id: "cloud-1" },
    fieldHlcs: null,
  }));
  const people = { users: [{ id: "ben", name: "Ben Quist" }], authors: [] };
  take(answerWith({ news, people, data: { todos: "a" } }));
  expect(left()).toEqual(["Quist", "Zucchini"]);
});
afterEach(() => {
  (db as unknown as DatabaseSync).close();
  rmSync(folder, { recursive: true, force: true });
});

it("holds nothing of other people when the cloud refuses the app", () => {
  takeSharedRefusal(db, ANNA);
  expect(left()).toEqual([]);
});

it("holds nothing of other people when the person lost the set", () => {
  take({ member: [], sets: [] });
  expect(left()).toEqual([]);
});

it("holds no entry of deleted data, also beside a waiting change", async () => {
  await entriesOf(db, { personId: "anna", mayDeleteAny: false }).insertRow("todos", {
    id: "9",
    title: "Eggs",
  });
  take(answerWith({ data: { todos: "b" } }));
  expect(left()).toEqual(["Quist"]);
  expect(storedRow(db, "todos", "9")).toMatchObject({ title: "Eggs" });
});

it("holds nothing after the next start when the program ended right after the removal", () => {
  removeSharedCopies(db, APP);
  expect(left()).not.toEqual([]);
  endClosedCopies(db);
  expect(left()).toEqual([]);
});

it("holds nothing when an update of the app took the last mark away, or one mark", () => {
  installShared(db, [sharedTable("todos", "everyone"), sharedTable("polls", "everyone", true)]);
  take({
    member: [{ id: SET, kind: "everyone" }],
    sets: [{ id: SET, tables: ["polls"], answers: [], news: [], mark: "n", more: false }],
  });
  expect(left()).toEqual(["Quist"]);
  installShared(db, [sharedTable("todos", "everyone")]);
  expect(requestOfSet(db, ANNA)).toBeNull();
  expect(left()).toEqual([]);
});

it("holds the entries with a waiting change alone after a sign-out, and loads the others again", async () => {
  const anna = entriesOf(db, { personId: "anna", mayDeleteAny: false });
  await anna.insertRow("todos", { id: "9", title: "Eggs" });
  const waits = () => requestOfSet(db, ANNA)!.sent.changes;
  const before = waits();
  const { copyId, data } = readSharedCopy(db, APP, SET)!;
  expect(endClosedCopies(db)).toEqual([APP]);
  expect(left()).toEqual([]);
  expect(listSharedPeople(db, APP)).toEqual([]);
  expect(readSharedCopy(db, APP, SET)).toMatchObject({
    copyId,
    data,
    mark: null,
    loaded: [],
    peopleAt: null,
  });
  // The person signs in again: the change goes out as it was, and the cloud sends the rest.
  expect(before).toHaveLength(1);
  expect(waits()).toEqual(before);
  expect(requestOfSet(db, ANNA)!.request.sets[0]).toMatchObject({ mark: null });
});

it("holds nothing after Delete data", () => {
  dropSharedCopies(db, APP);
  expect(left()).toEqual([]);
});

it("holds nothing once another program has stopped reading", () => {
  const reader = new DatabaseSync(join(folder, "data.db"), { readOnly: true });
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM sqlite_master").get();
  takeSharedRefusal(db, ANNA);
  expect(left()).not.toEqual([]);
  expect(emptyLog(db)).toBe(false);
  reader.exec("COMMIT");
  reader.close();
  // The next answer of the cloud tries again, and so does the local data server.
  take({ member: [], sets: [] });
  expect(left()).toEqual([]);
  expect(emptyLog(db)).toBe(true);
});

it("holds no name of a lost app beside the names of another app", () => {
  // Enough names for several pages, which the two apps share.
  const peopleOf = (word: string, round: number) => ({
    authors: [],
    users: Array.from({ length: 30 + round * 10 }, (_, n) => ({
      id: `${(n * 7919 * round) % 10007}-${n}`,
      name: `${word} ${n} ${"n".repeat((n * round) % 30)}`,
    })),
  });
  const load = (app: string, word: string, round: number) => {
    installShared(db, [sharedTable("todos", "everyone", true)], app);
    const owner = ownerOf("anna", app);
    const people = peopleOf(word, round);
    const { sent } = requestOfSet(db, owner)!;
    takeForSet(db, owner, sent, answerWith({ people }), clock);
  };
  const names = () =>
    db.prepare("SELECT * FROM platform_app_shared_people WHERE name LIKE 'Stays%'").all();
  for (let round = 1; round <= 20; round += 1) {
    load(`kept${round}`, "Stays", round);
    load(`lost${round}`, "Quist", round);
    const before = names();
    takeSharedRefusal(db, ownerOf("anna", `lost${round}`));
    takeSharedRefusal(db, ANNA);
    expect(left(), `round ${round}`).toEqual([]);
    expect(names()).toEqual(before);
  }
});

it("holds no refused change of a lost set beside the refused changes of another app", () => {
  installShared(db, [sharedTable("todos", "everyone", true)], "other");
  const add = db.prepare(
    `INSERT INTO platform_app_shared_refusals
       (id, app_id, set_id, table_name, key_json, changes_json, code, refused_at)
     VALUES (?, ?, ?, 'todos', '{}', ?, 'not-author', '2027-01-01T00:00:00.000Z')`,
  );
  const stays = () =>
    db.prepare("SELECT * FROM platform_app_shared_refusals WHERE app_id = 'other'").all();
  for (let round = 1; round <= 20; round += 1) {
    for (let n = 0; n < 120; n += 1) {
      const [app, word] = n % 2 === 0 ? [APP, "Zucchini"] : ["other", "Stays"];
      const title = `${word} ${"n".repeat((n * 131 * round) % 1500)}`;
      add.run(`${(n * 7919 * round) % 10007}-${round}-${n}`, app, SET, JSON.stringify({ title }));
    }
    const before = stays();
    take({ member: [], sets: [] });
    expect(left(), `round ${round}`).toEqual([]);
    expect(stays()).toEqual(before);
  }
  // Each of the 2,400 insertions waits for the disk.
}, 30_000);

it("keeps a waiting change to the letter when the entries around it leave", async () => {
  const anna = entriesOf(db, { personId: "anna", mayDeleteAny: false });
  await anna.insertRow("todos", { id: "9", title: "Eggs", done: true, size: 7 });
  const { sent } = requestOfSet(db, ANNA)!;
  // JavaScript's numbers do not hold this one.
  const table = sharedCopyTableName(APP, "todos");
  db.exec(`UPDATE "${table}" SET size = 9007199254740993 WHERE id = '9'`);
  const waiting = () =>
    db
      .prepare(
        `SELECT title, done, CAST(size AS TEXT) AS size, typeof(size) AS kind, updated_at,
           _starkeep_waiting AS waiting FROM "${table}" WHERE id = '9'`,
      )
      .all();
  const before = waiting();
  expect(before).toMatchObject([{ size: "9007199254740993", kind: "integer" }]);
  takeForSet(db, ANNA, sent, answerWith({ data: { todos: "b" } }), clock);
  expect(waiting()).toEqual(before);
  expect(left()).toEqual(["Quist"]);
});

it("holds the person's refused change after the end of a session, and no word of the entry", async () => {
  const anna = entriesOf(db, { personId: "anna", mayDeleteAny: false });
  await anna.updateRow("todos", { id: "z7" }, { title: "Courgette" });
  const key = { id: "z7" };
  const row = {
    ...{ id: "z7", title: "Zucchini from Ben", done: null, size: null, deleted_at: null },
    ...{ created_by: "ben", updated_at: at, node_id: "cloud-1" },
  };
  const entry = { table: "todos", row, fieldHlcs: null };
  const refused = { table: "todos", key, result: "refused", code: "invalid", entry } as const;
  take(answerWith({ answers: [refused] }));
  const list = listSharedRefusals(db, ANNA);
  expect(list).toMatchObject([{ key, changes: { title: "Courgette" }, code: "invalid" }]);
  expect(endClosedCopies(db)).toEqual([APP]);
  expect(left()).toEqual([]);
  expect(storedRow(db, "todos", "z7")).toBeUndefined();
  expect(listSharedRefusals(db, ANNA)).toEqual(list);
});

it("holds nothing after a sign-out when an update of the app took the last mark away", () => {
  installShared(db, [sharedTable("todos", "everyone")]);
  expect(endClosedCopies(db)).toEqual([APP]);
  expect(left()).toEqual([]);
});
