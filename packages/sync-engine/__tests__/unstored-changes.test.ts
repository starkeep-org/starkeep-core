/**
 * What a change that this node cannot store holds back, and what the node says
 * about it.
 */
import { describe, expect, it } from "vitest";
import {
  compareHLC,
  createDataRecord,
  generateId,
  serializeHLC,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { MissingFieldError } from "@starkeep/storage-adapter";
import { FILE_RECORDS_TABLE } from "./sync-test-harness/mock-app-source.js";
import type { AppSyncableColumnInfo } from "../src/types.js";
import { APP_ID, world, type Side, type World } from "./sync-test-harness/repair-world.js";

const PHONE = "phone";
const DISK_ERROR = "NOT NULL constraint failed: record_labels.value";

/** A minute passes before each sync, so each failure counts as a try of its own. */
function device(w: World, page = 100) {
  let now = 0;
  const engine = w.start(page, { monotonicNow: () => now });
  const later = (ms = 60_000) => {
    now += ms;
  };
  const sync = () => {
    later();
    return engine.sync();
  };
  const syncs = async (count: number) => {
    for (let i = 0; i < count; i += 1) await sync();
  };
  return { engine, sync, syncs, later };
}

/** A photo on one side, written by `author` when the side only relays it. */
async function photo(
  side: Side,
  author = side.nodeId,
  { at, name }: { at?: HLCTimestamp; name?: string } = {},
): Promise<StarkeepId> {
  const record = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: APP_ID,
      contentHash: `sha256:${generateId()}`,
      objectStorageKey: "",
      mimeType: "image/jpeg",
      sizeBytes: 0,
      ...(name ? { originalFilename: name } : {}),
    },
    side.clock,
  );
  const updatedAt = at ?? { ...record.updatedAt, nodeId: author };
  await side.db.put({ ...record, createdAt: updatedAt, updatedAt });
  return record.id;
}

async function label(side: Side, recordId: StarkeepId, author: string): Promise<RecordLabel> {
  const at = { ...side.clock.now(), nodeId: author };
  const row: RecordLabel = {
    recordId,
    appId: APP_ID,
    key: "faces",
    value: "Sam",
    recordType: "image/jpeg",
    createdAt: at,
    updatedAt: at,
    nodeId: author,
    deletedAt: null,
  };
  await side.db.putLabel(row);
  return row;
}

/** Makes the device's table refuse every label, until the returned function runs. */
function refuseLabels(side: Side): () => void {
  const put = side.db.putLabel;
  side.db.putLabel = async () => {
    throw new Error(DISK_ERROR);
  };
  return () => void (side.db.putLabel = put);
}

/** Makes the device's app refuse each row that `refuses` picks, until the returned function runs. */
function refuseRows(
  side: Side,
  refuses: (id: unknown) => boolean,
  error = new Error("no such column: mood"),
) {
  const apply = side.applier.apply;
  side.applier.apply = async (entry, ...rest) => {
    if (refuses(entry.row?.["id"])) throw error;
    return apply.call(side.applier, entry, ...rest);
  };
  return () => void (side.applier.apply = apply);
}

/** A row of the app, written by `author`. */
async function row(side: Side, table: string, id: string, author = PHONE): Promise<HLCTimestamp> {
  const timestamp = { ...side.clock.now(), nodeId: author };
  await side.applier.apply({
    appId: APP_ID,
    table,
    op: "insert",
    where: { id },
    row: { id, updated_at: serializeHLC(timestamp), deleted_at: null },
    timestamp,
  });
  return timestamp;
}

const STORIES = { name: "stories", pkColumns: ["id"] };

const holds = async (side: Side, id: StarkeepId) => (await side.db.get(id)) !== null;

