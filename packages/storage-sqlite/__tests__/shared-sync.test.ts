/**
 * The browser's half of a sync of shared entries (STA-463): what a request
 * holds, and what each answer does to the copy. The histories of
 * `storage-aurora-dsql` run the same functions against the cloud's half.
 */
import {
  SHARED_EXCHANGE_MAX_CHANGES,
  createHLCClock,
  deserializeHLC,
  isTooFarAhead,
  serializeHLC,
  type SharedAnswer,
  type SharedEntry,
  type SharedExchangeAnswer,
  type SharedMember,
} from "@starkeep/protocol-primitives";
import { createAppSpecificFactory, queryParamsFrom } from "@starkeep/common-data-api";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildSharedRequest,
  takeSharedAnswer,
  SqliteSharedEntryApplier,
  countSharedCopies,
  deleteAppSyncableNamespace,
  dropSharedCopies,
  endClosedCopies,
  getSharedNamespace,
  listSharedRefusals,
  readGroupsInCopy,
  removeSharedRefusal,
  sharedCopyAccess,
  sharedCopyTableName,
  takeSharedRefusal,
} from "../src/index.js";
import { readSharedCopy, startSharedCopy } from "../src/app-syncable/shared-copy.js";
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

const TABLES = [sharedTable("results", "author", true), sharedTable("todos", "everyone", true)];
const ANNA = ownerOf("anna");
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

let db: RawDatabase;
let wall: number;
let clock: ReturnType<typeof createHLCClock>;
let anna: ReturnType<typeof entriesOf>;
beforeEach(() => {
  db = openStore();
  installShared(db, TABLES);
  wall = NOW;
  clock = createHLCClock({ nodeId: "computer", wallClockFunction: () => ++wall });
  anna = entriesOf(db, { personId: "anna", mayDeleteAny: false }, clock);
});

const cloudTime = (ms = 0, nodeId = "cloud-1") =>
  serializeHLC({ wallTime: NOW + ms, counter: 0, nodeId });
/** An entry of the cloud. `times` holds the time of each field that is not the entry's own. */
function cloudEntry(
  id: string,
  title: string,
  { at = cloudTime(), by = "ben", times = {}, ...more }: Record<string, unknown> = {},
  table = "todos",
): SharedEntry {
  const row = { id, title, done: null, size: null, deleted_at: null, created_by: by, ...more };
  return {
    table,
    row: { ...row, updated_at: at, node_id: deserializeHLC(String(at)).nodeId },
    fieldHlcs:
      Object.keys(times as object).length === 0
        ? null
        : JSON.stringify({ at, rest: at, fields: times }),
  };
}
const answerWith = (
  part: Partial<Exclude<SharedExchangeAnswer, { error: string }>["sets"][number]> = {},
): SharedExchangeAnswer => ({
  member: [{ id: SET, kind: "everyone" }],
  sets: [
    {
      id: SET,
      tables: ["results", "todos"],
      answers: [],
      news: [],
      mark: "m1",
      more: false,
      ...part,
    },
  ],
});
const request = () => requestOfSet(db, ANNA)!;
const take = (answer: SharedExchangeAnswer, sent = request().sent) =>
  takeForSet(db, ANNA, sent, answer, clock);
const answerTo = (rest: Omit<SharedAnswer, "table" | "key">, id = "1", table = "todos") =>
  answerWith({ answers: [{ table, key: { id }, ...rest }] });
const waits = () => request().sent.changes;
const refusals = () => listSharedRefusals(db, ANNA);
const everything = () => [
  storedRow(db, "todos", "1"),
  storedRow(db, "todos", "2"),
  storedRow(db, "results", "1"),
  readSharedCopy(db, APP, SET),
  refusals(),
];

describe("a request", () => {
  it("holds the waiting fields alone, the longest waiting change first", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk"), cloudEntry("2", "Salt")] }));
    await anna.updateRow("todos", { id: "2" }, { done: true });
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    await anna.insertRow("results", { id: "9", title: "3 points" });
    const { request: sent } = request();
    expect(sent.sets).toMatchObject([
      {
        id: SET,
        mark: "m1",
        changes: [
          { table: "todos", key: { id: "2" }, added: false, fields: { done: { value: true } } },
          { table: "todos", key: { id: "1" }, added: false, fields: { title: { value: "Bread" } } },
          { table: "results", key: { id: "9" }, added: true },
        ],
      },
    ]);
    expect(Object.keys(sent.sets[0]!.changes[0]!.fields)).toEqual(["done"]);
    expect(JSON.stringify(sent)).not.toContain("created_by");
  });

  it("holds a limited number and size of changes, and one large change in every case", async () => {
    take(answerWith());
    for (let i = 0; i < SHARED_EXCHANGE_MAX_CHANGES + 5; i += 1) {
      await anna.insertRow("todos", { id: `n${i}`, title: "x" });
    }
    expect(waits()).toHaveLength(SHARED_EXCHANGE_MAX_CHANGES);
    expect(waits()[0]!.key).toEqual({ id: "n0" });
    // Both titles take about 15,000 bytes, and the second one has a third of the characters.
    for (const title of ["x".repeat(15_000), "\u65e5".repeat(5_000)]) {
      for (let i = 0; i < SHARED_EXCHANGE_MAX_CHANGES; i += 1) {
        await anna.updateRow("todos", { id: `n${i}` }, { title });
      }
      expect(waits().length).toBeLessThan(75);
      expect(waits().length).toBeGreaterThan(55);
    }
  });

  it("stays below the 2,500,000 bytes that a request may hold, also with quotation marks alone", async () => {
    take(answerWith());
    for (let i = 0; i < SHARED_EXCHANGE_MAX_CHANGES; i += 1) {
      await anna.insertRow("todos", { id: `n${i}`, title: '"'.repeat(7_500) });
    }
    expect(request().sent.rest).toBe(true);
    // The cloud's function receives a request as a string inside JSON.
    const bytes = JSON.stringify(JSON.stringify(request().request)).length;
    expect(bytes).toBeGreaterThan(2_000_000);
    expect(bytes).toBeLessThan(2_500_000);
  });

  it("goes for the owner of the copy alone, and for an app with a mark", () => {
    request();
    expect(requestOfSet(db, ownerOf("ben"))).toBeNull();
    installShared(db, [sharedTable("todos", "everyone")]);
    expect(requestOfSet(db, ANNA)).toBeNull();
    // An update that took the last mark away took the copy, too.
    expect(readSharedCopy(db, APP, SET)).toBeNull();
    expect(requestOfSet(db, ownerOf("anna", "other"))).toBeNull();
  });
});

