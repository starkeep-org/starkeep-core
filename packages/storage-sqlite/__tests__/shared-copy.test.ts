/**
 * The copy of an app's shared entries on a computer (STA-463): who may open it,
 * what a write stores, and what leaves with it.
 */
import { DatabaseSync } from "node:sqlite";
import {
  COPY_SET_COLUMN,
  COPY_WAITING_COLUMN,
  SHARED_ENTRY_MAX_BYTES,
  createHLCClock,
  type HLCClock,
  deserializeHLC,
} from "@starkeep/protocol-primitives";
import { queryParamsFrom } from "@starkeep/common-data-api";
import type { RawDatabase } from "@starkeep/storage-adapter";
import { beforeEach, describe, expect, it } from "vitest";
import {
  LOCAL_MIGRATIONS,
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  deleteSharedRefusals,
  listSharedRefusals,
  migrateLocalStore,
  removeSharedCopies,
  sharedCopyAccess,
  sharedCopyTableName,
} from "../src/index.js";
import {
  addSharedRefusal,
  keepOnlyTables,
  readSharedCopy,
  startSharedCopy,
  updateSharedCopy,
  whole,
} from "../src/app-syncable/shared-copy.js";
import {
  APP,
  SET,
  entriesOf,
  installShared,
  openCopy,
  openStore,
  ownerOf,
  sharedTable,
  storedRow,
} from "./helpers/shared-copy.js";

const TABLES = [
  sharedTable("results", "author", true),
  sharedTable("todos", "everyone", true),
  sharedTable("notes", "everyone"),
];
const ANNA = { personId: "anna", mayDeleteAny: false };
const BEN = { personId: "ben", mayDeleteAny: false };
const ADMIN = { personId: "carla", mayDeleteAny: true };

let db: RawDatabase;
beforeEach(() => {
  db = openStore();
  installShared(db, TABLES);
});

/** The four functions, on a copy that belongs to this person from each call on. */
const openedBy = (writer: typeof ANNA, clock?: HLCClock): ReturnType<typeof entriesOf> =>
  new Proxy(entriesOf(db, writer, clock), {
    get(entries, name) {
      openCopy(db, writer.personId, APP, writer.mayDeleteAny);
      return Reflect.get(entries, name) as unknown;
    },
  });
const waitingOf = (table: string, id: string) =>
  JSON.parse(String(storedRow(db, table, id)![COPY_WAITING_COLUMN])) as {
    added: boolean;
    fields: Record<string, string>;
  } | null;
const tablesNow = () =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => String((row as { name: string }).name));

describe("who may open the copy", () => {
  const access = (personId: string | null, table = "todos") =>
    sharedCopyAccess(db, { appId: APP, setId: SET, personId }, table);

  it("needs the mark of the table, the owner and a first answer of the cloud", () => {
    expect(access("anna", "notes")).toBe("cloud-required");
    expect(access("anna", "nowhere")).toBe("cloud-required");
    expect(access(null, "notes")).toBe("cloud-required");
    expect(access(null)).toBe("sign-in");
    expect(access("anna")).toBe("not-loaded");
    startSharedCopy(db, ownerOf("anna"));
    expect(access("anna")).toBe("not-loaded");
    updateSharedCopy(db, APP, SET, { loaded: ["todos"] });
    expect(access("anna")).toBe("open");
    expect(access("anna", "results")).toBe("not-loaded");
    expect(access("ben")).toBe("sign-in");
    expect(access(null)).toBe("sign-in");
    removeSharedCopies(db, APP, ownerOf("anna"));
    expect(access("anna")).toBe("not-allowed");
  });

  it("is asked by each read and each write, and nothing lands on a closed copy", async () => {
    const closed = async (writer: typeof ANNA, access: string) => {
      const entries = entriesOf(db, writer);
      const error = expect.objectContaining({ name: "SharedCopyClosedError", access }) as Error;
      await expect(entries.insertRow("todos", { id: "1", title: "x" })).rejects.toEqual(error);
      await expect(entries.updateRow("todos", { id: "1" }, { title: "y" })).rejects.toEqual(error);
      await expect(entries.deleteRow("todos", { id: "1" })).rejects.toEqual(error);
      await expect(entries.query("todos", {})).rejects.toEqual(error);
    };
    await closed(ANNA, "not-loaded");
    openCopy(db, "anna");
    await closed(BEN, "sign-in");
    removeSharedCopies(db, APP, ownerOf("anna"));
    await closed(ANNA, "not-allowed");
    expect(storedRow(db, "todos", "1")).toBeUndefined();
  });

  it("creates a table on this computer for a marked one alone", () => {
    const names = tablesNow();
    expect(names).toContain(sharedCopyTableName(APP, "todos"));
    expect(names).not.toContain(sharedCopyTableName(APP, "notes"));
  });

  it("asks for every entry again after an update of the app that changed a shared table", () => {
    startSharedCopy(db, ownerOf("anna"));
    updateSharedCopy(db, APP, SET, { mark: "m", loaded: ["todos"] });
    installShared(db, TABLES);
    expect(readSharedCopy(db, APP, SET)!.mark).toBe("m");
    installShared(db, [...TABLES.slice(0, 2), sharedTable("notes", "everyone", true)]);
    expect(readSharedCopy(db, APP, SET)).toMatchObject({ mark: null, loaded: ["todos"] });
  });
});