describe("a label that this node cannot store", () => {
  it("[SYNC-742] keeps no photo of this node from the cloud, and no other writer's photo from here", async () => {
    const w = await world("drive");
    const { sync } = device(w);
    await label(w.cloud, await photo(w.cloud, PHONE), PHONE);
    refuseLabels(w.local);
    const mine = await photo(w.local);
    const theirs = await photo(w.cloud, "tablet");

    const result = await sync();

    expect(await holds(w.cloud, mine)).toBe(true);
    expect(await holds(w.local, theirs)).toBe(true);
    // The sync still says that something did not arrive.
    expect(result.complete).toBe(false);
  });

  it("stays above its writer's position, also when a page holds nothing but newer rows of the writer", async () => {
    const w = await world("drive");
    const { sync } = device(w, 2);
    const first = await photo(w.cloud, PHONE);
    await sync();
    const refused = await label(w.cloud, first, PHONE);
    const later: StarkeepId[] = [];
    for (let i = 0; i < 6; i += 1) later.push(await photo(w.cloud, PHONE));
    const clear = refuseLabels(w.local);

    for (let i = 0; i < 5; i += 1) {
      await sync();
      const position = (await w.syncState.getWatermarks())[PHONE]!;
      expect(compareHLC(position, refused.updatedAt)).toBeLessThan(0);
    }

    clear();
    await sync();
    expect(await w.local.db.getLabel(first, APP_ID, "faces", "Sam")).not.toBeNull();
    for (const id of later) expect(await holds(w.local, id)).toBe(true);
  });

  it("holds back the photo that its writer changed at the same time", async () => {
    const w = await world("drive");
    const { sync } = device(w);
    const refused = await label(w.cloud, await photo(w.cloud, PHONE), PHONE);
    await photo(w.cloud, PHONE, { at: refused.updatedAt });
    refuseLabels(w.local);

    await sync();

    const position = (await w.syncState.getWatermarks())[PHONE]!;
    expect(compareHLC(position, refused.updatedAt)).toBeLessThan(0);
  });

  it("stays above the start of a repair that asks for it again, until the repair gives up", async () => {
    const w = await world("drive");
    const { engine, sync } = device(w);
    const refused = await label(w.cloud, await photo(w.cloud, PHONE), PHONE);
    await photo(w.cloud, PHONE);
    await sync();
    const labels = (w.local.db as unknown as { labels: Map<string, unknown> }).labels;
    labels.clear();
    const clear = refuseLabels(w.local);

    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 1 });
    for (let i = 0; i < 2; i += 1) {
      await sync();
      const floor = (await w.syncState.getInboundFloors())[PHONE]!;
      expect(compareHLC(floor, refused.updatedAt)).toBeLessThan(0);
    }
    await sync();
    expect(await w.syncState.getInboundFloors()).toEqual({});

    // The next check finds the label missing, and starts the repair again.
    clear();
    await engine.checkNow();
    await sync();
    expect(labels.size).toBe(1);
  });
});