describe("an answer", () => {
  it("opens the tables that it names, also while more entries are on their way", () => {
    const access = (table: string) => sharedCopyAccess(db, ANNA, table);
    expect(access("todos")).toBe("not-loaded");
    const { more } = take(
      answerWith({ tables: ["todos"], news: [cloudEntry("1", "Milk")], more: true }),
    );
    expect(more).toBe(true);
    expect(access("todos")).toBe("open");
    expect(access("results")).toBe("not-loaded");
  });

  it("ends the change that it keeps, and changes no time of the entry", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    const { updated_at: read } = storedRow(db, "todos", "1")!;
    const { sent } = request();
    const title = sent.changes[0]!.fields["title"]!.at;
    const entry = cloudEntry("1", "Bread", {
      at: cloudTime(9000),
      times: { title, done: cloudTime(), size: cloudTime(), deleted_at: cloudTime() },
    });
    const kept = {
      ...answerTo({ result: "kept", entry }),
      member: answerWith()["member" as never],
    };
    expect(take(kept as SharedExchangeAnswer, sent)).toEqual({
      changed: false,
      moved: true,
      more: false,
    });
    expect(waits()).toEqual([]);
    expect(storedRow(db, "todos", "1")!["updated_at"]).toBe(read);
    // The same entry comes again as news, and again changes nothing.
    expect(take(answerWith({ news: [entry] })).changed).toBe(false);
    const { changes } = await anna.updateRow(
      "todos",
      { id: "1" },
      { title: "Salt" },
      { ifUpdatedAt: String(read) },
    );
    expect(changes).toBe(1);
  });

  it.each(["kept", "refused"] as const)(
    "brings the whole entry when the change is %s, also fields that the change did not hold",
    async (result) => {
      take(answerWith({ news: [cloudEntry("1", "Milk")] }));
      await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
      const { sent } = request();
      const title = result === "kept" ? "Bread" : "Milk";
      // Ben changed the size meanwhile, and no news of it has come.
      const entry = cloudEntry("1", title, {
        at: cloudTime(9000),
        size: 7,
        times: {
          title: result === "kept" ? sent.changes[0]!.fields["title"]!.at : cloudTime(),
          done: cloudTime(),
          deleted_at: cloudTime(),
        },
      });
      expect(take(answerTo({ result, entry }), sent).changed).toBe(true);
      expect(storedRow(db, "todos", "1")).toMatchObject({ title, size: 7, done: null });
      expect(waits()).toEqual([]);
    },
  );

  it("asks for another request while changes wait that the request did not hold", async () => {
    take(answerWith());
    for (let i = 0; i < SHARED_EXCHANGE_MAX_CHANGES; i += 1) {
      await anna.insertRow("todos", { id: `n${i}`, title: "x" });
    }
    expect(take(answerWith()).more).toBe(false);
    await anna.insertRow("todos", { id: "one more", title: "x" });
    expect(take(answerWith()).more).toBe(true);
    // The cloud puts one of them off, so it goes again.
    const { sent } = request();
    expect(take(answerTo({ result: "later" }, "n0"), { ...sent, rest: false }).more).toBe(true);
  });

  it("keeps the changes that came while the request was under way, for a sync of their own", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    const { sent } = request();
    await anna.updateRow("todos", { id: "1" }, { title: "Salt" });
    await anna.updateRow("todos", { id: "1" }, { done: true });
    const { title } = sent.changes[0]!.fields;
    const entry = cloudEntry("1", "Bread", { at: cloudTime(9000), times: { title: title!.at } });
    expect(take(answerTo({ result: "kept", entry }), sent).more).toBe(false);
    expect(storedRow(db, "todos", "1")).toMatchObject({ title: "Salt", done: 1 });
    expect(Object.keys(waits()[0]!.fields).sort()).toEqual(["done", "title"]);
    // News of another member lies below them, too.
    const news = cloudEntry("1", "Rice", { at: cloudTime(10_000), size: 7 });
    expect(take(answerWith({ news: [news] })).changed).toBe(true);
    expect(storedRow(db, "todos", "1")).toMatchObject({ title: "Salt", done: 1, size: 7 });
  });

  it("shows the true entry after a refusal, and lists the change", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread", done: true });
    const entry = cloudEntry("1", "Milk", { done: true, at: cloudTime(9000) });
    const { changed } = take(
      answerTo({ result: "refused", refused: ["title"], code: "not-author", entry }),
    );
    expect(changed).toBe(true);
    expect(storedRow(db, "todos", "1")).toMatchObject({ title: "Milk", done: 1 });
    expect(waits()).toEqual([]);
    expect(refusals()).toMatchObject([
      { table: "todos", key: { id: "1" }, changes: { title: "Bread" }, code: "not-author" },
    ]);
  });

  it("takes the true values after a refusal, also when a changed program altered no time", async () => {
    const entry = cloudEntry("1", "42 points", {}, "results");
    take(answerWith({ news: [entry] }));
    const waiting = JSON.stringify({ added: false, fields: { title: cloudTime(5) } });
    db.prepare(
      `UPDATE "${sharedCopyTableName(APP, "results")}" SET title = '7 points', _starkeep_waiting = ?`,
    ).run(waiting);
    take(
      answerTo(
        { result: "refused", refused: ["title"], code: "not-author", entry },
        "1",
        "results",
      ),
    );
    expect(storedRow(db, "results", "1")).toMatchObject({ title: "42 points" });
    expect(refusals()).toMatchObject([{ changes: { title: "7 points" } }]);
  });

  it("says each time whether the person may delete any entry", async () => {
    const remove = () => anna.deleteRow("results", { id: "1" });
    const { sets } = answerWith({ news: [cloudEntry("1", "42 points", {}, "results")] }) as {
      sets: [];
    };
    take({ member: [{ id: SET, kind: "everyone", mayDeleteAny: true }], sets });
    take(answerWith());
    await expect(remove()).rejects.toMatchObject({ code: "not-author" });
    take({ member: [{ id: SET, kind: "everyone", mayDeleteAny: true }], sets: [] });
    await remove();
    expect(waits()).toHaveLength(1);
  });

  it("takes a refused new entry away, and keeps what the person tried", async () => {
    take(answerWith());
    await anna.insertRow("todos", { id: "1", title: "Milk", done: null });
    take(answerTo({ result: "refused", code: "invalid", entry: null }));
    expect(storedRow(db, "todos", "1")).toBeUndefined();
    expect(refusals()).toMatchObject([{ changes: { title: "Milk" }, code: "invalid" }]);
    expect(refusals()[0]!.changes).not.toHaveProperty("deleted_at");
  });

  it("sends a refused new entry again as a whole when the person changed it meanwhile", async () => {
    take(answerWith());
    await anna.insertRow("todos", { id: "1", title: "Milk", size: 1 });
    const { sent } = request();
    await anna.updateRow("todos", { id: "1" }, { size: 2 });
    take(answerTo({ result: "refused", code: "entry-too-large", entry: null }), sent);
    expect(waits()).toMatchObject([
      { added: true, fields: { title: { value: "Milk" }, size: { value: 2 } } },
    ]);
    expect(refusals()).toEqual([]);
  });

  it("gives changes with a clock far ahead the cloud's time once, in their order", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk"), cloudEntry("2", "Salt")] }));
    wall += DAY;
    await anna.updateRow("todos", { id: "1" }, { title: "Bread", size: 1 });
    await anna.updateRow("todos", { id: "1" }, { done: true });
    await anna.updateRow("todos", { id: "2" }, { title: "Rice" });
    const { sent } = request();
    await anna.updateRow("todos", { id: "2" }, { done: false });
    const clockAnswers = (now: number, ids = ["1", "2"]) =>
      answerWith({
        answers: ids.map((id) => ({ table: "todos", key: { id }, result: "clock", now })),
      });
    expect(take(clockAnswers(NOW), sent)).toMatchObject({ moved: true, more: true });
    const [first, second] = [waits()[0]!, waits()[1]!];
    const { title, size, done } = first.fields;
    expect(title!.at).toBe(size!.at);
    expect(deserializeHLC(title!.at)).toMatchObject({ wallTime: NOW, counter: 0 });
    expect(done!.at > title!.at).toBe(true);
    // Another container's clock may run behind, and a later change stays the later one.
    expect(second.fields["title"]!.at > done!.at).toBe(true);
    expect(deserializeHLC(second.fields["done"]!.at).wallTime).toBeGreaterThan(NOW + DAY - 1);
    // It keeps the given time of the first entry, which is not too far ahead for it either.
    take(clockAnswers(NOW - 2000, ["2"]));
    const again = waits();
    expect(again.find(({ key }) => key["id"] === "1")!.fields["title"]).toEqual(title);
    const late = again.find(({ key }) => key["id"] === "2")!.fields["done"]!.at;
    expect(late > second.fields["title"]!.at).toBe(true);
    expect(storedRow(db, "todos", "1")).toMatchObject({ title: "Bread", size: 1, done: 1 });
  });

  it("gives a time that the cloud takes, also when another member's clock runs ahead too", async () => {
    const minute = 60_000;
    // The entry took its time from a browser four minutes ahead, and this one runs six ahead.
    take(answerWith({ news: [cloudEntry("1", "Milk", { at: cloudTime(4 * minute) })] }));
    wall += 6 * minute;
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    const { at } = waits()[0]!.fields["title"]!;
    expect(isTooFarAhead(at, NOW)).toBe(true);
    // The cloud counts the change from just after the entry's last one.
    take(answerTo({ result: "clock", now: NOW + 4 * minute + 1 }));
    const given = waits()[0]!.fields["title"]!.at;
    expect(isTooFarAhead(given, NOW)).toBe(false);
    expect(given > cloudTime(4 * minute)).toBe(true);
  });

  it("changes nothing when a later answer has arrived before it", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { done: true });
    // A reinstall starts a new sync while the request of the old one is under way.
    const { sent } = request();
    const newer = cloudEntry("1", "Bread", { at: cloudTime(9000) });
    take(answerWith({ news: [newer], mark: "m3" }));
    const before = everything();
    const older = cloudEntry("1", "Salt", { at: cloudTime(5000) });
    // The overtaken sync goes on with a new request, because its change still waits.
    expect(take(answerWith({ news: [older], mark: "m2" }), sent)).toEqual({
      changed: false,
      moved: true,
      more: true,
    });
    expect(everything()).toEqual(before);
    expect(waits()).toHaveLength(1);
  });

  it("changes nothing when it says that the cloud failed, or names another copy", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    await anna.insertRow("results", { id: "1", title: "3 points" });
    const { sent } = request();
    const before = everything();
    const kept = answerTo({ result: "kept", entry: cloudEntry("1", "other") });
    take({ error: "unavailable" }, sent);
    expect(everything()).toEqual(before);
    take(kept, { ...sent, copyId: "an earlier copy" });
    expect(everything()).toEqual(before);
    takeForSet(db, ownerOf("ben"), sent, kept, clock);
    expect(everything()).toEqual(before);
    // Another set, a result and a change that nobody here knows.
    take({ ...answerWith(), sets: [{ ...answerWith()["sets" as never][0], id: "set-9" }] }, sent);
    take({ member: [{ id: SET, kind: "a kind of later" as never }], sets: [] }, sent);
    expect(everything()).toEqual(before);
    take(answerTo({ result: "postponed" as never }), sent);
    take(answerTo({ result: "later" }), sent);
    take(answerTo({ result: "kept", entry: cloudEntry("7", "x") }, "7"), sent);
    take(answerTo({ result: "kept" }, "1", "unknown"), sent);
    expect(waits()).toEqual(sent.changes);
    expect(everything().slice(0, 3)).toEqual(before.slice(0, 3));
  });

  it("lands whole or not at all", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    const { sent } = request();
    const before = everything();
    const answer = answerWith({
      mark: "m2",
      answers: [
        {
          table: "todos",
          key: { id: "1" },
          result: "refused",
          code: "not-author",
          entry: cloudEntry("1", "Milk", { at: cloudTime(5) }),
        },
      ],
      news: [cloudEntry("2", "Salt"), cloudEntry("1", "3 points", {}, "results")],
    });
    // Count the statements, then stop before each one of them.
    let left = Infinity;
    let count = 0;
    const stopping = {
      exec: (sql: string) => db.exec(sql),
      prepare: (sql: string) => {
        if (/^(insert|update|delete)/.test(sql)) {
          count += 1;
          if (--left < 0) throw new Error("the power went");
        }
        return db.prepare(sql);
      },
    } as unknown as RawDatabase;
    for (let stop = 0; ; stop += 1) {
      left = stop;
      count = 0;
      try {
        takeForSet(stopping, ANNA, sent, answer, clock);
        break;
      } catch {
        expect(everything(), `stopped before change ${stop + 1}`).toEqual(before);
      }
    }
    expect(count).toBeGreaterThan(5);
    expect(refusals()).toHaveLength(1);
    expect(readSharedCopy(db, APP, SET)!.mark).toBe("m2");
    // The answer comes a second time and lands on nothing.
    take(answer, sent);
    expect(refusals()).toHaveLength(1);
  });

  it("takes the entries of a table without its mark, with what waits there", async () => {
    const news = [cloudEntry("1", "Milk"), cloudEntry("1", "3 points", {}, "results")];
    take(answerWith({ news }));
    await anna.insertRow("results", { id: "2", title: "5 points" });
    expect(take(answerWith({ tables: ["todos"] })).changed).toBe(true);
    expect(storedRow(db, "results", "1")).toBeUndefined();
    expect(storedRow(db, "todos", "1")).toBeDefined();
    expect(waits()).toEqual([]);
    // News of a table that the answer does not name stays out.
    take(answerWith({ tables: ["todos"], news: [news[1]!] }));
    expect(storedRow(db, "results", "1")).toBeUndefined();
    // No table left: the set leaves the list, and the copy the browser.
    take({ member: [], sets: [] });
    expect(readSharedCopy(db, APP, SET)).toBeNull();
    expect(storedRow(db, "todos", "1")).toBeUndefined();
  });

  it("takes nothing from a copy whose app was uninstalled meanwhile, nor does the next request", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    const { sent } = request();
    await anna.insertRow("todos", { id: "2", title: "Salt" });
    const before = everything();
    deleteAppSyncableNamespace(db, APP);
    const kept = answerTo({ result: "kept", entry: cloudEntry("1", "Bread") });
    const nothing = { changed: false, moved: false, more: false, unanswered: true };
    expect(take(kept, sent)).toEqual(nothing);
    expect(requestOfSet(db, ANNA)).toBeNull();
    expect(everything()).toEqual(before);
    // The app comes back, and both changes go to the cloud.
    installShared(db, TABLES);
    expect(waits().map(({ key }) => key)).toEqual([{ id: "1" }, { id: "2" }]);
  });

  it("brings nothing back after the copy was deleted, also into a new install", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    const { sent } = request();
    const late = answerWith({ news: [cloudEntry("2", "Salt")] });
    const nothing = { changed: false, moved: false, more: false, unanswered: true };
    deleteAppSyncableNamespace(db, APP);
    dropSharedCopies(db, APP);
    expect(take(late, sent)).toEqual(nothing);
    expect(countSharedCopies(db, APP)).toEqual({ kept: false, tables: [], waiting: 0 });
    installShared(db, TABLES);
    const next = request();
    expect(next.request).toEqual({
      sets: [{ id: SET, mark: null, changes: [] }],
      people: { ids: [] },
    });
    expect(take(late, sent)).toEqual(nothing);
    expect(storedRow(db, "todos", "2")).toBeUndefined();
  });

  it("fills a field that an update of the app has just added", async () => {
    const at = cloudTime();
    const { sent } = request();
    const withDue = cloudEntry("1", "Milk", { due: "tomorrow" });
    take(answerWith({ news: [withDue] }), sent);
    expect(storedRow(db, "todos", "1")).toMatchObject({ title: "Milk", updated_at: at });
    const [results, todos] = TABLES;
    const due = { name: "due", type: "text" } as const;
    installShared(db, [results!, { ...todos!, columns: [...todos!.columns, due] }]);
    expect(request().request.sets[0]!.mark).toBeNull();
    take(answerWith({ news: [withDue] }));
    expect(storedRow(db, "todos", "1")).toMatchObject({ due: "tomorrow", updated_at: at });
  });
});

