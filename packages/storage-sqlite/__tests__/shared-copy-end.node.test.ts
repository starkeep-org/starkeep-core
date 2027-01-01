/** The bytes that the end of a copy leaves in the database file and in the log beside it (STA-463). */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHLCClock,
  serializeHLC,
  type SharedExchangeAnswer,
} from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildSharedRequest,
  dropSharedCopies,
  emptyLog,
  endClosedCopies,
  endCopiesWithoutCommonData,
  listSharedPeople,
  removeSharedCopies,
  sharedCopyAccess,
  sharedCopyTableName,
  takeSharedAnswer,
  takeSharedRefusal,
} from "../src/index.js";
import {
  APP,
  SET,
  entriesOf,
  installShared,
  openStore,
  ownerOf,
  sharedTable,
  storedRow,
} from "./helpers/shared-copy.js";

const ANNA = ownerOf("anna");
const clock = createHLCClock({ nodeId: "computer" });
const at = serializeHLC({ wallTime: 1_800_000_000_000, counter: 0, nodeId: "cloud-1" });

let folder: string;
let db: RawDatabase;
const take = (answer: SharedExchangeAnswer) =>
  takeSharedAnswer(db, ANNA, buildSharedRequest(db, ANNA)!.sent, answer, clock);
type Part = Exclude<SharedExchangeAnswer, { error: string }>["sets"][number];
const answerWith = (part: Partial<Part>): SharedExchangeAnswer => ({
  member: [{ id: SET, kind: "everyone" }],
  sets: [{ id: SET, tables: ["todos"], answers: [], news: [], mark: "m", more: false, ...part }],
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

it("holds nothing of other people when the account lost common data (ACCESS-1205)", () => {
  expect(endCopiesWithoutCommonData(db)).toEqual([APP]);
  expect(left()).toEqual([]);
  // The next contacts start an empty copy, and no page has to hear of its end.
  buildSharedRequest(db, ANNA);
  expect(endCopiesWithoutCommonData(db)).toEqual([]);
});

it("closes a copy with a waiting change while the account has no common data (ACCESS-1205)", async () => {
  const anna = entriesOf(db, { personId: "anna", mayDeleteAny: false });
  await anna.insertRow("todos", { id: "9", title: "Eggs" });
  const underWay = buildSharedRequest(db, ANNA)!.sent;
  expect(endCopiesWithoutCommonData(db)).toEqual([APP]);
  const isClosed = async () => {
    expect(sharedCopyAccess(db, ANNA, "todos")).toBe("not-loaded");
    await expect(anna.insertRow("todos", { id: "10", title: "Flour" })).rejects.toThrow();
  };
  await isClosed();
  // An answer from before the loss opens nothing.
  expect(takeSharedAnswer(db, ANNA, underWay, answerWith({}), clock)).toMatchObject({
    changed: false,
  });
  await isClosed();
  expect(endCopiesWithoutCommonData(db)).toEqual([]);

  const { request, sent } = buildSharedRequest(db, ANNA)!;
  expect(request.sets).toMatchObject([{ mark: null, changes: [{ key: { id: "9" } }], people: {} }]);
  const outcome = takeSharedAnswer(db, ANNA, sent, answerWith({ data: { todos: "a" } }), clock);
  expect(outcome.changed).toBe(true);
  expect(sharedCopyAccess(db, ANNA, "todos")).toBe("open");
  expect(storedRow(db, "todos", "9")).toMatchObject({ title: "Eggs" });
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
  expect(buildSharedRequest(db, ANNA)).toBeNull();
  expect(left()).toEqual([]);
});

it("keeps the names beside the entries of a copy with a waiting change", async () => {
  const anna = entriesOf(db, { personId: "anna", mayDeleteAny: false });
  await anna.insertRow("todos", { id: "9", title: "Eggs" });
  expect(endClosedCopies(db)).toEqual([APP]);
  expect(listSharedPeople(db, ANNA)).toEqual([{ id: "ben", name: "Ben Quist" }]);
  expect(storedRow(db, "todos", "z1")).toMatchObject({ title: "Zucchini 1" });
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
    const { sent } = buildSharedRequest(db, owner)!;
    takeSharedAnswer(db, owner, sent, answerWith({ people }), clock);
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
});

it("keeps a waiting change to the letter when the entries around it leave", async () => {
  const anna = entriesOf(db, { personId: "anna", mayDeleteAny: false });
  await anna.insertRow("todos", { id: "9", title: "Eggs", done: true, size: 7 });
  const { sent } = buildSharedRequest(db, ANNA)!;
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
  takeSharedAnswer(db, ANNA, sent, answerWith({ data: { todos: "b" } }), clock);
  expect(waiting()).toEqual(before);
  expect(left()).toEqual(["Quist"]);
});

it("holds nothing after a sign-out when an update of the app took the last mark away", () => {
  installShared(db, [sharedTable("todos", "everyone")]);
  expect(endClosedCopies(db)).toEqual([APP]);
  expect(left()).toEqual([]);
});