describe("the changes that this node could not store", () => {
  it("[SYNC-735] names the first story when the installed app has no stories", async () => {
    const w = await world("app");
    const { engine, syncs } = device(w);
    w.cloud.declareTable(STORIES);
    const at = await row(w.cloud, "stories", "story-1");
    await row(w.cloud, "stories", "story-2");

    await syncs(2);
    expect(engine.unstoredChanges()).toEqual([]);
    await syncs(1);

    expect(engine.unstoredChanges()).toEqual([
      {
        at,
        change: {
          kind: "appRow",
          appId: APP_ID,
          table: "stories",
          rowId: "story-1",
          fileName: null,
        },
        cause: "app-too-old",
        error: expect.stringContaining('table "stories" not declared'),
        holdsBack: true,
      },
    ]);
  });

  it("[SYNC-736] forgets the story once an update of the app brought the table", async () => {
    const w = await world("app");
    const { engine, syncs } = device(w);
    w.cloud.declareTable(STORIES);
    await row(w.cloud, "stories", "story-1");
    await syncs(3);
    expect(engine.unstoredChanges()).toHaveLength(1);

    w.local.declareTable(STORIES);
    // The entry stands until a sync brought the story.
    expect(engine.unstoredChanges()).toMatchObject([{ cause: "app-too-old" }]);
    await syncs(1);

    expect(engine.unstoredChanges()).toEqual([]);
    expect(w.local.appRows.has(`${APP_ID}::stories::story-1`)).toBe(true);
  });

  /** What the device says of a row with the field "due", which its table lacks. */
  async function withoutDue(declared: readonly string[]) {
    const w = await world("app");
    const { engine, syncs } = device(w);
    const columns = ["id", ...declared].map((name): AppSyncableColumnInfo => {
      return { name, type: "text", notNull: false, primaryKey: name === "id" };
    });
    const tasks = { name: "tasks", pkColumns: ["id"], columns };
    w.cloud.declareTable(tasks);
    w.local.declareTable(tasks);
    await row(w.cloud, "tasks", "a");
    refuseRows(w.local, () => true, new MissingFieldError(APP_ID, "tasks", "due"));
    await syncs(3);
    return engine.unstoredChanges();
  }

  it("[SYNC-737] names a row with a field that the installed app does not declare", async () => {
    expect(await withoutDue([])).toMatchObject([
      { change: { table: "tasks", rowId: "a" }, cause: "app-too-old", holdsBack: false },
    ]);
  });

  it("keeps the error when the database lacks a field that the installed app declares", async () => {
    expect(await withoutDue(["due"])).toMatchObject([
      { cause: "other", error: expect.stringContaining('no field "due"') },
    ]);
  });

  it("[SYNC-738] names the first photo on a full disk, where no position can be saved", async () => {
    const w = await world("drive");
    const { engine, sync } = device(w);
    await photo(w.cloud, PHONE);
    await sync();
    const id = await photo(w.cloud, PHONE, { name: "IMG_2041.jpg" });
    await photo(w.cloud, PHONE);
    const full = async () => {
      throw new Error("database or disk is full");
    };
    Object.assign(w.local.db, { putSnapshot: full, putLabel: full });
    Object.assign(w.syncState, { setWatermarks: full, setPeerWatermarks: full });

    for (let i = 0; i < 3; i += 1) await expect(sync()).rejects.toThrow("disk is full");

    expect(engine.unstoredChanges()).toMatchObject([
      {
        change: { kind: "record", recordId: id, fileName: "IMG_2041.jpg", type: "image/jpeg" },
        cause: "disk-full",
        holdsBack: true,
      },
    ]);
  });

  it("says that newer changes wait only when this device lacks one", async () => {
    const w = await world("drive");
    const { engine, syncs } = device(w, 4);
    const refused = await photo(w.cloud, PHONE);
    const newer = [await photo(w.cloud, PHONE)];
    const put = w.local.db.putSnapshot;
    w.local.db.putSnapshot = async (record, ...rest) => {
      if (record.id === refused) throw new Error("the row does not store");
      return put.call(w.local.db, record, ...rest);
    };
    await syncs(3);
    // A newer photo of the same answer stores beside the refused one.
    expect(await holds(w.local, newer[0]!)).toBe(true);
    expect(engine.unstoredChanges()).toMatchObject([{ holdsBack: false }]);

    // Each answer starts at the refused photo, so the fifth photo never comes.
    for (let i = 0; i < 3; i += 1) newer.push(await photo(w.cloud, PHONE));
    await syncs(1);
    expect(await holds(w.local, newer[3]!)).toBe(false);
    expect(engine.unstoredChanges()).toMatchObject([{ holdsBack: true }]);
  });

  it("[SYNC-739] keeps the error of any other cause, until the change is stored", async () => {
    const w = await world("app");
    const { engine, syncs } = device(w);
    await row(w.cloud, "test_rows", "a");
    const clear = refuseRows(w.local, () => true);
    await syncs(3);
    // The row is the newest of its writer, so nothing waits behind it.
    expect(engine.unstoredChanges()).toMatchObject([
      { cause: "other", error: "no such column: mood", holdsBack: false },
    ]);

    clear();
    await syncs(1);
    expect(engine.unstoredChanges()).toEqual([]);
  });

  it("[SYNC-740] names a photo of one device and a label of another", async () => {
    const w = await world("drive");
    const { engine, sync, syncs } = device(w);
    const labelled = await photo(w.cloud, PHONE);
    await sync();
    await label(w.cloud, labelled, "tablet");
    const refused = await photo(w.cloud, PHONE, { name: "IMG_2041.jpg" });
    refuseLabels(w.local);
    const put = w.local.db.putSnapshot;
    w.local.db.putSnapshot = async (record, ...rest) => {
      if (record.id === refused) throw new Error("the row does not store");
      return put.call(w.local.db, record, ...rest);
    };

    await syncs(3);

    const changes = engine.unstoredChanges().map(({ change }) => change);
    expect(changes).toHaveLength(2);
    expect(changes).toContainEqual({
      kind: "record",
      recordId: refused,
      fileName: "IMG_2041.jpg",
      type: "image/jpeg",
    });
    // The value of a label can be a person's name, and stays out.
    expect(changes).toContainEqual({ kind: "label", recordId: labelled, key: "faces" });
  });

  it("[SYNC-743] keeps a lost change that did not come back, although its repair ended", async () => {
    const w = await world("app");
    const { engine, sync, syncs } = device(w);
    for (const id of ["a", "b", "c"]) await row(w.cloud, "test_rows", id);
    await sync();
    w.local.appRows.delete(`${APP_ID}::test_rows::b`);
    const clear = refuseRows(w.local, (id) => id === "b");
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 1 });

    await syncs(3);
    expect(await w.syncState.getInboundFloors()).toEqual({});
    // No later sync asks for the row, so none of them says anything about it.
    await syncs(2);
    expect(engine.unstoredChanges()).toMatchObject([{ change: { rowId: "b" }, holdsBack: false }]);

    // The next check starts the repair again, and its sync brings the row.
    clear();
    await engine.checkNow();
    await sync();
    expect(engine.unstoredChanges()).toEqual([]);
  });

  it("names both changes of a writer when a lost one fails beside a new one", async () => {
    const w = await world("app");
    const { engine, sync, syncs } = device(w);
    for (const id of ["a", "b", "c"]) await row(w.cloud, "test_rows", id);
    await sync();
    w.local.appRows.delete(`${APP_ID}::test_rows::b`);
    refuseRows(w.local, (id) => id === "b" || id === "d");
    await row(w.cloud, "test_rows", "d");
    await syncs(3);
    await engine.checkNow();
    await syncs(4);

    // A new check asks for the lost change, and keeps the tries of the new one.
    await engine.checkNow();
    const entries = engine
      .unstoredChanges()
      .map(({ change, holdsBack }) => [change.kind === "appRow" && change.rowId, holdsBack]);
    // The new change is missing for a reason of its own, and not because of the lost one.
    expect(entries.sort()).toEqual([
      ["b", false],
      ["d", false],
    ]);
  });

  it("keeps a lost change while a page of the next repair ends below it", async () => {
    const w = await world("app");
    const { engine, sync, syncs } = device(w, 2);
    for (const id of ["a", "b", "c", "d"]) await row(w.cloud, "test_rows", id);
    await sync();
    w.local.appRows.delete(`${APP_ID}::test_rows::c`);
    refuseRows(w.local, (id) => id === "c");
    await engine.checkNow();
    await syncs(4);
    expect(await w.syncState.getInboundFloors()).toEqual({});
    expect(engine.unstoredChanges()).toHaveLength(1);

    // The repair of the next check brings the first two rows in a page of their own.
    await engine.checkNow();
    await sync();
    expect(engine.unstoredChanges()).toMatchObject([{ change: { rowId: "c" } }]);
  });

  it("counts tries within a minute as one, and forgets them at a restart", async () => {
    const w = await world("app");
    const first = device(w);
    await row(w.cloud, "test_rows", "a");
    refuseRows(w.local, () => true);
    for (let i = 0; i < 6; i += 1) {
      first.later(10_000);
      await first.engine.sync();
    }
    expect(first.engine.unstoredChanges()).toEqual([]);
    await first.syncs(2);
    expect(first.engine.unstoredChanges()).toHaveLength(1);

    const second = device(w);
    expect(second.engine.unstoredChanges()).toEqual([]);
    await second.syncs(3);
    expect(second.engine.unstoredChanges()).toHaveLength(1);
  });

  it("forgets a change that a newer version replaced", async () => {
    const w = await world("app");
    const { engine, syncs } = device(w);
    await row(w.cloud, "test_rows", "a");
    let refuses = true;
    refuseRows(w.local, () => refuses);
    await syncs(3);
    expect(engine.unstoredChanges()).toHaveLength(1);

    await row(w.cloud, "test_rows", "a", "tablet");
    refuses = false;
    await syncs(1);
    expect(engine.unstoredChanges()).toEqual([]);
  });

  it("forgets a lost change that a newer version replaced after its repair ended", async () => {
    const w = await world("app");
    const { engine, sync, syncs } = device(w);
    for (const id of ["a", "b", "c"]) await row(w.cloud, "test_rows", id);
    await sync();
    w.local.appRows.delete(`${APP_ID}::test_rows::b`);
    let refuses = true;
    refuseRows(w.local, (id) => refuses && id === "b");
    await engine.checkNow();
    await syncs(3);
    expect(engine.unstoredChanges()).toHaveLength(1);

    // No sync asks for the old version any more, so only the check can tell.
    refuses = false;
    await row(w.cloud, "test_rows", "b", "tablet");
    await sync();
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 0 });
    expect(engine.unstoredChanges()).toEqual([]);
  });

  it("names the file of an app by its name", async () => {
    const w = await world("app");
    const { engine, syncs } = device(w);
    const timestamp = { ...w.cloud.clock.now(), nodeId: PHONE };
    await w.cloud.applier.apply({
      appId: APP_ID,
      table: FILE_RECORDS_TABLE,
      op: "insert",
      where: { id: "f" },
      row: {
        id: "f",
        original_filename: "notes.pdf",
        updated_at: serializeHLC(timestamp),
        deleted_at: null,
      },
      timestamp,
    });
    refuseRows(w.local, () => true);
    await syncs(3);
    expect(engine.unstoredChanges()).toMatchObject([{ change: { fileName: "notes.pdf" } }]);
  });
});