describe("an update of the app that adds a field", () => {
  const [results, todos] = TABLES;
  const due = { name: "due", type: "text" } as const;
  const addDue = () =>
    installShared(db, [results!, { ...todos!, columns: [...todos!.columns, due] }]);
  const withDue = (id: string) => cloudEntry(id, "Milk", { due: "tomorrow" });

  it("fills the field in every part of a cut answer, and changes no time of an entry", () => {
    const at = cloudTime();
    take(answerWith({ news: [withDue("1"), withDue("2")] }));
    addDue();
    take(answerWith({ news: [withDue("1")], more: true }));
    expect(take(answerWith({ news: [withDue("2")] })).changed).toBe(true);
    expect(storedRow(db, "todos", "1")).toMatchObject({ due: "tomorrow", updated_at: at });
    expect(storedRow(db, "todos", "2")).toMatchObject({ due: "tomorrow", updated_at: at });
    expect(take(answerWith({ news: [withDue("2")] })).changed).toBe(false);
  });

  it("still asks for every entry when an answer was under way during the update", () => {
    take(answerWith({ news: [withDue("1")] }));
    const { sent } = request();
    addDue();
    take(answerWith({ news: [withDue("2")], mark: "m2" }), sent);
    expect(storedRow(db, "todos", "2")).toMatchObject({ due: "tomorrow" });
    expect(request().request.sets[0]!.mark).toBeNull();
  });
});