describe("a write", () => {
  it("stores the values and the waiting fields together", async () => {
    const anna = openedBy(ANNA);
    await anna.insertRow("todos", { id: "1", title: "Milk", done: true });
    const added = storedRow(db, "todos", "1")!;
    expect(added).toMatchObject({
      [COPY_SET_COLUMN]: SET,
      title: "Milk",
      done: 1,
      size: null,
      created_by: "anna",
      node_id: "computer",
      deleted_at: null,
    });
    const at = String(added["updated_at"]);
    const first = waitingOf("todos", "1")!;
    expect(first.added).toBe(true);
    expect(first.fields).toMatchObject({ title: at, done: at });
    // Nobody set the size, so nothing about it waits.
    expect(first.fields).not.toHaveProperty("size");

    await openedBy(BEN).updateRow("todos", { id: "1" }, { title: "Bread" });
    const later = String(storedRow(db, "todos", "1")!["updated_at"]);
    expect(later > at).toBe(true);
    expect(waitingOf("todos", "1")).toMatchObject({
      added: true,
      fields: { title: later, done: at },
    });
    expect(storedRow(db, "todos", "1")!["created_by"]).toBe("anna");

    await anna.deleteRow("todos", { id: "1" });
    const gone = storedRow(db, "todos", "1")!;
    expect(gone["deleted_at"]).toBe(gone["updated_at"]);
    expect(waitingOf("todos", "1")!.fields["deleted_at"]).toBe(gone["updated_at"]);
    const page = await anna.query("todos", queryParamsFrom({}));
    expect(page).toMatchObject({ rows: [] });
  });

  it("reads like the cloud, without the copy's own columns", async () => {
    const anna = openedBy(ANNA);
    await anna.insertRow("todos", { id: "1", title: "Milk", done: false });
    const page = await anna.query("todos", queryParamsFrom({}));
    expect(page.mode === "rows" && page.rows).toEqual([
      {
        id: "1",
        title: "Milk",
        done: false,
        size: null,
        created_by: "anna",
        updated_at: expect.any(String),
        node_id: "computer",
        deleted_at: null,
      },
    ]);
    for (const column of [COPY_SET_COLUMN, COPY_WAITING_COLUMN]) {
      const where = JSON.stringify({ [column]: "x" });
      await expect(anna.query("todos", queryParamsFrom({ where })), column).rejects.toThrow();
    }
  });

  it("follows the rule of the table, and an admin deletes alone (APP-DATA-983, APP-DATA-993)", async () => {
    await openedBy(ANNA).insertRow("results", { id: "1", title: "42 points" });
    const before = storedRow(db, "results", "1");
    const refused = { code: "not-author" };
    const ben = openedBy(BEN);
    const admin = openedBy(ADMIN);
    for (const write of [
      () => ben.updateRow("results", { id: "1" }, { title: "0" }),
      () => ben.deleteRow("results", { id: "1" }),
      () => ben.insertRow("results", { id: "1", title: "0" }),
      () => admin.updateRow("results", { id: "1" }, { title: "0" }),
    ]) {
      await expect(write()).rejects.toMatchObject(refused);
    }
    expect(storedRow(db, "results", "1")).toEqual(before);
    await admin.deleteRow("results", { id: "1" });
    expect(storedRow(db, "results", "1")!["deleted_at"]).not.toBeNull();
  });

  it("keeps an entry below its limit, and names the columns exactly (APP-DATA-992)", async () => {
    const anna = openedBy(ANNA);
    const title = "x".repeat(SHARED_ENTRY_MAX_BYTES + 1);
    await expect(anna.insertRow("todos", { id: "1", title })).rejects.toMatchObject({
      code: "entry-too-large",
    });
    // The two columns of the copy take no room of the entry.
    await anna.insertRow("todos", { id: "2", title: "x".repeat(SHARED_ENTRY_MAX_BYTES - 1) });
    await anna.updateRow("todos", { id: "2" }, { title: "y".repeat(SHARED_ENTRY_MAX_BYTES - 1) });
    for (const name of ["Title", "due", COPY_WAITING_COLUMN, COPY_SET_COLUMN, "Created_By"]) {
      await expect(anna.updateRow("todos", { id: "2" }, { [name]: "x" }), name).rejects.toThrow(
        /not a column/,
      );
    }
    await expect(anna.insertRow("notes", { id: "1", title: "x" })).rejects.toThrow();
  });

  it("takes its conditions from the entry here", async () => {
    const anna = openedBy(ANNA);
    await anna.insertRow("todos", { id: "1", title: "Milk" });
    const { updated_at: read } = storedRow(db, "todos", "1") as { updated_at: string };
    const patch = (ifUpdatedAt: string) =>
      anna.updateRow("todos", { id: "1" }, { title: "Salt" }, { ifUpdatedAt });
    expect(await patch("000000000001:0000:x")).toMatchObject({ changes: 0 });
    expect(await patch(read)).toMatchObject({ changes: 1 });
    expect(await patch(read)).toMatchObject({ changes: 0 });
    expect(
      await anna.insertRow("todos", { id: "1", title: "x" }, { ifAbsent: true }),
    ).toMatchObject({ changes: 0 });
    expect(await anna.updateRow("todos", { id: "9" }, { title: "x" })).toMatchObject({
      changes: 0,
    });
  });

  it("takes a time after the entry's last change, also with a slow clock", async () => {
    await openedBy(ANNA).insertRow("todos", { id: "1", title: "Milk" });
    const slow = createHLCClock({ nodeId: "slow", wallClockFunction: () => 1000 });
    const before = String(storedRow(db, "todos", "1")!["updated_at"]);
    await openedBy(BEN, slow).updateRow("todos", { id: "1" }, { title: "Bread" });
    const after = String(storedRow(db, "todos", "1")!["updated_at"]);
    expect(after > before).toBe(true);
    expect(deserializeHLC(after).nodeId).toBe("slow");
  });

  it("never meets the tables that sync as the person's own rows (SYNC-1008)", async () => {
    await openedBy(ANNA).insertRow("todos", { id: "1", title: "Milk" });
    const namespaces = new SqliteAppSyncableNamespaceStore(db);
    expect(namespaces.get(APP)!.tables).toEqual([]);
    const personal = new SqliteAppSyncableApplier(db, namespaces);
    expect(await personal.bucketDigest(APP, "todos")).toEqual([]);
    expect(await personal.getNodeWatermarks(APP, "todos")).toEqual({});
  });
});