describe("a version that the cloud returns for a pushed row, and that this node cannot store", () => {
  /** This node changed row "a" itself, and an older version of it skipped the phone's later edit. */
  async function missedEdit() {
    const w = await world("app");
    const d = device(w);
    await row(w.local, "test_rows", "a", "L");
    await d.sync();
    await row(w.local, "test_rows", "a", "L");
    const edit = await row(w.cloud, "test_rows", "a");
    await w.syncState.setWatermarks({ ...(await w.syncState.getWatermarks()), [PHONE]: edit });
    return { w, ...d, edit };
  }
  const named = ({ engine }: Pick<ReturnType<typeof device>, "engine">) =>
    engine
      .unstoredChanges()
      .map(({ at, change, holdsBack }) => [change.kind === "appRow" && change.rowId, at, holdsBack])
      .sort();

  it("[SYNC-743] is named after three tries, and goes once a later push brings it", async () => {
    const { w, engine, sync, syncs, edit } = await missedEdit();
    const clear = refuseRows(w.local, (id) => id === "a");
    await syncs(2);
    expect(named({ engine })).toEqual([]);
    await sync();
    expect(named({ engine })).toEqual([["a", edit, false]]);

    // The phone's newer rows arrive beside it, and say nothing about it.
    await row(w.cloud, "test_rows", "b");
    await sync();
    expect(w.local.appRows.has(`${APP_ID}::test_rows::b`)).toBe(true);
    expect(named({ engine })).toEqual([["a", edit, false]]);

    clear();
    await row(w.local, "test_rows", "c", "L");
    await sync();
    expect(engine.unstoredChanges()).toEqual([]);
  });

  it("counts its tries on in the repair that a check starts", async () => {
    const { w, engine, sync, edit } = await missedEdit();
    refuseRows(w.local, (id) => id === "a");
    // The newer row of this node lifts the cloud's position over the older version.
    await row(w.local, "test_rows", "c", "L");
    await sync();
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 1 });
    await sync();
    await sync();
    expect(named({ engine })).toEqual([["a", edit, false]]);
  });

  it("hides no new change of its writer that fails as well", async () => {
    const { w, engine, syncs, edit } = await missedEdit();
    refuseRows(w.local, (id) => id === "a" || id === "b");
    const failing = await row(w.cloud, "test_rows", "b");
    await row(w.cloud, "test_rows", "d");
    await syncs(3);
    expect(named({ engine })).toEqual([
      ["a", edit, false],
      ["b", failing, false],
    ]);
    // The new change still comes with every answer.
    expect((await w.syncState.getWatermarks())[PHONE]).toEqual(edit);
  });
});

