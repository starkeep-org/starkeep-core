/** The names in the browser's copy (STA-675): the question, the answer and the list. */
import {
  LOCAL_TABLES,
  createHLCClock,
  serializeHLC,
  type SharedEntry,
  type SharedExchangeAnswer,
  type SharedPeople,
} from "@starkeep/protocol-primitives";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildSharedRequest,
  listSharedPeople,
  takeSharedAnswer,
  takeSharedRefusal,
} from "../src/index.js";
import {
  APP,
  SET,
  installShared,
  openStore,
  ownerOf,
  sharedTable,
  requestOfSet,
  takeForSet,
} from "./helpers/shared-copy.js";

const ANNA = ownerOf("anna");
const START = 1_800_000_000_000;
const MINUTE = 60_000;

let db: RawDatabase;
let now: number;
let clock: ReturnType<typeof createHLCClock>;
beforeEach(() => {
  db = openStore();
  installShared(db, [sharedTable("todos", "everyone", true)]);
  now = START;
  clock = createHLCClock({ nodeId: "computer", wallClockFunction: () => now });
});

const entryBy = (author: string, id = author): SharedEntry => {
  const at = serializeHLC({ wallTime: now, counter: 0, nodeId: "cloud-1" });
  const row = { id, title: "x", done: null, size: null, deleted_at: null, created_by: author };
  return {
    table: "todos",
    row: { ...row, updated_at: at, node_id: "cloud-1" },
    fieldHlcs: null,
  };
};
/** One request and its answer. Comes back with the authors that the browser asked about. */
function sync({ by = [], people }: { by?: string[]; people?: SharedPeople } = {}) {
  const { request, sent } = requestOfSet(db, ANNA, { now })!;
  const answer: SharedExchangeAnswer = {
    member: [{ id: SET, kind: "everyone" }],
    sets: [
      {
        id: SET,
        tables: ["todos"],
        answers: [],
        news: by.map((author) => entryBy(author)),
        mark: "m",
        more: false,
      },
    ],
    ...(people ? { people } : {}),
  };
  const outcome = takeForSet(db, ANNA, sent, answer, clock, now);
  return { asked: request.people?.ids, outcome };
}
const named = (ids: string[], authors: SharedPeople["authors"] = []): SharedPeople => ({
  users: ids.map((id) => ({ id, name: id.toUpperCase() })),
  authors,
});
const list = (ids?: string[]) => listSharedPeople(db, APP, ids);