describe("what leaves", () => {
  const refuse = (table: string) =>
    addSharedRefusal(db, ownerOf("anna"), {
      table,
      key: { id: "1" },
      changes: { title: "x" },
      code: "not-author",
      refusedAt: "2026-12-29T00:00:00.000Z",
    });
  beforeEach(async () => {
    startSharedCopy(db, ownerOf("anna"));
    updateSharedCopy(db, APP, SET, { mark: "m", loaded: ["results", "todos"] });
    for (const table of ["results", "todos"]) {
      await entriesOf(db, ANNA).insertRow(table, { id: "1", title: "x" });
      refuse(table);
    }
  });

  it("is every entry and every refused change of the app, and nothing of another app", async () => {
    installShared(db, TABLES, "other");
    openCopy(db, "anna", "other");
    await entriesOf(db, ANNA, undefined, "other").insertRow("todos", { id: "1", title: "theirs" });
    const { copyId } = readSharedCopy(db, APP, SET)!;
    removeSharedCopies(db, APP, ownerOf("anna"));
    expect(storedRow(db, "todos", "1")).toBeUndefined();
    expect(storedRow(db, "results", "1")).toBeUndefined();
    expect(listSharedRefusals(db, ownerOf("anna"))).toEqual([]);
    const now = readSharedCopy(db, APP, SET)!;
    expect(now).toMatchObject({ mark: null, loaded: [], notAllowed: true });
    expect(now.copyId).not.toBe(copyId);
    const theirs = db.prepare(`SELECT title FROM "${sharedCopyTableName("other", "todos")}"`).all();
    expect(theirs).toEqual([{ title: "theirs" }]);
    removeSharedCopies(db, APP);
    expect(readSharedCopy(db, APP, SET)).toBeNull();
    expect(readSharedCopy(db, "other", SET)).not.toBeNull();
  });

  it("is one table alone when only this one lost its mark (APP-LIFE-1003)", () => {
    keepOnlyTables(db, APP, ["todos"]);
    expect(storedRow(db, "results", "1")).toBeUndefined();
    expect(storedRow(db, "todos", "1")).toBeDefined();
    expect(listSharedRefusals(db, ownerOf("anna")).map((r) => r.table)).toEqual(["todos"]);
    keepOnlyTables(db, APP, []);
    expect(storedRow(db, "todos", "1")).toBeUndefined();
    expect(listSharedRefusals(db, ownerOf("anna"))).toEqual([]);
  });

  it("is a refused change that its person has seen, and nobody else's", () => {
    const [first, second] = listSharedRefusals(db, ownerOf("anna"));
    expect(first).toMatchObject({ key: { id: "1" }, changes: { title: "x" }, code: "not-author" });
    expect(listSharedRefusals(db, ownerOf("ben"))).toEqual([]);
    deleteSharedRefusals(db, ownerOf("ben"), [first!.id]);
    deleteSharedRefusals(db, ownerOf("anna"), [first!.id, "unknown"]);
    expect(listSharedRefusals(db, ownerOf("anna"))).toEqual([second]);
  });

  it("goes whole or not at all", () => {
    const before = [storedRow(db, "todos", "1"), readSharedCopy(db, APP, SET)];
    const stopping = {
      exec: (sql: string) => db.exec(sql),
      prepare: (sql: string) => {
        if (/insert into "platform_app_shared_copies"/.test(sql)) throw new Error("the power went");
        return db.prepare(sql);
      },
    } as unknown as RawDatabase;
    expect(() => removeSharedCopies(stopping, APP, ownerOf("anna"))).toThrow("the power went");
    expect([storedRow(db, "todos", "1"), readSharedCopy(db, APP, SET)]).toEqual(before);
    db.exec("BEGIN");
    whole(db, () => keepOnlyTables(db, APP, []));
    db.exec("ROLLBACK");
    expect(storedRow(db, "todos", "1")).toBeDefined();
  });
});

describe("migration 0005_app_shared_copies", () => {
  it("adds the places for copies, and keeps the registry as it was", () => {
    const old = new DatabaseSync(":memory:");
    migrateLocalStore(old as never, { migrations: LOCAL_MIGRATIONS.filter((m) => m.id < "0005") });
    old.exec(`INSERT INTO platform_app_syncable_namespaces (app_id, tables_json, files_enabled)
      VALUES ('photos', '[]', 1)`);
    const { ran } = migrateLocalStore(old as never, { migrations: LOCAL_MIGRATIONS });
    expect(ran).toEqual(["0005_app_shared_copies"]);
    expect(old.prepare("SELECT * FROM platform_app_syncable_namespaces").all()).toMatchObject([
      { app_id: "photos", tables_json: "[]", files_enabled: 1, shared_tables_json: null },
    ]);
    const open = old as unknown as RawDatabase;
    expect(readSharedCopy(open, "photos", SET)).toBeNull();
    installShared(open, TABLES, "photos");
    startSharedCopy(open, ownerOf("anna", "photos"));
    expect(readSharedCopy(open, "photos", SET)).toMatchObject({ personId: "anna", mark: null });
  });
});