describe("a check of an app that lacks a table", () => {
  /** A device whose app has no stories, after three failed tries of the first one. */
  async function withStories() {
    const w = await world("app");
    const d = device(w);
    for (const id of ["a", "b"]) await row(w.cloud, "test_rows", id);
    await d.sync();
    w.cloud.declareTable(STORIES);
    // The newer version has a second new table, which holds no row yet.
    w.cloud.declareTable({ name: "chapters", pkColumns: ["id"] });
    await row(w.cloud, "stories", "story-1");
    await d.syncs(3);
    d.later();
    return { w, ...d };
  }

  it("[SYNC-735] counts the story as missing here, and starts no repair for it", async () => {
    const { w, engine } = await withStories();
    expect(await engine.checkNow()).toMatchObject({
      supported: true,
      settled: true,
      localRows: 2,
      peerRows: 3,
      missingLocally: 1,
      missingAtPeer: 0,
    });
    expect(await w.syncState.getInboundFloors()).toEqual({});
  });

  it("starts no repair for the story when the app holds no row here", async () => {
    const w = await world("app");
    const { engine, syncs, later } = device(w);
    w.cloud.declareTable(STORIES);
    await row(w.cloud, "stories", "story-1");
    await syncs(3);
    later();
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 1 });
    expect(await w.syncState.getInboundFloors()).toEqual({});
  });

  it("brings the first story of a device after the update, although a check asked for later rows", async () => {
    // Each row has a span of its own.
    const w = await world("app", { stepMs: 4 * 86_400_000 });
    const { engine, sync, syncs, later } = device(w, 2);
    w.cloud.declareTable(STORIES);
    await row(w.cloud, "stories", "story-1");
    for (const id of ["a", "b", "c"]) await row(w.cloud, "test_rows", id);
    await syncs(3);
    later();
    // The page holds the story and one row, so the other two count as missing.
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 3 });
    await sync();

    w.local.declareTable(STORIES);
    await syncs(2);
    expect(w.local.appRows.has(`${APP_ID}::stories::story-1`)).toBe(true);
  });

  it("still finds and repairs a loss in a table that both sides have", async () => {
    const { w, engine, sync } = await withStories();
    w.local.appRows.delete(`${APP_ID}::test_rows::a`);
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 2 });
    await sync();
    expect(w.local.appRows.has(`${APP_ID}::test_rows::a`)).toBe(true);
  });

  it.each([
    ["", undefined],
    [", with a field that the app lacked", new MissingFieldError(APP_ID, "test_rows", "due")],
  ])(
    "forgets a lost row that a newer version replaced, also while the story waits%s",
    async (_, error) => {
      const { w, engine, syncs } = await withStories();
      w.local.appRows.delete(`${APP_ID}::test_rows::a`);
      let refuses = true;
      refuseRows(w.local, (id) => refuses && id === "a", error);
      await engine.checkNow();
      await syncs(3);
      const tables = () =>
        engine.unstoredChanges().map(({ change }) => change.kind === "appRow" && change.table);
      expect(tables().sort()).toEqual(["stories", "test_rows"]);

      refuses = false;
      await row(w.cloud, "test_rows", "a", "tablet");
      await syncs(3);
      expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 1 });
      expect(tables()).toEqual(["stories"]);
    },
  );

  it("[SYNC-736] agrees once an update of the app brought the table", async () => {
    const { w, engine } = await withStories();
    w.local.declareTable(STORIES);
    w.local.declareTable({ name: "chapters", pkColumns: ["id"] });
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 0 });
    expect(engine.unstoredChanges()).toEqual([]);
  });

  it("counts beside a table that only the cloud has when a change has a field that the app lacks", async () => {
    const w = await world("app");
    const { engine, syncs, later } = device(w);
    w.cloud.declareTable(STORIES);
    await row(w.cloud, "test_rows", "a");
    refuseRows(w.local, () => true, new MissingFieldError(APP_ID, "test_rows", "due"));
    await syncs(3);
    later();
    expect(await engine.checkNow()).toMatchObject({ settled: true, missingLocally: 1 });
  });

  it("stays unanswered beside a table that only the cloud has when no change names it", async () => {
    const w = await world("app");
    const { engine, syncs, later } = device(w);
    w.cloud.declareTable(STORIES);
    await row(w.cloud, "test_rows", "a");
    refuseRows(w.local, () => true);
    await syncs(3);
    later();
    expect(engine.unstoredChanges()).toMatchObject([{ cause: "other" }]);
    expect(await engine.checkNow()).toMatchObject({ supported: false });
  });
});