describe("an answer about other data", () => {
  const data = (id: string) => ({ data: { todos: id, results: id } });
  const ids = () => entries().map((row) => row["id"]);
  const entries = () =>
    db.prepare(`SELECT * FROM "${sharedCopyTableName(APP, "todos")}" ORDER BY id`).all() as Record<
      string,
      unknown
    >[];
  beforeEach(() => {
    take(answerWith({ news: ["1", "2", "3"].map((id) => cloudEntry(id, "Milk")), ...data("a") }));
  });

  it("ends each entry without a waiting change, and takes the news with it", async () => {
    await anna.updateRow("todos", { id: "2" }, { title: "Bread" });
    await anna.insertRow("todos", { id: "9", title: "Eggs" });
    const sent = request().sent;
    const news = [cloudEntry("3", "Rice"), cloudEntry("4", "Salt")];
    const outcome = take(answerWith({ news, mark: "m2", ...data("b") }), sent);
    expect(outcome.changed).toBe(true);
    expect(entries().map(({ id, title }) => `${String(id)} ${String(title)}`)).toEqual([
      "2 Bread",
      "3 Rice",
      "4 Salt",
      "9 Eggs",
    ]);
    // The cloud judges the changes as ever.
    take(answerTo({ result: "refused", code: "missing", entry: null }, "2"));
    expect(refusals()).toMatchObject([{ key: { id: "2" }, changes: { title: "Bread" } }]);
    expect(ids()).toEqual(["3", "4", "9"]);
  });

  it("is heard also when an update of the app has cleared the mark", () => {
    db.exec("UPDATE platform_app_shared_copies SET mark = NULL");
    take(answerWith({ news: [cloudEntry("4", "Salt")], ...data("b") }));
    expect(ids()).toEqual(["4"]);
  });

  it("ends the entries of its own table alone", () => {
    take(answerWith({ news: [cloudEntry("r", "3 points", {}, "results")], ...data("a") }));
    take(answerWith({ data: { todos: "b", results: "a" } }));
    expect(ids()).toEqual([]);
    expect(storedRow(db, "results", "r")).toBeDefined();
  });

  it("says nothing when the cloud is too old to name the data", () => {
    take(answerWith({}));
    expect(ids()).toEqual(["1", "2", "3"]);
    // The cloud's next update names the same data again.
    expect(take(answerWith(data("a"))).changed).toBe(false);
    expect(ids()).toEqual(["1", "2", "3"]);
    take(answerWith(data("b")));
    expect(ids()).toEqual([]);
  });

  it("counts a copy from before the IDs as the first data", () => {
    db.exec("UPDATE platform_app_shared_copies SET data_json = NULL");
    take(answerWith(data("first")));
    expect(ids()).toEqual(["1", "2", "3"]);
    db.exec("UPDATE platform_app_shared_copies SET data_json = NULL");
    take(answerWith(data("b")));
    expect(ids()).toEqual([]);
  });
});

