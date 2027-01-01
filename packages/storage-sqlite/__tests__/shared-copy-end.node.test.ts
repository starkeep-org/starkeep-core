/** The bytes that the end of a copy leaves in the database file and in the log beside it (STA-463). */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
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
  endClosedCopies,
  removeSharedCopies,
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

it("holds nothing after a sign-out when an update of the app took the last mark away", () => {
  installShared(db, [sharedTable("todos", "everyone")]);
  expect(endClosedCopies(db)).toEqual([APP]);
  expect(left()).toEqual([]);
});
