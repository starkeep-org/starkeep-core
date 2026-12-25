/**
 * A member's computers and cloud do not update at one time. These tests sync a
 * version that records when each field of an app's row changed with one from
 * before. The old side is the sync harness's store, which keeps a row's columns
 * and nothing that travels beside them, as those versions do.
 */
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createDataRecord, createHLCClock, serializeHLC } from "@starkeep/protocol-primitives";
import { MockDatabaseAdapter, MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import {
  SqliteAppSyncableApplier,
  SqliteAppSyncableNamespaceStore,
  appSyncableTableName,
  initializeLocalSchema,
  registerAppSyncableNamespace,
} from "@starkeep/storage-sqlite";
import {
  createInProcessSyncTransport,
  createSyncEngine,
  type SyncTransport,
} from "@starkeep/sync-engine";
import { createMemorySyncStateStore } from "../../../sync-engine/__tests__/sync-test-harness/memory-sync-state.js";
import {
  FILE_RECORDS_TABLE,
  makeMockAppSource,
} from "../../../sync-engine/__tests__/sync-test-harness/mock-app-source.js";

const COLUMN = "_starkeep_field_hlcs";
const COLUMNS = [
  { name: "id", type: "text", primaryKey: true, notNull: true },
  { name: "title", type: "text" },
  { name: "done", type: "text" },
] as const;

type Row = Record<string, unknown>;

function newStore() {
  const db = new DatabaseSync(":memory:");
  initializeLocalSchema(db);
  registerAppSyncableNamespace(db, "todo", {
    files: true,
    tables: [{ name: "todos", columns: COLUMNS }],
  } as never);
  const namespaces = new SqliteAppSyncableNamespaceStore(db);
  const read = db.prepare(`SELECT * FROM ${appSyncableTableName("todo", "todos")}`);
  return {
    source: { namespaces, applier: new SqliteAppSyncableApplier(db, namespaces) },
    rows: () => read.all() as Row[],
  };
}

function oldStore() {
  const { applier, namespaces, rows } = makeMockAppSource("todo", [
    { name: FILE_RECORDS_TABLE, pkColumns: ["id"] },
    { name: "todos", pkColumns: ["id"] },
  ]);
  return { source: { namespaces, applier }, rows: () => [...rows.values()] };
}

let wall = 1_000;

async function node(nodeId: string, version: "new" | "old") {
  const db = new MockDatabaseAdapter();
  const storage = new MockObjectStorageAdapter();
  await db.init();
  await storage.init();
  const clock = createHLCClock({ nodeId, wallClockFunction: () => (wall += 1) });
  const { source, rows } = version === "new" ? newStore() : oldStore();
  return {
    db,
    storage,
    clock,
    source,
    rows,
    /** An app's own write: a new row, or the named fields of a row. */
    async write(op: "insert" | "update", { id, ...fields }: Row) {
      const timestamp = clock.now();
      const changed = { ...fields, updated_at: serializeHLC(timestamp) };
      const entry = { timestamp, appId: "todo", table: "todos" };
      await source.applier.apply(
        op === "insert"
          ? { ...entry, op, row: { id, ...changed, deleted_at: null } }
          : { ...entry, op, row: changed, where: { id } },
        {},
      );
    },
    /** What the app reads. */
    todos: () => rows().map(({ id, title, done }) => ({ id, title, done })),
    /** The fields whose change times the store holds for the row, or null for none. */
    recorded: () => {
      const value = rows()[0]?.[COLUMN];
      return typeof value === "string" ? (JSON.parse(value) as { fields: Row }).fields : null;
    },
  };
}
type Node = Awaited<ReturnType<typeof node>>;

/** Sync from one computer to the cloud. Both directions cross the wire as JSON. */
function computer(local: Node, cloud: Node) {
  const inner = createInProcessSyncTransport({
    databaseAdapter: cloud.db,
    clock: cloud.clock,
    objectStorage: cloud.storage,
    appSyncableSource: cloud.source,
  });
  const overWire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const transport: SyncTransport = {
    ...inner,
    exchange: async (request) => overWire(await inner.exchange(overWire(request))),
  };
  const engine = createSyncEngine({
    localDatabaseAdapter: local.db,
    localObjectStorage: local.storage,
    remoteObjectStorage: cloud.storage,
    transport,
    clock: local.clock,
    syncState: createMemorySyncStateStore(),
    appSyncableSource: local.source,
  });
  return () => engine.sync();
}

it("a computer from before the change times keeps syncing with an updated cloud (SYNC-574)", async () => {
  const cloud = await node("cloud", "new");
  const desktop = await node("desktop", "new");
  const laptop = await node("laptop", "old");
  const syncDesktop = computer(desktop, cloud);
  const syncLaptop = computer(laptop, cloud);

  await desktop.write("insert", { id: "t1", title: "Milk", done: "no" });
  await desktop.write("update", { id: "t1", title: "Oat milk" });
  await syncDesktop();
  expect(cloud.recorded()).toEqual(desktop.recorded());
  expect(desktop.recorded()).not.toBeNull();
  await syncLaptop();
  expect(laptop.todos()).toEqual([{ id: "t1", title: "Oat milk", done: "no" }]);

  await laptop.write("update", { id: "t1", done: "yes" });
  const bytes = new TextEncoder().encode("photo");
  const photo = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: "ab".repeat(32),
      objectStorageKey: "common-data/image/ab/photo",
      mimeType: "image/jpeg",
      sizeBytes: bytes.byteLength,
    },
    laptop.clock,
  );
  await laptop.storage.put(photo.objectStorageKey, bytes, { contentType: "image/jpeg" });
  await laptop.db.put(photo);
  await syncLaptop();
  await syncDesktop();

  const changed = [{ id: "t1", title: "Oat milk", done: "yes" }];
  expect(cloud.todos()).toEqual(changed);
  expect(desktop.todos()).toEqual(changed);
  // The laptop says nothing about its fields, so no older times stay behind.
  expect(cloud.recorded()).toBeNull();
  expect(desktop.recorded()).toBeNull();
  expect((await cloud.db.get(photo.id))?.objectStorageKey).toBe(photo.objectStorageKey);
  expect((await desktop.db.get(photo.id))?.objectStorageKey).toBe(photo.objectStorageKey);
});

it("two updated computers keep syncing through a cloud from before the change times (SYNC-575)", async () => {
  const cloud = await node("cloud", "old");
  const first = await node("first", "new");
  const second = await node("second", "new");
  const syncFirst = computer(first, cloud);
  const syncSecond = computer(second, cloud);

  await first.write("insert", { id: "t1", title: "Milk", done: "no" });
  await syncFirst();
  await syncSecond();
  await first.write("update", { id: "t1", title: "Oat milk" });
  expect(first.recorded()).not.toBeNull();
  await syncFirst();
  await syncSecond();

  const changed = [{ id: "t1", title: "Oat milk", done: "no" }];
  expect(cloud.todos()).toEqual(changed);
  expect(second.todos()).toEqual(changed);
  expect(Object.keys(cloud.rows()[0]!)).not.toContain(COLUMN);
  expect(second.recorded()).toBeNull();
});