describe("the names of the people", () => {
  it("come with the first answer, and again after ten minutes", () => {
    expect(sync({ people: named(["ben", "anna"]) }).asked).toEqual([]);
    // The order is the cloud's.
    expect(list()).toEqual([
      { id: "ben", name: "BEN" },
      { id: "anna", name: "ANNA" },
    ]);
    now += 9 * MINUTE;
    expect(sync().asked).toBeUndefined();
    now += 2 * MINUTE;
    expect(sync({ people: named(["anna", "cleo"]) }).asked).toEqual([]);
    expect(list()).toEqual([
      { id: "anna", name: "ANNA" },
      { id: "cleo", name: "CLEO" },
    ]);
    // A wrong clock that the person put right asks too.
    now -= 365 * 24 * 60 * MINUTE;
    expect(sync().asked).toEqual([]);
  });

  it("keep the cloud's order when somebody new comes first", () => {
    sync({ people: named(["u2", "u3"]) });
    now += 11 * MINUTE;
    sync({ people: named(["u9", "u2", "u3"]) });
    expect(list().map(({ id }) => id)).toEqual(["u9", "u2", "u3"]);
  });

  it("are asked for again in the sync that brings the entry of somebody new", () => {
    sync({ people: named(["anna"]) });
    const first = sync({ by: ["old", "anna"] });
    expect(first).toMatchObject({ asked: undefined, outcome: { moved: true, more: true } });
    const people = named(["anna"], [{ id: "old", name: "Olga" }]);
    expect(sync({ people })).toMatchObject({ asked: ["old"], outcome: { more: false } });
    expect(list()).toEqual([{ id: "anna", name: "ANNA" }]);
    expect(list(["old", "anna"])).toEqual([
      { id: "old", name: "Olga" },
      { id: "anna", name: "ANNA" },
    ]);
    expect(sync({ by: ["old"] })).toMatchObject({ asked: undefined, outcome: { more: false } });
  });

  it("note an author without a name, and ask about this one only with the whole list", () => {
    sync({ by: ["anon"], people: named(["anna"], [{ id: "anon" }]) });
    expect(list(["anon", "nobody"])).toEqual([{ id: "anon" }, { id: "nobody" }]);
    expect(sync().asked).toBeUndefined();
    now += 11 * MINUTE;
    expect(sync().asked).toEqual(["anon"]);
  });

  it("stay as they are when the cloud sends none, and no sync goes on for them", () => {
    const silent = sync({ by: ["ben"] });
    expect(silent).toMatchObject({ asked: [], outcome: { more: false } });
    expect(sync().asked).toEqual(["ben"]);
    sync({ people: named(["ben"]) });
    now += 11 * MINUTE;
    expect(sync().asked).toEqual([]);
    expect(list()).toEqual([{ id: "ben", name: "BEN" }]);
  });

  it("leave with the last group whose people or entries name somebody without the app", () => {
    installShared(db, [
      sharedTable("todos", "everyone", true),
      { ...sharedTable("tasks", "everyone", true), in: "groups" },
    ]);
    const person = { appId: APP, personId: "anna" };
    const [trip, garden] = ["set-trip", "set-garden"];
    const part = { answers: [], news: [] as SharedEntry[], mark: "m", more: false };
    /** A sync of Anna, whose groups have these people beside her. */
    const syncGroups = (groups: Record<string, string[]>, authorInGarden = "anna") => {
      const { sent } = buildSharedRequest(db, person, { now })!;
      const answer: SharedExchangeAnswer = {
        member: [
          { id: SET, kind: "everyone" },
          ...Object.entries(groups).map(([id, others]) => ({
            ...{ id, kind: "group" as const, can: "owner" as const, owner: "anna" },
            people: others.map((other) => ({ id: other, can: "read" as const })),
          })),
        ],
        sets: [
          { ...part, id: SET, tables: ["todos"] },
          ...Object.keys(groups)
            .filter((id) => sent.sets.has(id))
            .map((id) => {
              const news = id === garden ? [{ ...entryBy(authorInGarden), table: "tasks" }] : [];
              return { ...part, id, tables: ["tasks"], news };
            }),
        ],
        people: named(
          ["anna"],
          [
            { id: "olga", name: "Olga" },
            { id: "will", name: "Will" },
          ],
        ),
      };
      takeSharedAnswer(db, person, sent, answer, clock, now);
    };
    const names = () => list(["olga", "will"]).map(({ name }) => name);
    for (const _ of [1, 2]) syncGroups({ [trip]: ["olga", "will"], [garden]: [] }, "will");
    expect(names()).toEqual(["Olga", "Will"]);
    // Will's entry in the other group still names him.
    syncGroups({ [garden]: [] }, "will");
    expect(names()).toEqual([undefined, "Will"]);
    syncGroups({});
    expect(names()).toEqual([undefined, undefined]);
  });

  it("stay for the entries of a person who lost the app, and leave with one who added none", () => {
    sync({ by: ["ben"], people: named(["anna", "ben", "cleo"]) });
    now += 11 * MINUTE;
    const { outcome } = sync({ people: named(["anna"]) });
    expect(outcome.changed).toBe(true);
    expect(list()).toEqual([{ id: "anna", name: "ANNA" }]);
    expect(list(["cleo"])).toEqual([{ id: "cleo" }]);
    // Ben's entry keeps its name, also when the browser loses its connection now.
    expect(list(["ben"])).toEqual([{ id: "ben", name: "BEN" }]);
    // The next question asks for the author's name.
    expect(sync({ people: named(["anna"], [{ id: "ben", name: "Ben" }]) }).asked).toEqual(["ben"]);
    expect(list(["ben"])).toEqual([{ id: "ben", name: "Ben" }]);
  });

  it("come to a copy that an older version loaded", () => {
    sync({ by: ["ben", "old"], people: named(["ben"]) });
    db.exec(`DELETE FROM ${LOCAL_TABLES.appSharedPeople}`);
    db.exec(`UPDATE ${LOCAL_TABLES.appSharedCopies} SET people_at = NULL`);
    expect([...sync().asked!].sort()).toEqual(["ben", "old"]);
  });

  it("number at most 100 in one question, the unknown ones first", () => {
    sync({ by: ["anon"], people: named([], [{ id: "anon" }]) });
    sync({ by: Array.from({ length: 120 }, (_, n) => `p${n}`) });
    const { asked } = sync();
    expect(asked).toHaveLength(100);
    expect(asked).not.toContain("anon");
  });

  it("stay for an author whom the question had no room for", () => {
    sync({ by: ["old"], people: named(["anna"], [{ id: "old", name: "Olga" }]) });
    now += 11 * MINUTE;
    expect(sync({ people: named(["anna"]) }).outcome.changed).toBe(false);
    expect(list(["old"])).toEqual([{ id: "old", name: "Olga" }]);
    expect(sync().asked).toBeUndefined();
  });

  it("tell the app only about a list that changed", () => {
    expect(sync({ people: named(["anna"]) }).outcome.changed).toBe(true);
    now += 11 * MINUTE;
    // Anna has another name, and the answer for the author behind her says nothing new.
    sync({ by: ["anon"] });
    const people = { users: [{ id: "anna", name: "Anna" }], authors: [{ id: "anon" }] };
    expect(sync({ people }).outcome.changed).toBe(true);
    now += 11 * MINUTE;
    expect(sync({ people: named(["anna"]) }).outcome.changed).toBe(true);
    now += 11 * MINUTE;
    expect(sync({ people: named(["anna"]) }).outcome.changed).toBe(false);
  });

  it("leave the computer with the copy", () => {
    sync({ by: ["old"], people: named(["anna", "ben"], [{ id: "old", name: "Olga" }]) });
    takeSharedRefusal(db, ANNA);
    expect(db.prepare(`SELECT * FROM ${LOCAL_TABLES.appSharedPeople}`).all()).toEqual([]);
  });
});