describe("two sets of one app", () => {
  const TEAM = { ...ANNA, setId: "set-team" };
  const member = (id: string): SharedMember =>
    id === SET
      ? { id, kind: "everyone" }
      : { id, kind: "group", can: "owner", owner: "anna", people: [] };
  const team = () =>
    createAppSpecificFactory({
      namespace: { get: (id) => getSharedNamespace(db, id), list: () => [] },
      applier: new SqliteSharedEntryApplier(db, TEAM.setId, ANNA_WRITES, clock),
      clock,
      userId: () => TEAM.setId,
    })({ subjectType: "app", subjectId: APP })!;
  const ANNA_WRITES = { personId: "anna", mayDeleteAny: false };
  /** The answer about one set, for a person who belongs to `members`. */
  const about = (
    setId: string,
    members: readonly string[],
    part: Parameters<typeof answerWith>[0] = {},
  ): SharedExchangeAnswer => ({
    member: members.map(member),
    sets: (answerWith(part) as { sets: { id: string }[] }).sets.map((one) => ({
      ...one,
      id: setId,
    })) as never,
  });
  const takeTeam = (answer: SharedExchangeAnswer) =>
    takeSharedAnswer(db, ANNA, buildSharedRequest(db, ANNA)!.sent, answer, clock);
  const takeSet = (part: Parameters<typeof answerWith>[0]) => takeTeam(about(SET, BOTH, part));
  const keepBread = () =>
    takeSet({
      answers: [
        { table: "todos", key: { id: "1" }, result: "kept", entry: cloudEntry("1", "Bread") },
      ],
    });
  /** Everything of a set: its entries, its record and its refused changes. */
  const all = (owner: typeof ANNA) => [
    ...["todos", "results"].map((table) =>
      db
        .prepare(
          `SELECT * FROM "${sharedCopyTableName(APP, table)}" WHERE _starkeep_set_id = ? ORDER BY id`,
        )
        .all(owner.setId),
    ),
    readSharedCopy(db, APP, owner.setId),
    listSharedRefusals(db, owner),
  ];
  const BOTH = [SET, TEAM.setId];

  // Both sets hold an entry of the same key, a waiting change and a refused one.
  beforeEach(async () => {
    takeSet({ news: [cloudEntry("1", "Milk"), cloudEntry("1", "9", {}, "results")] });
    takeTeam(
      about(TEAM.setId, BOTH, {
        news: [cloudEntry("1", "Plan"), cloudEntry("1", "7", {}, "results")],
      }),
    );
    for (const entries of [anna, team()]) {
      await entries.insertRow("todos", { id: "bad", title: "x" });
    }
    const bad = { table: "todos", key: { id: "bad" }, result: "refused", code: "invalid" } as const;
    for (const id of BOTH) takeTeam(about(id, BOTH, { answers: [{ ...bad, entry: null }] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    await team().updateRow("todos", { id: "1" }, { title: "Trip" });
    expect(all(TEAM)[3]).toHaveLength(1);
  });

  it("go up in one request, the longest waiting change first, under one limit", async () => {
    const { request: both, sent } = buildSharedRequest(db, ANNA)!;
    expect(both.sets.map(({ id, changes }) => [id, changes.length])).toEqual([
      [SET, 1],
      [TEAM.setId, 1],
    ]);
    expect([...sent.sets.keys()]).toEqual([SET, TEAM.setId]);
    for (let n = 0; n < 70; n += 1) await team().insertRow("todos", { id: `t${n}`, title: "x" });
    for (let n = 0; n < 70; n += 1) await anna.insertRow("todos", { id: `a${n}`, title: "x" });
    const full = buildSharedRequest(db, ANNA)!;
    expect(full.request.sets.map(({ changes }) => changes.length)).toEqual([29, 71]);
    expect([...full.sent.sets.values()].map(({ rest }) => rest)).toEqual([true, true]);
  });

  it("take one answer whole or not at all, and keep a put-off change of each apart", () => {
    const { sent } = buildSharedRequest(db, ANNA)!;
    const later = { table: "todos", key: { id: "1" }, result: "later" } as const;
    const part = (id: string, more: Partial<Parameters<typeof answerWith>[0]> = {}) =>
      (about(id, BOTH, { answers: [later], ...more }) as { sets: never[] }).sets[0]!;
    const answer = { ...about(SET, BOTH), sets: [part(SET), part(TEAM.setId)] } as never;
    expect(takeSharedAnswer(db, ANNA, sent, answer, clock)).toMatchObject({ more: true });
    const [{ tried }] = [...sent.sets.values()] as [{ tried: Set<string> }];
    expect(tried.size).toBe(2);
    // The next request of the sync sends the put-off changes last.
    expect(buildSharedRequest(db, ANNA, { tried })!.sent.sets.get(SET)!.changes).toHaveLength(1);

    const before = [all(ANNA), all(TEAM)];
    const broken = [part(SET, { mark: "m9" }), { ...(part(TEAM.setId) as object), news: [null] }];
    const half = { ...about(SET, BOTH), sets: broken } as never;
    expect(() =>
      takeSharedAnswer(db, ANNA, buildSharedRequest(db, ANNA)!.sent, half, clock),
    ).toThrow();
    expect([all(ANNA), all(TEAM)]).toEqual(before);
  });

  it("go up for their own person alone", () => {
    db.exec("UPDATE platform_app_shared_copies SET person_id = 'ben' WHERE set_id = 'set-team'");
    expect(buildSharedRequest(db, ANNA)!.request.sets.map(({ id }) => id)).toEqual([SET]);
    expect(buildSharedRequest(db, { appId: APP, personId: "carla" })).toBeNull();
  });

  it("lose one of them alone when an answer names the other one only", () => {
    const before = all(ANNA);
    // The loss counts as progress, so a sync goes on with the changes of the others.
    expect(takeTeam(about(SET, [SET]))).toEqual({ changed: true, moved: true, more: false });
    expect(all(TEAM)).toEqual([[], [], null, []]);
    expect(all(ANNA)).toEqual(before.with(2, { ...readSharedCopy(db, APP, SET)!, groups: [] }));
    expect(waits()).toMatchObject([{ key: { id: "1" }, fields: { title: { value: "Bread" } } }]);
  });

  it("end with the session, but for the one with a change of the person", () => {
    keepBread();
    expect(waits()).toEqual([]);
    const refused = all(TEAM)[3];
    for (const { id } of listSharedRefusals(db, ANNA)) removeSharedRefusal(db, ANNA, id);
    const waiting = () => requestOfSet(db, TEAM)!.sent.changes;
    const changes = waiting();
    expect(endClosedCopies(db)).toEqual([APP]);
    expect(all(ANNA)).toEqual([[], [], null, []]);
    expect(changes).not.toEqual([]);
    expect(waiting()).toEqual(changes);
    const before = all(TEAM);
    expect(before[3]).toEqual(refused);
    // A second end changes nothing.
    expect(endClosedCopies(db)).toEqual([APP]);
    expect(all(TEAM)).toEqual(before);
  });

  it("keep the list of refused changes alone when no change waits", () => {
    keepBread();
    const refused = listSharedRefusals(db, ANNA);
    expect(refused).toMatchObject([
      { table: "todos", key: { id: "bad" }, changes: { title: "x" }, code: "invalid" },
    ]);
    endClosedCopies(db);
    expect(all(ANNA)).toMatchObject([[], [], { mark: null, loaded: [], groups: null }, refused]);
    // The list is there again with the entries, also for a group.
    takeTeam(about(SET, BOTH, { news: [cloudEntry("1", "Bread")] }));
    takeTeam(about(TEAM.setId, BOTH, { news: [cloudEntry("1", "Plan")] }));
    expect(listSharedRefusals(db, ANNA)).toEqual(refused);
    expect(listSharedRefusals(db, TEAM)).toHaveLength(1);
    // A group that the person lost meanwhile takes its list along.
    endClosedCopies(db);
    takeTeam(about(SET, [SET]));
    expect(listSharedRefusals(db, TEAM)).toEqual([]);
    expect(listSharedRefusals(db, ANNA)).toEqual(refused);
  });

  it("stay through a sign-out while the app is not installed", () => {
    keepBread();
    deleteAppSyncableNamespace(db, APP);
    const before = all(ANNA);
    expect(endClosedCopies(db)).toEqual([]);
    expect(all(ANNA)).toEqual(before);
  });

  it("lose one table of one set when its answer names the other table only", () => {
    const before = all(TEAM);
    takeSet({ tables: ["results"] });
    expect(all(ANNA)[0]).toEqual([]);
    expect(all(ANNA)[1]).toHaveLength(1);
    expect(refusals()).toEqual([]);
    expect(all(TEAM)).toEqual(before);
  });

  it("lose the deleted data of one set alone", () => {
    keepBread();
    takeSet({ news: [cloudEntry("2", "Salt")], data: { todos: "a", results: "a" } });
    takeTeam(about(TEAM.setId, BOTH, { news: [cloudEntry("2", "Map")] }));
    const before = all(TEAM);
    takeSet({ data: { todos: "b", results: "b" } });
    expect(all(ANNA).slice(0, 2)).toEqual([[], []]);
    expect(all(TEAM)).toEqual(before);
  });

  it("stay as they are when an answer comes that the lost set's earlier copy asked for", () => {
    const { sent } = requestOfSet(db, TEAM)!;
    takeTeam(about(SET, [SET]));
    takeTeam(about(SET, BOTH));
    const before = [all(ANNA), all(TEAM)];
    const late = (members: string[]) =>
      about(TEAM.setId, members, { news: [cloudEntry("2", "Late")] });
    takeForSet(db, TEAM, sent, late(BOTH), clock);
    takeForSet(db, TEAM, sent, late([SET]), clock);
    expect([all(ANNA), all(TEAM)]).toEqual(before);
  });

  it("both leave when the cloud refuses the app", () => {
    takeSharedRefusal(db, ANNA);
    expect(all(TEAM)).toEqual([[], [], null, []]);
    expect(all(ANNA).slice(0, 2)).toEqual([[], []]);
    expect(refusals()).toEqual([]);
  });
});

describe("a refusal of the app", () => {
  it("takes the copy away once, and a later answer brings a new one", async () => {
    take(answerWith({ news: [cloudEntry("1", "Milk")] }));
    await anna.updateRow("todos", { id: "1" }, { title: "Bread" });
    const { sent } = request();
    expect(takeSharedRefusal(db, ANNA)).toBe(true);
    expect(takeSharedRefusal(db, ANNA)).toBe(false);
    expect(storedRow(db, "todos", "1")).toBeUndefined();
    expect(sharedCopyAccess(db, ANNA, "todos")).toBe("not-allowed");
    // The answer that was under way belongs to the copy that is gone.
    take(answerTo({ result: "kept", entry: cloudEntry("1", "Bread") }), sent);
    expect(storedRow(db, "todos", "1")).toBeUndefined();
    const next = request();
    expect(next.request).toEqual({
      sets: [{ id: SET, mark: null, changes: [] }],
      people: { ids: [] },
    });
    expect(take(answerWith({ news: [cloudEntry("1", "Milk")] })).changed).toBe(true);
    expect(sharedCopyAccess(db, ANNA, "todos")).toBe("open");
  });

  it("means nothing for an app without a copy", () => {
    installShared(db, [sharedTable("todos", "everyone")], "other");
    expect(takeSharedRefusal(db, ownerOf("anna", "other"))).toBe(false);
  });
});

describe("a table that an update of the app has just marked", () => {
  const GROUPS = ["set-trip", "set-garden"] as const;
  const ofGroups = (name: string) => ({
    ...sharedTable(name, "everyone", true),
    in: "groups" as const,
  });
  /** An answer with one entry in each of these tables of one group. */
  const takeGroup = (id: string, tables: string[], more = false) => {
    const { sent } = buildSharedRequest(db, ANNA)!;
    const news = tables.map((table) => cloudEntry("1", "Milk", {}, table));
    const answer = answerWith({ news, tables, more });
    const [part] = (answer as { sets: object[] }).sets;
    const person = { can: "owner", owner: "anna", people: [] } as const;
    const groups = GROUPS.map((group) => ({ id: group, kind: "group" as const, ...person }));
    const member: SharedMember[] = [{ id: SET, kind: "everyone" }, ...groups];
    takeSharedAnswer(db, ANNA, sent, { member, sets: [{ ...part, id }] as never }, clock);
  };
  const inAllGroups = async (table: string) =>
    (await readGroupsInCopy(db, ANNA, table, {}))!.rows
      .map((row) => `${String(row["group_id"])} ${String(row["title"])}`)
      .sort();
  /** The todos of one group that have a note of the same ID. */
  const withNote = async (setId: string) => {
    const { query } = createAppSpecificFactory({
      namespace: { get: (id) => getSharedNamespace(db, id), list: () => [] },
      applier: new SqliteSharedEntryApplier(db, setId, { personId: "anna" }, clock),
      clock,
      userId: () => setId,
    })({ subjectType: "app", subjectId: APP })!;
    const where = {
      exists: [{ table: "notes", where: { "notes.id": { eq: { col: "todos.id" } } } }],
    };
    const page = await query("todos", queryParamsFrom({ where: JSON.stringify(where) }));
    return page.rows.map((row) => row["title"]);
  };

  it("needs the cloud until its entries arrived, also in a subquery and for all groups", async () => {
    installShared(db, [ofGroups("todos")]);
    // The first answer brings the list, and the next ones the entries of each group.
    for (const id of [GROUPS[0], ...GROUPS]) takeGroup(id, ["todos"]);
    expect(await inAllGroups("todos")).toEqual(["set-garden Milk", "set-trip Milk"]);

    installShared(db, [ofGroups("todos"), ofGroups("notes")]);
    await expect(inAllGroups("notes")).rejects.toThrow("not-loaded");
    await expect(withNote(GROUPS[0])).rejects.toThrow("not-loaded");
    expect(await inAllGroups("todos")).toHaveLength(2);
    takeGroup(GROUPS[0], ["todos", "notes"]);
    await expect(inAllGroups("notes")).rejects.toThrow("not-loaded");
    expect(await withNote(GROUPS[0])).toEqual(["Milk"]);
    takeGroup(GROUPS[1], ["todos", "notes"]);
    expect(await inAllGroups("notes")).toHaveLength(2);
  });

  it("needs the cloud while some of its entries in a group are still on their way", async () => {
    installShared(db, [ofGroups("todos")]);
    for (const id of [GROUPS[0], ...GROUPS]) takeGroup(id, ["todos"]);
    installShared(db, [ofGroups("todos"), ofGroups("notes")]);
    takeGroup(GROUPS[1], ["todos", "notes"]);
    takeGroup(GROUPS[0], ["todos", "notes"], true);
    await expect(inAllGroups("notes")).rejects.toThrow("not-loaded");
    expect(await inAllGroups("todos")).toHaveLength(2);
    takeGroup(GROUPS[0], ["todos", "notes"]);
    expect(await inAllGroups("notes")).toHaveLength(2);
  });
});
