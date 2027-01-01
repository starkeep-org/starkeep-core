/**
 * The watcher, driven directly against a real SDK, a real SQLite database, a real
 * object store on disk, and a real residency manager.
 *
 * `createFileWatchManager` is called here rather than through the server because
 * the live `fs.watch` path coalesces events unpredictably. Most cases drive the
 * *startup* path instead — shut the manager down, change the directory, start a
 * fresh manager over the same database — which is deterministic, is itself one of
 * the paths under test, and reaches the same `ingestFile` the FS events reach. The
 * cases for files that the computer did not report replace the listener and move
 * the clock. The live-event path is covered end to end in `watcher.test.ts`.
 *
 * The SDK, the database and the object store stay real, because a stub of
 * `sdk.data.delete()` would hide a local `unlink` that deletes the record for the
 * whole library. The cloud is a {@link ReplicaProbe} over a second object store,
 * because that is all the cloud is to this code.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  mkdir,
  writeFile,
  utimes,
  rm,
  unlink,
  lstat,
  readdir,
  readlink,
  rename,
  symlink,
  truncate,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  createDataRecord,
  contentAddressedId,
  createHLCClock,
  dataRecordObjectKey,
  DEFAULT_STAND_IN_STANDARDS,
  DEFAULT_SYNC_DOWN_CEILINGS,
  LOCAL_USER_SEGMENT,
  type HLCClock,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { SqliteDatabaseAdapter } from "@starkeep/storage-sqlite";
// Not re-exported from the package index on purpose — it is Node-only.
import { nodeSqliteDriver } from "../../../../packages/storage-sqlite/src/node-driver.js";
import { FsObjectStorageAdapter } from "@starkeep/storage-fs";
import { MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import {
  blobCandidateForRecord,
  createResidencyManager,
  reapDeleted,
  type ReplicaProbe,
  type ResidencyManager,
} from "@starkeep/sync-engine";
import { createStarkeepSdk, type StarkeepSdk } from "@starkeep/sdk";
import {
  planRecordDelete,
  applyRecordDelete,
  planRecordRestore,
  applyRecordRestore,
} from "@starkeep/common-data-api";
import { createFileWatchManager, type FileWatchManager } from "../../watcher.js";
import { uncaughtDuring } from "../helpers.js";

/**
 * Where a test reaches into the watcher's file work. Every call goes on to the
 * real disk. `silent` stands for a computer that drops each file notification:
 * the listener starts and never hears anything, unless a test speaks for it.
 */
const disk = vi.hoisted(() => ({
  silent: false,
  listeners: new Map<string, (event: string, filename: string) => void>(),
  /** The computer's side of each silent listener, where a test raises its error. */
  watchers: new Map<string, { emit: (event: "error", error: Error) => boolean }>(),
  listenersStarted: 0,
  calls: 0,
  listings: [] as string[],
  hashed: [] as string[],
  beforeListing: undefined as ((dir: string) => unknown) | undefined,
  afterListing: undefined as ((dir: string) => unknown) | undefined,
  beforeStat: undefined as ((path: string) => unknown) | undefined,
  /** A returned promise holds the read back until it settles. */
  beforeHash: undefined as ((path: string) => unknown) | undefined,
}));

const inWatchedFolder = (path: unknown): path is string => String(path).includes("wtrack-watch-");

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    watch: (dir: string, options: object, listener: (event: string, name: string) => void) => {
      if (!disk.silent) return real.watch(dir, options, listener as never);
      real.accessSync(dir);
      disk.listeners.set(dir, listener);
      disk.listenersStarted++;
      const watcher = new EventEmitter();
      disk.watchers.set(dir, watcher);
      return Object.assign(watcher, { close: () => disk.listeners.delete(dir) });
    },
    createReadStream: (path: string, ...rest: []) => {
      if (inWatchedFolder(path)) {
        disk.calls++;
        disk.hashed.push(path);
        const held = disk.beforeHash?.(path);
        if (held instanceof Promise) {
          return Readable.from(
            (async function* () {
              await held;
              yield* real.createReadStream(path, ...rest);
            })(),
          );
        }
      }
      return real.createReadStream(path, ...rest);
    },
  };
});

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    readdir: async (dir: string, ...rest: []) => {
      if (!inWatchedFolder(dir)) return real.readdir(dir, ...rest);
      disk.calls++;
      disk.listings.push(dir);
      await disk.beforeListing?.(dir);
      const entries = await real.readdir(dir, ...rest);
      await disk.afterListing?.(dir);
      return entries;
    },
    stat: async (path: string, ...rest: []) => {
      if (inWatchedFolder(path)) {
        disk.calls++;
        await disk.beforeStat?.(path);
      }
      return real.stat(path, ...rest);
    },
  };
});

const WATCH_ID = "w1";
const WATCHER_APP = "starkeep-drive";

interface Node {
  /** The watched directory. */
  dir: string;
  /** Where the database and the object store live. */
  root: string;
  rawDb: DatabaseSync;
  db: SqliteDatabaseAdapter;
  objects: FsObjectStorageAdapter;
  cloud: MockObjectStorageAdapter;
  residency: ResidencyManager;
  probes: ReplicaProbe[];
  sdk: StarkeepSdk;
  clock: HLCClock;
  /**
   * Shut the current manager down and start a fresh one over the same database,
   * object store and residency — one restart, and one pass over the directory.
   */
  restart(): Promise<FileWatchManager>;
  /** The manager started most recently. */
  watcher(): FileWatchManager;
  cleanup(): Promise<void>;
}

async function node(options: { keepOriginals?: boolean; recursive?: boolean } = {}): Promise<Node> {
  const root = await mkdtemp(join(tmpdir(), "wtrack-root-"));
  const dir = await mkdtemp(join(tmpdir(), "wtrack-watch-"));
  const db = new SqliteDatabaseAdapter({
    path: join(root, "data.db"),
    driver: nodeSqliteDriver,
  });
  await db.init();
  const objects = new FsObjectStorageAdapter({ basePath: join(root, "objects") });
  await objects.init();
  const cloud = new MockObjectStorageAdapter();
  await cloud.init();

  const residency = createResidencyManager({
    localDb: db.getRawDatabase(),
    databaseAdapter: db,
    localObjectStorage: objects,
    isCloudNode: false,
    ceilings: DEFAULT_SYNC_DOWN_CEILINGS.desktop,
    ...(options.keepOriginals ? { keepOriginals: true } : {}),
    // The laptop's answer: a watched file is a symlink into the person's folder,
    // so the bytes are borrowed and removing the key frees nothing.
    borrowsBytes: (key) => objects.isAlias(key),
  });
  const probes: ReplicaProbe[] = [{ nodeId: "cloud", storage: cloud }];
  const clock = createHLCClock({ nodeId: "node-a" });
  const sdk = await createStarkeepSdk({
    databaseAdapter: db,
    objectStorageAdapter: objects,
    nodeId: "node-a",
    clock,
    userId: () => LOCAL_USER_SEGMENT,
  });

  let current: FileWatchManager | null = null;
  const self: Node = {
    dir,
    root,
    rawDb: db.getRawDatabase() as unknown as DatabaseSync,
    db,
    objects,
    cloud,
    residency,
    probes,
    sdk,
    clock,
    async restart() {
      await current?.shutdown();
      current = createFileWatchManager({
        sdk,
        userId: () => LOCAL_USER_SEGMENT,
        db: db.getRawDatabase(),
        databaseAdapter: db,
        objectStorageAdapter: objects,
        appId: WATCHER_APP,
        residency,
        probes: () => probes,
        standards: () => DEFAULT_STAND_IN_STANDARDS,
      });
      await current.startWatch({
        id: WATCH_ID,
        directoryPath: dir,
        recursive: options.recursive ?? false,
      });
      return current;
    },
    watcher() {
      if (!current) throw new Error("no watch started yet");
      return current;
    },
    async cleanup() {
      await current?.shutdown();
      await rm(dir, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    },
  };
  return self;
}

/** Put a record's bytes in the cloud with a checksum, so a copy can be proved. */
async function uploadToCloud(n: Node, recordId: string): Promise<void> {
  const record = (await n.db.get(recordId as StarkeepId))!;
  const bytes = (await n.objects.get(record.objectStorageKey))!.data;
  await n.cloud.put(record.objectStorageKey, bytes, {
    checksumSha256: createHash("sha256")
      .update(bytes as unknown as Uint8Array)
      .digest("base64"),
  });
}

/**
 * Shut a manager down and wait for its work to end. The computer can report a
 * change late, and the closed manager would then handle it beside the next
 * manager and link an evicted file again. `recheckRecords` joins the watch's
 * queue at once, and the shutdown then stops new reports before the wait begins.
 */
async function shutdownAndDrain(mgr: FileWatchManager, trackedRecordId: string): Promise<void> {
  const drained = mgr.recheckRecords([trackedRecordId]);
  await mgr.shutdown();
  await drained;
}

/** Delete a record through the same planner every delete path uses. */
async function deleteRecord(n: Node, id: string): Promise<void> {
  const record = (await n.db.get(id as StarkeepId))!;
  const plan = await planRecordDelete(n.db, record);
  if (!plan.ok) throw new Error(String(plan.body.error));
  await applyRecordDelete(n.db, plan, n.clock);
}

/**
 * Restore a record the way a peer's restore arrives: the row changes and nothing
 * on this disk does.
 */
async function restoreRecord(n: Node, id: string): Promise<void> {
  const record = (await n.db.get(id as StarkeepId))!;
  const plan = await planRecordRestore(n.db, record);
  if (!plan.ok) throw new Error(String(plan.body.error));
  await applyRecordRestore(n.db, plan, n.clock);
}

function counts(mgr: FileWatchManager) {
  const s = mgr.getStatus(WATCH_ID)!;
  return { synced: s.syncedFiles, total: s.totalFiles };
}

function recordIdFor(mgr: FileWatchManager, filePath: string): string {
  return mgr.getWatchFiles(WATCH_ID).find((f) => f.filePath === filePath)!.dataRecordId;
}

/** The object store's own entry for a key, for asserting on the link itself. */
function entryPath(n: Node, key: string): string {
  return key.includes("/")
    ? join(n.root, "objects", key)
    : join(n.root, "objects", key.slice(0, 2), key);
}

describe("watch_files tracking table", () => {
  it("keys each file's tracking row by its own path (not the watch id)", async () => {
    // Regression: `upsertTrackingRecord` bound `file_path`/`watch_id` in swapped
    // order, so every file collided on the primary key and one row survived per
    // watch — while `loadTrackingRecords` (WHERE watch_id = ?) matched none.
    const n = await node();
    await writeFile(join(n.dir, "one.txt"), "content-one");
    await writeFile(join(n.dir, "two.txt"), "content-two");
    const mgr = await n.restart();

    const rows = n.rawDb
      .prepare("SELECT file_path, watch_id, library_state FROM watch_files ORDER BY file_path")
      .all() as { file_path: string; watch_id: string; library_state: string }[];
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.file_path)).toEqual([join(n.dir, "one.txt"), join(n.dir, "two.txt")]);
    expect(rows.every((r) => r.watch_id === WATCH_ID)).toBe(true);
    expect(rows.every((r) => r.library_state === "synced")).toBe(true);
    expect(counts(mgr)).toEqual({ synced: 2, total: 2 });

    await n.cleanup();
  });

  it("reloads tracking and restores missing local objects without duplicating records", async () => {
    const n = await node();
    await writeFile(join(n.dir, "a.txt"), "aaa");
    await writeFile(join(n.dir, "b.txt"), "bbb");
    const first = await n.restart();
    const before = first
      .getWatchFiles(WATCH_ID)
      .map((f) => f.dataRecordId)
      .sort();
    expect(before).toHaveLength(2);

    // A fresh local install can keep the record database and the watch table while
    // replacing the object directory. The watched source files are the authoritative
    // local bytes, so the restart restores their object links rather than trusting
    // the tracking row alone.
    await first.shutdown();
    await rm(join(n.root, "objects"), { recursive: true, force: true });
    await n.objects.init();

    const second = await n.restart();
    expect(counts(second)).toEqual({ synced: 2, total: 2 });
    expect(
      second
        .getWatchFiles(WATCH_ID)
        .map((f) => f.dataRecordId)
        .sort(),
    ).toEqual(before);
    for (const id of before) {
      const record = (await n.db.get(id as StarkeepId))!;
      expect(await n.objects.has(record.objectStorageKey)).toBe(true);
    }

    await n.cleanup();
  });

  it("picks up a copy that finishes during the startup scan", async () => {
    const n = await node();
    try {
      const path = join(n.dir, "copy.apk");
      await writeFile(path, "old");
      const first = await n.restart();
      await first.shutdown();
      await writeFile(path, "partial");
      const future = new Date(Date.now() + 30_000);
      await utimes(path, future, future);

      // The deletion check runs after the initial stat and before hashing.
      // Finish the copy there, without relying on fs.watch delivery or timing.
      const get = n.db.get.bind(n.db);
      vi.spyOn(n.db, "get").mockImplementationOnce(async (id) => {
        await writeFile(path, "complete copy");
        return get(id);
      });

      const second = await n.restart();
      expect(counts(second)).toEqual({ synced: 1, total: 1 });
      const record = await n.db.get(recordIdFor(second, path) as StarkeepId);
      expect(record?.contentHash).toBe(createHash("sha256").update("complete copy").digest("hex"));
      expect(record?.sizeBytes).toBe(13);
    } finally {
      await n.cleanup();
    }
  });

  it.each([
    ["a new copy", false],
    ["a copy that puts the old modification time back", true],
  ])("picks up %s that finishes during the first scan", async (_, known) => {
    const n = await node();
    try {
      const path = join(n.dir, "copy.bin");
      const old = new Date(Date.UTC(2026, 0, 1));
      if (known) {
        await writeFile(path, "old");
        await utimes(path, old, old);
        await n.restart();
        await n.watcher().shutdown();
      }
      await writeFile(path, "partial");
      disk.beforeHash = () => {
        disk.beforeHash = undefined;
        writeFileSync(path, "complete copy");
        utimesSync(path, old, old);
      };

      const mgr = await n.restart();
      expect(counts(mgr)).toEqual({ synced: 1, total: 1 });
      const record = await n.db.get(recordIdFor(mgr, path) as StarkeepId);
      expect(record?.contentHash).toBe(createHash("sha256").update("complete copy").digest("hex"));
    } finally {
      disk.beforeHash = undefined;
      await n.cleanup();
    }
  });

  it("does not strand a file as pending when its mtime moved but bytes did not", async () => {
    // The reported "7/8": after a restart, a file whose mtime advanced while the
    // server was down but whose content is identical must settle back to synced.
    // The buggy fast-path left it `pending` forever.
    const n = await node();
    const path = join(n.dir, "target.txt");
    await writeFile(path, "unchanged-bytes");
    const first = await n.restart();
    expect(counts(first)).toEqual({ synced: 1, total: 1 });
    const id = recordIdFor(first, path);

    const future = new Date(Date.now() + 30_000);
    await utimes(path, future, future);

    const second = await n.restart();
    expect(counts(second)).toEqual({ synced: 1, total: 1 });
    expect(recordIdFor(second, path)).toBe(id);

    await n.cleanup();
  });
});

describe("a file leaving a watched folder", () => {
  it("evicts rather than deletes once the cloud copy is proved", async () => {
    const n = await node();
    const path = join(n.dir, "proved.txt");
    await writeFile(path, "bytes-with-a-cloud-copy");
    const first = await n.restart();
    const id = recordIdFor(first, path);
    await uploadToCloud(n, id);
    const key = (await n.db.get(id as StarkeepId))!.objectStorageKey;

    await shutdownAndDrain(first, id);
    await unlink(path);
    const after = await n.restart();

    // The record is untouched. A tombstone here would travel to the cloud and to
    // every other node, so a backup machine whose folder was cleaned would delete
    // the library's only remaining copy of its own backup.
    expect((await n.db.get(id as StarkeepId))!.deletedAt).toBeNull();
    // This node's copy of the bytes is gone, and residency says so. The symlink is
    // removed rather than left dangling, so a later on-demand fetch writes a regular
    // file and `resolvePath` never names a path that is not there.
    expect(await n.objects.has(key)).toBe(false);
    expect(await n.objects.resolvePath(key)).toBeNull();
    expect(n.residency.wasEvicted(key)).toBe(true);
    expect(after.getStatus(WATCH_ID)!.evicted).toEqual([path]);
    expect(after.getStatus(WATCH_ID)!.possiblyLost).toEqual([]);
    // And the bytes are still readable, from the cloud, which is the whole content
    // of the promise `evicted` makes.
    expect(Buffer.from((await n.cloud.get(key))!.data).toString()).toBe("bytes-with-a-cloud-copy");

    await n.cleanup();
  });

  it("changes nothing on disk and reports the file when no cloud copy is proved", async () => {
    // The one new way a person can lose data, and the reason it is reported rather
    // than stated as a state: unlinking a link whose target is already gone would
    // destroy the last reference to the content.
    const n = await node();
    const path = join(n.dir, "unproved.txt");
    await writeFile(path, "bytes-nowhere-else");
    const first = await n.restart();
    const id = recordIdFor(first, path);
    const key = (await n.db.get(id as StarkeepId))!.objectStorageKey;

    await unlink(path);
    const after = await n.restart();

    expect((await n.db.get(id as StarkeepId))!.deletedAt).toBeNull();
    expect((await lstat(entryPath(n, key))).isSymbolicLink()).toBe(true);
    expect(n.residency.wasEvicted(key)).toBe(false);
    expect(after.getStatus(WATCH_ID)!.possiblyLost).toEqual([path]);
    expect(after.getStatus(WATCH_ID)!.evicted).toEqual([]);

    await n.cleanup();
  });

  it("leaves an evicted key alone on the acquisition pass, even keeping originals", async () => {
    // A node with `keepOriginals` set wants every original, so the policy alone
    // would bring the file that the person just deleted straight back down.
    // `considerForAcquisition` also has to ask whether this node let the key go.
    const n = await node({ keepOriginals: true });
    const path = join(n.dir, "kept-originals.jpg");
    await writeFile(path, "jpeg-ish-bytes");
    const first = await n.restart();
    const id = recordIdFor(first, path);
    await uploadToCloud(n, id);
    const record = (await n.db.get(id as StarkeepId))!;

    await shutdownAndDrain(first, id);
    await unlink(path);
    await n.restart();
    expect(n.residency.wasEvicted(record.objectStorageKey)).toBe(true);

    const candidate = blobCandidateForRecord((await n.db.get(id as StarkeepId))!)!;
    expect(await n.residency.considerForAcquisition(candidate)).toBe("unwanted");
    expect(n.residency.deferredCandidates(10)).toEqual([]);

    await n.cleanup();
  });

  it("repairs the dangling link when the file comes back", async () => {
    // `putSymlink` swallowed EEXIST on the reasoning that a content-addressed key
    // guarantees identical content. It does — of the content, and not of a link's
    // target, so `ensureLocalObject` reported "Restored watched object" over a link
    // that still pointed at nothing and the watcher could never fix it.
    const n = await node();
    const path = join(n.dir, "returning.txt");
    await writeFile(path, "bytes-that-return");
    const first = await n.restart();
    const id = recordIdFor(first, path);
    const key = (await n.db.get(id as StarkeepId))!.objectStorageKey;

    // The unproved branch leaves the link in place with its target gone, which is
    // the state this repair exists for.
    await unlink(path);
    await n.restart();
    expect(await n.objects.has(key)).toBe(false);
    expect((await lstat(entryPath(n, key))).isSymbolicLink()).toBe(true);

    await writeFile(path, "bytes-that-return");
    const back = await n.restart();

    expect(await n.objects.has(key)).toBe(true);
    expect((await n.objects.get(key))!.data.toString()).toBe("bytes-that-return");
    expect(back.getStatus(WATCH_ID)!.possiblyLost).toEqual([]);
    expect(counts(back)).toEqual({ synced: 1, total: 1 });

    await n.cleanup();
  });
});

describe("identical files under two names", () => {
  // Two records sharing one content-addressed key, as through every registration
  // route. Matching on content alone used to make them one record or two depending
  // on whether one scan happened to ingest them in parallel.
  it.each([
    ["in one scan", false],
    ["one after the other", true],
  ])("are two records on one key, %s", async (_name, oneAfterTheOther) => {
    const n = await node();
    const a = join(n.dir, "a.jpg");
    const copy = join(n.dir, "copy-of-a.jpg");
    await writeFile(a, "identical-bytes");
    if (oneAfterTheOther) await n.restart();
    await writeFile(copy, "identical-bytes");
    const mgr = await n.restart();

    const [first, second] = [recordIdFor(mgr, a), recordIdFor(mgr, copy)];
    expect(first).not.toBe(second);
    const [recA, recCopy] = [
      (await n.db.get(first as StarkeepId))!,
      (await n.db.get(second as StarkeepId))!,
    ];
    expect(recA.originalFilename).toBe("a.jpg");
    expect(recCopy.originalFilename).toBe("copy-of-a.jpg");
    expect(recCopy.objectStorageKey).toBe(recA.objectStorageKey);

    await n.cleanup();
  });

  it("keeps the bytes when one leaves and the other still supplies them", async () => {
    // One path's departure says nothing about a key the other path still holds.
    const n = await node();
    const a = join(n.dir, "a.jpg");
    const copy = join(n.dir, "copy-of-a.jpg");
    await writeFile(a, "identical-bytes");
    await writeFile(copy, "identical-bytes");
    const first = await n.restart();
    const ids = [recordIdFor(first, a), recordIdFor(first, copy)];
    // Proved cloud copies, so the only thing standing between the key and an
    // eviction is the surviving path.
    for (const id of ids) await uploadToCloud(n, id);
    const key = (await n.db.get(ids[0] as StarkeepId))!.objectStorageKey;

    // Remove whichever path the link names, so the link would dangle if nothing
    // pointed it at the survivor.
    const linked = await readlink(entryPath(n, key));
    const survivor = linked === a ? copy : a;
    await unlink(linked);
    const after = await n.restart();

    expect(await readlink(entryPath(n, key))).toBe(survivor);
    expect((await n.objects.get(key))!.data.toString()).toBe("identical-bytes");
    expect(n.residency.wasEvicted(key)).toBe(false);
    expect(after.getStatus(WATCH_ID)!.evicted).toEqual([linked]);
    expect(counts(after)).toEqual({ synced: 1, total: 2 });

    await n.cleanup();
  });

  // STA-186: the departed path lands on the watch's `evicted` list, which the Local
  // folders dialog shows as "left the folder and are kept in the cloud".
  it.fails(
    "keep both items open on a computer with no cloud, and the departed one is neither possibly lost nor kept in the cloud (LDS-058)",
    async () => {
      const n = await node();
      // A computer with no cloud: nothing to probe, and nothing holds a copy.
      n.probes.splice(0);
      const a = join(n.dir, "a.jpg");
      const copy = join(n.dir, "copy-of-a.jpg");
      await writeFile(a, "identical-bytes");
      await writeFile(copy, "identical-bytes");
      const first = await n.restart();
      const ids = [recordIdFor(first, a), recordIdFor(first, copy)];

      await unlink(a);
      const after = await n.restart();

      for (const id of ids) {
        const record = (await n.db.get(id as StarkeepId))!;
        expect(record.deletedAt).toBeNull();
        expect((await n.objects.get(record.objectStorageKey))!.data.toString()).toBe(
          "identical-bytes",
        );
      }
      const status = after.getStatus(WATCH_ID)!;
      expect(status.possiblyLost).not.toContain(a);
      expect(status.evicted).not.toContain(a);

      await n.cleanup();
    },
  );
});

describe("a file the library already holds", () => {
  it("attaches to the record another app registered under the same name and bytes", async () => {
    // The id is the platform's `(parent, filename, content)` rule, so this file is
    // the record Photos registered. Attaching must not rewrite the row: a fresh
    // `put` over it would reset its version and replace its type and origin app.
    const n = await node();
    const bytes = new TextEncoder().encode("a-photo-from-photos");
    const registered = await n.sdk.data.putWithFile(
      { type: "image/jpeg", originAppId: "photos", originalFilename: "IMG_1.jpg" },
      bytes,
      "image/jpeg",
    );
    const before = (await n.db.get(registered.id as StarkeepId))!;

    const path = join(n.dir, "IMG_1.jpg");
    await writeFile(path, bytes);
    const mgr = await n.restart();

    expect(recordIdFor(mgr, path)).toBe(registered.id);
    expect(await n.db.get(registered.id as StarkeepId)).toEqual(before);
    expect(counts(mgr)).toEqual({ synced: 1, total: 1 });

    await n.cleanup();
  });

  it("is a second record when it carries another name", async () => {
    const n = await node();
    const bytes = new TextEncoder().encode("a-photo-from-photos");
    const registered = await n.sdk.data.putWithFile(
      { type: "image/jpeg", originAppId: "photos", originalFilename: "IMG_1.jpg" },
      bytes,
      "image/jpeg",
    );

    const path = join(n.dir, "renamed.jpg");
    await writeFile(path, bytes);
    const mgr = await n.restart();

    expect(recordIdFor(mgr, path)).not.toBe(registered.id);
    expect((await n.db.get(registered.id as StarkeepId))!.originAppId).toBe("photos");

    await n.cleanup();
  });

  it("does not bring back a deleted record at a path it never tracked", async () => {
    // The resurrection guard covered tracked paths only. A deleted file copied back
    // into the folder mints the tombstone's own id, so it is left out instead, with
    // the same way back a tracked path gets.
    const n = await node();
    const bytes = new TextEncoder().encode("deleted-in-photos");
    const registered = await n.sdk.data.putWithFile(
      { type: "image/jpeg", originAppId: "photos", originalFilename: "IMG_2.jpg" },
      bytes,
      "image/jpeg",
    );
    await deleteRecord(n, registered.id);

    const path = join(n.dir, "IMG_2.jpg");
    await writeFile(path, bytes);
    const mgr = await n.restart();

    expect((await n.db.get(registered.id as StarkeepId))!.deletedAt).not.toBeNull();
    expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([path]);
    expect(recordIdFor(mgr, path)).toBe(registered.id);

    await n.cleanup();
  });
});

describe('"Free up space" over a watched folder', () => {
  it("skips a symlinked key rather than spending a removal on zero bytes", async () => {
    // A watched file is linked into the object store, so its bytes belong to the
    // person's folder: removing the key frees nothing and loses the link. The hook
    // that says so was wired on the phone only.
    const n = await node();
    const path = join(n.dir, "linked.jpg");
    await writeFile(path, "a".repeat(8 * 1024 * 1024));
    const first = await n.restart();
    const id = recordIdFor(first, path);
    await uploadToCloud(n, id);
    const key = (await n.db.get(id as StarkeepId))!.objectStorageKey;

    const report = await n.residency.freeUpSpace({
      bytes: 100 * 1024 * 1024,
      scope: "originals-and-above-ceiling",
      probes: n.probes,
    });
    expect(report.removed.map((r) => r.recordId)).not.toContain(id);
    expect(report.freedBytes).toBe(0);
    expect(await n.objects.has(key)).toBe(true);

    await n.cleanup();
  });
});

/**
 * An app may add the content of a watched file as well. The store then holds a
 * copy of its own where the link was, and lets go of the copy by the rules for any
 * file an app added. The person's file stays out of all of it.
 */
describe("a watched file whose content an app added too", () => {
  /** A watched file with its record, after an app stored the same content. */
  async function addedToo(n: Node, name: string, content: string) {
    const path = join(n.dir, name);
    await writeFile(path, content);
    const id = recordIdFor(await n.restart(), path);
    const key = (await n.db.get(id as StarkeepId))!.objectStorageKey;
    expect(await n.objects.isAlias(key)).toBe(true);
    // What the upload routes call.
    await n.objects.put(key, Buffer.from(content), { contentType: "image/jpeg" });
    expect(await n.objects.isAlias(key)).toBe(false);
    return { path, id, key };
  }

  it("counts as synced, and a restart keeps the copy", async () => {
    const n = await node();
    const { key } = await addedToo(n, "both.txt", "added-twice");
    const after = await n.restart();
    expect(counts(after)).toEqual({ synced: 1, total: 1 });
    expect(await n.objects.isAlias(key)).toBe(false);
    await n.cleanup();
  });

  it("frees the copy by Free up space, keeps the file, and links it again at the next start", async () => {
    const n = await node();
    const content = "a".repeat(8 * 1024 * 1024);
    const { path, id, key } = await addedToo(n, "large.jpg", content);
    // An original goes only when a canonical stand-in can show in its place.
    const original = { ...(await n.db.get(id as StarkeepId))!, fidelity: 6000 };
    await n.db.put({ ...original, canonicalThreshold: 4272 });
    const standInBytes = Buffer.from("the canonical stand-in");
    const standInHash = createHash("sha256").update(standInBytes).digest("hex");
    const standIn = createDataRecord(
      {
        type: "image/avif",
        originAppId: "photos",
        contentHash: standInHash,
        objectStorageKey: `common-data/image/${standInHash.slice(0, 2)}/${standInHash}`,
        sizeBytes: standInBytes.length,
        parentId: id as StarkeepId,
        standInRole: "canonical",
        fidelity: 4272,
        originalFilename: "large.avif",
      },
      n.clock,
    );
    await n.db.put(standIn);
    await n.objects.put(standIn.objectStorageKey, standInBytes);
    await uploadToCloud(n, id);
    await uploadToCloud(n, standIn.id);

    const report = await n.residency.freeUpSpace({
      bytes: content.length,
      scope: "originals-and-above-ceiling",
      probes: n.probes,
    });
    expect(report.removed.map((r) => r.recordId)).toEqual([id]);
    expect(await n.objects.has(key)).toBe(false);
    expect(await readFile(path, "utf8")).toBe(content);

    const after = await n.restart();
    expect(await n.objects.isAlias(key)).toBe(true);
    expect(n.residency.wasEvicted(key)).toBe(false);
    expect(counts(after)).toEqual({ synced: 1, total: 1 });
    await n.cleanup();
  });

  it("opens again after a restore from the Trash", async () => {
    const n = await node();
    const { id, key } = await addedToo(n, "restored.txt", "deleted-and-restored");
    await deleteRecord(n, id);
    await restoreRecord(n, id);
    expect((await n.objects.get(key))!.data.toString()).toBe("deleted-and-restored");
    await n.cleanup();
  });

  it("loses only the copy to the reaper, and Add back links the file again", async () => {
    const n = await node();
    const { path, id, key } = await addedToo(n, "reaped.txt", "deleted-long-ago");
    await deleteRecord(n, id);
    const excluded = await n.restart();
    expect(excluded.getStatus(WATCH_ID)!.excluded).toEqual([path]);

    const report = await reapDeleted(
      {
        databaseAdapter: n.db,
        objectStorage: n.objects,
        borrowsBytes: (k) => n.objects.isAlias(k),
      },
      { retentionDays: 30, nowMs: Date.now() + 31 * 24 * 60 * 60 * 1000 },
    );
    expect(report.reaped.map((r) => r.objectStorageKey)).toEqual([key]);
    expect(await readFile(path, "utf8")).toBe("deleted-long-ago");

    expect(await excluded.addBack(path)).toEqual({ ok: true, recordId: id });
    expect(await n.objects.isAlias(key)).toBe(true);
    expect((await n.objects.get(key))!.data.toString()).toBe("deleted-long-ago");
    await n.cleanup();
  });

  it("goes to the cloud's copy when the file leaves the folder and the cloud holds it", async () => {
    const n = await node();
    const { path, id, key } = await addedToo(n, "left.txt", "in-the-cloud-too");
    await uploadToCloud(n, id);
    await unlink(path);
    const after = await n.restart();
    expect(after.getStatus(WATCH_ID)!.evicted).toEqual([path]);
    expect(await n.objects.has(key)).toBe(false);
    expect(n.residency.wasEvicted(key)).toBe(true);
    await n.cleanup();
  });

  it("still opens when the file leaves the folder and no cloud holds it", async () => {
    const n = await node();
    const { path, key } = await addedToo(n, "left.txt", "in-the-store-only");
    await unlink(path);
    await n.restart();
    expect((await n.objects.get(key))!.data.toString()).toBe("in-the-store-only");
    await n.cleanup();
  });
});

describe("a record the person deleted", () => {
  it("is not re-ingested while its file is still on disk", async () => {
    // Resurrection, which defeated every other deletion behaviour. A record id is a
    // pure function of parent, filename and content hash, so re-ingesting the same
    // file writes the tombstoned row's own id — and `put` upserts every column, so a
    // single call was the whole resurrection with no second write to catch.
    const n = await node();
    const path = join(n.dir, "deleted.txt");
    await writeFile(path, "bytes-the-person-deleted");
    const first = await n.restart();
    const id = recordIdFor(first, path);

    await deleteRecord(n, id);
    const after = await n.restart();

    const record = (await n.db.get(id as StarkeepId))!;
    expect(record.deletedAt).not.toBeNull();
    // Still the delete's own clock reading. A resurrection is a `put`, which would
    // have moved `updated_at` forward and cleared `deleted_at` in the same write —
    // one call was the whole bug.
    expect(record.updatedAt).toEqual(record.deletedAt);
    expect(after.getStatus(WATCH_ID)!.excluded).toEqual([path]);
    expect(counts(after)).toEqual({ synced: 0, total: 1 });

    // And a touch does not change the verdict: the mark is cleared by new *bytes*,
    // which would be a new file and a new id, not by a new mtime.
    const future = new Date(Date.now() + 30_000);
    await utimes(path, future, future);
    const touched = await n.restart();
    expect((await n.db.get(id as StarkeepId))!.deletedAt).not.toBeNull();
    expect(touched.getStatus(WATCH_ID)!.excluded).toEqual([path]);

    await n.cleanup();
  });

  it("ingests new bytes at an excluded path, because they are a new file", async () => {
    const n = await node();
    const path = join(n.dir, "replaced.txt");
    await writeFile(path, "the-deleted-bytes");
    const first = await n.restart();
    const deletedId = recordIdFor(first, path);
    await deleteRecord(n, deletedId);
    const excluded = await n.restart();
    expect(excluded.getStatus(WATCH_ID)!.excluded).toEqual([path]);

    await writeFile(path, "entirely-different-bytes");
    const after = await n.restart();

    const freshId = recordIdFor(after, path);
    expect(freshId).not.toBe(deletedId);
    expect((await n.db.get(freshId as StarkeepId))!.deletedAt).toBeNull();
    expect((await n.db.get(deletedId as StarkeepId))!.deletedAt).not.toBeNull();
    expect(after.getStatus(WATCH_ID)!.excluded).toEqual([]);

    await n.cleanup();
  });

  it("comes back at its original id, with its labels live again", async () => {
    const n = await node();
    const path = join(n.dir, "added-back.txt");
    await writeFile(path, "bytes-coming-back");
    const first = await n.restart();
    const id = recordIdFor(first, path);

    await n.db.upsertLabels([
      {
        recordId: id as StarkeepId,
        appId: "photos",
        key: "favourite",
        value: "",
        recordType: (await n.db.get(id as StarkeepId))!.type,
        hlc: n.clock.now(),
      },
    ]);
    await deleteRecord(n, id);
    const excluded = await n.restart();
    expect(excluded.getStatus(WATCH_ID)!.excluded).toEqual([path]);
    expect(
      (await n.db.getLabelsByRecordIds([id as StarkeepId])).get(id as StarkeepId) ?? [],
    ).toEqual([]);

    const outcome = await excluded.addBack(path);
    // The same id, not a copy: the id names the content, which is what makes the
    // way back exact rather than a second item that looks the same.
    expect(outcome).toEqual({ ok: true, recordId: id });

    const record = (await n.db.get(id as StarkeepId))!;
    expect(record.deletedAt).toBeNull();
    const labels = (await n.db.getLabelsByRecordIds([id as StarkeepId])).get(id as StarkeepId);
    expect(labels?.map((l) => l.key)).toEqual(["favourite"]);
    expect(excluded.getStatus(WATCH_ID)!.excluded).toEqual([]);
    // The bytes are linked again, from the file that never left.
    expect(await n.objects.has(record.objectStorageKey)).toBe(true);

    await n.cleanup();
  });

  it("refuses an add-back for a path that is not excluded", async () => {
    const n = await node();
    const path = join(n.dir, "live.txt");
    await writeFile(path, "still-in-the-library");
    const mgr = await n.restart();

    expect(await mgr.addBack(path)).toMatchObject({ ok: false, status: 409 });
    expect(await mgr.addBack(join(n.dir, "never-seen.txt"))).toMatchObject({
      ok: false,
      status: 404,
    });

    await n.cleanup();
  });
});

describe("a record deleted or restored somewhere else", () => {
  it("marks the path excluded without a filesystem event or a restart", async () => {
    // Another node's delete changes nothing on this disk, so the ingest guard —
    // which runs on an FS event or a scan — never sees it. The watch status read
    // `synced` for a record the library had deleted until the next restart.
    const n = await node();
    const path = join(n.dir, "deleted-elsewhere.txt");
    await writeFile(path, "bytes-deleted-on-another-node");
    const mgr = await n.restart();
    const id = recordIdFor(mgr, path);

    await deleteRecord(n, id);
    // The stale reading the recheck exists to close.
    expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([]);
    expect(counts(mgr)).toEqual({ synced: 1, total: 1 });

    await mgr.recheckRecords([id]);

    expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([path]);
    expect(counts(mgr)).toEqual({ synced: 0, total: 1 });
    // Written down, not just held: the mark is the one thing in this table that
    // cannot be re-derived from the disk.
    const row = n.rawDb
      .prepare("SELECT library_state FROM watch_files WHERE file_path = ?")
      .get(path) as { library_state: string };
    expect(row.library_state).toBe("deleted-from-library");

    await n.cleanup();
  });

  it("puts the file back when the restore arrives from somewhere else", async () => {
    // The direction that was stuck for good: the ingest guard returns early for an
    // excluded path whose bytes have not changed, and `addBack` answered 409 because
    // the record was already live. Identical bytes made touching the file useless
    // too, so the only way out was to remove the watch and add it again.
    const n = await node();
    const path = join(n.dir, "restored-elsewhere.txt");
    await writeFile(path, "bytes-coming-back-from-a-peer");
    const mgr = await n.restart();
    const id = recordIdFor(mgr, path);
    const key = (await n.db.get(id as StarkeepId))!.objectStorageKey;

    await deleteRecord(n, id);
    await mgr.recheckRecords([id]);
    expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([path]);

    await restoreRecord(n, id);
    // The link gone as well, so the assertion below proves the re-ingest ran
    // rather than finding work already done.
    await n.objects.delete(key);

    await mgr.recheckRecords([id]);

    expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([]);
    expect(counts(mgr)).toEqual({ synced: 1, total: 1 });
    expect(recordIdFor(mgr, path)).toBe(id);
    expect(await n.objects.has(key)).toBe(true);

    await n.cleanup();
  });

  it("leaves an evicted path alone, because its file is not on disk", async () => {
    // `evicted` and `possibly-lost` are not statements about the library's opinion
    // of the record, and there is no file to exclude or to re-link.
    const n = await node();
    const path = join(n.dir, "gone-then-deleted.txt");
    await writeFile(path, "bytes-with-a-cloud-copy");
    const first = await n.restart();
    const id = recordIdFor(first, path);
    await uploadToCloud(n, id);
    await unlink(path);
    const mgr = await n.restart();
    expect(mgr.getStatus(WATCH_ID)!.evicted).toEqual([path]);

    await deleteRecord(n, id);
    await mgr.recheckRecords([id]);

    expect(mgr.getStatus(WATCH_ID)!.evicted).toEqual([path]);
    expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([]);

    await n.cleanup();
  });

  it("ignores record ids this watcher does not track", async () => {
    const n = await node();
    await writeFile(join(n.dir, "untouched.txt"), "bytes");
    const mgr = await n.restart();

    await mgr.recheckRecords(["01ZZZZZZZZZZZZZZZZZZZZZZZZ"]);
    await mgr.recheckRecords([]);

    expect(counts(mgr)).toEqual({ synced: 1, total: 1 });

    await n.cleanup();
  });
});

describe("adding back a record that is already live", () => {
  it("succeeds instead of refusing the restore it does not need", async () => {
    // The manual way back has to work when no round announced the restore: a
    // notification can be missed, and `planRecordRestore` refuses a live record.
    const n = await node();
    const path = join(n.dir, "restored-behind-our-back.txt");
    await writeFile(path, "bytes-restored-elsewhere");
    const mgr = await n.restart();
    const id = recordIdFor(mgr, path);
    const key = (await n.db.get(id as StarkeepId))!.objectStorageKey;

    await deleteRecord(n, id);
    await mgr.recheckRecords([id]);
    expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([path]);

    // The restore lands with no recheck behind it, which is the state the person's
    // "add back" click meets.
    await restoreRecord(n, id);
    await n.objects.delete(key);

    expect(await mgr.addBack(path)).toEqual({ ok: true, recordId: id });
    expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([]);
    expect(await n.objects.has(key)).toBe(true);

    await n.cleanup();
  });
});

it("stays up when a store without links gives up on a watched file halfway", async () => {
  const n = await node();
  try {
    await writeFile(join(n.dir, "large.bin"), Buffer.alloc(1024 * 1024, 7));
    Object.assign(n.objects, { putSymlink: undefined });
    vi.spyOn(n.objects, "putStream").mockImplementation(async (_key, body) => {
      const reader = body.getReader();
      await reader.read();
      // The file stream now reads ahead and holds a piece.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const pending = reader.read();
      void reader.cancel();
      await pending;
      throw new Error("the store gave up");
    });
    expect(await uncaughtDuring(async () => void (await n.restart()))).toEqual([]);
    expect(n.objects.putStream).toHaveBeenCalled();
  } finally {
    await n.cleanup();
  }
});

it("stays up when a watched file vanishes before a store without links reads it", async () => {
  const n = await node();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const path = join(n.dir, "vanishes.bin");
    await writeFile(path, "bytes");
    let opened = 0;
    // The first read hashes the file, and the second sends it to the store.
    disk.beforeHash = (file) => {
      if (++opened === 2) unlinkSync(file);
    };
    Object.assign(n.objects, { putSymlink: undefined });
    let failure: unknown;
    vi.spyOn(n.objects, "putStream").mockImplementation(async (_key, body) => {
      // A store may ask the network first, and read the file later.
      await new Promise((resolve) => setTimeout(resolve, 50));
      await body
        .getReader()
        .read()
        .catch((error: unknown) => {
          failure = error;
          throw error;
        });
    });
    expect(await uncaughtDuring(async () => void (await n.restart()))).toEqual([]);
    expect(failure).toMatchObject({ code: "ENOENT" });
  } finally {
    disk.beforeHash = undefined;
    log.mockRestore();
    await n.cleanup();
  }
});

it.skipIf(process.platform === "win32")(
  "leaves no watched file open when a store without links fails before it reads",
  async () => {
    const n = await node();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 20; i++) await writeFile(join(n.dir, `${i}.bin`), `bytes ${i}`);
      Object.assign(n.objects, { putSymlink: undefined });
      const putStream = vi
        .spyOn(n.objects, "putStream")
        .mockRejectedValue(new Error("the store is full"));
      const openFiles = () => readdirSync("/dev/fd").length;
      const before = openFiles();
      await n.restart();
      expect(putStream.mock.calls.length).toBeGreaterThanOrEqual(20);
      await expect.poll(openFiles).toBeLessThan(before + 10);
    } finally {
      log.mockRestore();
      await n.cleanup();
    }
  },
);

describe("files that the computer did not report", () => {
  const MINUTE = 60_000;

  beforeEach(() => {
    disk.silent = true;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.assign(disk, {
      silent: false,
      beforeListing: undefined,
      afterListing: undefined,
      beforeStat: undefined,
      beforeHash: undefined,
    });
    disk.listeners.clear();
    disk.listings.length = 0;
    disk.hashed.length = 0;
  });

  /** Wait until the watcher has touched no file for a while. */
  async function settle(): Promise<void> {
    let seen = -1;
    while (seen !== disk.calls) {
      seen = disk.calls;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** The computer stays awake for this long, and the watcher finishes what it starts. */
  async function awake(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 5 * MINUTE) {
      await vi.advanceTimersByTimeAsync(Math.min(left, 5 * MINUTE));
      await settle();
    }
  }

  /** The clock moves on and no timer fires, as while the computer sleeps. */
  function asleep(ms: number): void {
    vi.setSystemTime(Date.now() + ms);
  }

  async function recordAt(n: Node, path: string) {
    const file = n
      .watcher()
      .getWatchFiles(WATCH_ID)
      .find((f) => f.filePath === path);
    return file?.dataRecordId ? n.db.get(file.dataRecordId as StarkeepId) : null;
  }

  it("brings in a file that arrived after the first scan's listing", async () => {
    const n = await node();
    try {
      await writeFile(join(n.dir, "early.txt"), "early");
      const late = join(n.dir, "late.txt");
      disk.afterListing = async () => {
        disk.afterListing = undefined;
        await writeFile(late, "late");
      };

      const mgr = await n.restart();

      expect(await recordAt(n, late)).toMatchObject({ originalFilename: "late.txt" });
      expect(mgr.getStatus(WATCH_ID)).toMatchObject({
        state: "watching",
        syncedFiles: 2,
        totalFiles: 2,
      });
    } finally {
      await n.cleanup();
    }
  });

  it("brings in a new file without a notification after 10 minutes", async () => {
    const n = await node();
    try {
      const mgr = await n.restart();
      const path = join(n.dir, "new.txt");
      await writeFile(path, "new");

      await awake(11 * MINUTE);

      expect(await recordAt(n, path)).toMatchObject({ originalFilename: "new.txt" });
      expect(counts(mgr)).toEqual({ synced: 1, total: 1 });
    } finally {
      await n.cleanup();
    }
  });

  it("brings in an edit without a notification after 10 minutes", async () => {
    const n = await node();
    try {
      const path = join(n.dir, "edited.txt");
      await writeFile(path, "before");
      await n.restart();
      await writeFile(path, "after the edit");
      const later = new Date(Date.now() + MINUTE);
      await utimes(path, later, later);

      await awake(11 * MINUTE);

      expect((await recordAt(n, path))?.contentHash).toBe(
        createHash("sha256").update("after the edit").digest("hex"),
      );
    } finally {
      await n.cleanup();
    }
  });

  it("brings in a file without a notification a minute after a wake", async () => {
    const n = await node();
    try {
      await n.restart();
      const path = join(n.dir, "around-the-sleep.txt");
      await writeFile(path, "around the sleep");

      // Less than the 10 minutes in all, so only the wake explains the arrival.
      asleep(5 * MINUTE);
      await awake(1.5 * MINUTE);

      expect(await recordAt(n, path)).not.toBeNull();
    } finally {
      await n.cleanup();
    }
  });

  it("recovers a folder that was missing or empty at the start once its files are back", async () => {
    for (const start of ["missing", "empty"]) {
      const n = await node();
      try {
        const known = join(n.dir, "known.txt");
        await writeFile(known, "known");
        const id = recordIdFor(await n.restart(), known);
        await n.watcher().shutdown();
        const away = join(n.root, "away");
        await rename(n.dir, away);
        if (start === "empty") await mkdir(n.dir);
        const mgr = await n.restart();
        expect(mgr.getStatus(WATCH_ID)!.state).toBe(start === "empty" ? "watching" : "error");

        await rm(n.dir, { recursive: true, force: true });
        await rename(away, n.dir);
        await writeFile(join(n.dir, "new.txt"), "new");
        await awake(11 * MINUTE);

        expect(mgr.getStatus(WATCH_ID)).toMatchObject({
          state: "watching",
          error: undefined,
          syncedFiles: 2,
          totalFiles: 2,
          possiblyLost: [],
          evicted: [],
        });
        expect(recordIdFor(mgr, known)).toBe(id);
        expect(disk.listeners.has(n.dir)).toBe(true);
      } finally {
        await n.cleanup();
      }
    }
  });

  describe("looking again only adds", () => {
    /** Everything the watcher knows, stores and reports about the folder. */
    async function everything(n: Node) {
      const rows = n.rawDb.prepare("SELECT * FROM watch_files ORDER BY file_path").all() as {
        data_record_id: string;
      }[];
      return {
        status: n.watcher().getStatus(WATCH_ID),
        files: n.watcher().getWatchFiles(WATCH_ID),
        rows,
        records: await Promise.all(rows.map((r) => n.db.get(r.data_record_id as StarkeepId))),
        links: (await readdir(join(n.root, "objects"), { recursive: true })).sort(),
      };
    }

    async function folderInTheLibrary(cloud: boolean): Promise<Node> {
      const n = await node({ recursive: true });
      await mkdir(join(n.dir, "sub"));
      for (const name of ["a.txt", "b.txt", "sub/c.txt"]) {
        await writeFile(join(n.dir, name), `bytes of ${name}`);
      }
      const mgr = await n.restart();
      expect(counts(mgr)).toEqual({ synced: 3, total: 3 });
      if (cloud) {
        for (const file of mgr.getWatchFiles(WATCH_ID)) await uploadToCloud(n, file.dataRecordId);
      }
      return n;
    }

    const away = (n: Node) => join(n.root, "away");

    /** One hour without the files and then their return, with and without a proved cloud copy. */
    async function expectNoChange(
      leave: (n: Node) => Promise<void>,
      comeBack: (n: Node) => Promise<void>,
    ): Promise<void> {
      for (const cloud of [false, true]) {
        const n = await folderInTheLibrary(cloud);
        try {
          const before = await everything(n);
          disk.listings.length = 0;

          await leave(n);
          await awake(60 * MINUTE);
          expect(disk.listings.length).toBeGreaterThanOrEqual(5);
          expect(await everything(n)).toEqual(before);

          await comeBack(n);
          await awake(11 * MINUTE);
          expect(await everything(n)).toEqual(before);
          for (const record of before.records) {
            const opened = (await n.objects.get(record!.objectStorageKey))!.data;
            expect(
              createHash("sha256")
                .update(opened as Uint8Array)
                .digest("hex"),
            ).toBe(record!.contentHash);
          }
        } finally {
          await n.cleanup();
        }
      }
    }

    it("changes nothing for an hour while the folder is gone", () =>
      expectNoChange(
        (n) => rename(n.dir, away(n)),
        (n) => rename(away(n), n.dir),
      ));

    it("changes nothing for an hour while the folder is empty, as a mount point without its disk", () =>
      expectNoChange(
        async (n) => {
          await rename(n.dir, away(n));
          await mkdir(n.dir);
        },
        async (n) => {
          await rm(n.dir, { recursive: true });
          await rename(away(n), n.dir);
        },
      ));

    it("changes nothing for an hour while the folder cannot be read", () =>
      expectNoChange(
        (n) => chmod(n.dir, 0o000),
        (n) => chmod(n.dir, 0o755),
      ));

    it("changes nothing for an hour while one subfolder cannot be read", () =>
      expectNoChange(
        (n) => chmod(join(n.dir, "sub"), 0o000),
        (n) => chmod(join(n.dir, "sub"), 0o755),
      ));

    /** The folder vanishes at one moment of a comparison, with and without a proved cloud copy. */
    async function expectNoChangeWhenVanishing(arm: (vanish: () => void) => void): Promise<void> {
      for (const cloud of [false, true]) {
        const n = await folderInTheLibrary(cloud);
        try {
          // One edited and one new file, so the comparison has something to read.
          const edited = join(n.dir, "a.txt");
          const later = new Date(Date.now() + MINUTE);
          await writeFile(edited, "an edit that nobody reported");
          await utimes(edited, later, later);
          await writeFile(join(n.dir, "new.txt"), "new");
          const before = await everything(n);

          let vanished = false;
          arm(() => {
            if (!vanished) renameSync(n.dir, away(n));
            vanished = true;
          });
          await awake(11 * MINUTE);

          expect(vanished).toBe(true);
          expect(await everything(n)).toEqual(before);
        } finally {
          Object.assign(disk, {
            afterListing: undefined,
            beforeStat: undefined,
            beforeHash: undefined,
          });
          await n.cleanup();
        }
      }
    }

    it("changes nothing when the folder vanishes after the listing", () =>
      expectNoChangeWhenVanishing((vanish) => {
        disk.afterListing = vanish;
      }));

    it("changes nothing when the folder vanishes after its files are checked", () =>
      expectNoChangeWhenVanishing((vanish) => {
        // The comparison checks four files, and the ingest checks each one again.
        let checks = 0;
        disk.beforeStat = () => {
          if (++checks > 4) vanish();
        };
      }));

    it("changes nothing when the folder vanishes while a file is hashed", () =>
      expectNoChangeWhenVanishing((vanish) => {
        disk.beforeHash = vanish;
      }));

    it.each(["has", "putSymlink"] as const)(
      "keeps every item and reports no loss when the folder vanishes before the store's %s",
      async (step) => {
        for (const cloud of [false, true]) {
          const n = await folderInTheLibrary(cloud);
          try {
            const before = await everything(n);
            const later = new Date(Date.now() + MINUTE);
            await utimes(join(n.dir, "a.txt"), later, later);
            await writeFile(join(n.dir, "b.txt"), "an edit that nobody reported");
            await utimes(join(n.dir, "b.txt"), later, later);
            await writeFile(join(n.dir, "new.txt"), "new");

            let vanished = false;
            const real = n.objects[step].bind(n.objects) as (...args: unknown[]) => unknown;
            const spy = vi.spyOn(n.objects, step).mockImplementation((async (
              ...args: unknown[]
            ) => {
              if (!vanished) renameSync(n.dir, away(n));
              vanished = true;
              return real(...args);
            }) as never);
            await awake(33 * MINUTE);
            spy.mockRestore();

            expect(vanished).toBe(true);
            const nothingLost = { possiblyLost: [], evicted: [], excluded: [] };
            expect(n.watcher().getStatus(WATCH_ID)).toMatchObject(nothingLost);
            for (const record of before.records) {
              expect(await n.db.get(record!.id)).toEqual(record);
            }

            await rename(away(n), n.dir);
            await awake(11 * MINUTE);
            expect(n.watcher().getStatus(WATCH_ID)).toMatchObject({
              syncedFiles: 4,
              totalFiles: 4,
              ...nothingLost,
            });
          } finally {
            await n.cleanup();
          }
        }
      },
    );

    it("keeps the entries of a file that becomes a folder or a link, and of a linked subfolder", async () => {
      for (const cloud of [false, true]) {
        const n = await folderInTheLibrary(cloud);
        try {
          const before = await everything(n);
          await rm(join(n.dir, "a.txt"));
          await mkdir(join(n.dir, "a.txt"));
          for (const name of ["b.txt", "sub"]) {
            await rename(join(n.dir, name), join(n.root, name));
            await symlink(join(n.root, name), join(n.dir, name));
          }
          await awake(22 * MINUTE);
          expect(await everything(n)).toEqual(before);
        } finally {
          await n.cleanup();
        }
      }
    });
  });

  describe("while other things happen", () => {
    const report = (n: Node, name: string) => disk.listeners.get(n.dir)!("change", name);

    it.each([
      ["the next comparison", false],
      ["its last notification", true],
    ])("brings in a file that grows during the hash with %s", async (_, reported) => {
      const n = await node();
      try {
        const known = join(n.dir, "known.txt");
        await writeFile(known, "known");
        const mgr = await n.restart();
        const id = recordIdFor(mgr, known);
        const later = new Date(Date.now() + MINUTE);
        await utimes(known, later, later);
        const fresh = join(n.dir, "fresh.txt");
        await writeFile(fresh, "first half");
        const growing = new Set([known, fresh]);
        disk.beforeHash = (path) => {
          if (!growing.delete(path)) return;
          appendFileSync(path, ", second half");
          if (reported) report(n, path.slice(n.dir.length + 1));
        };

        await awake(11 * MINUTE);
        if (!reported) {
          // The half-read file has no record, and the known one keeps its entry.
          expect(await recordAt(n, fresh)).toBeNull();
          expect(recordIdFor(mgr, known)).toBe(id);
          await awake(11 * MINUTE);
        }

        const digest = (text: string) => createHash("sha256").update(text).digest("hex");
        expect((await recordAt(n, fresh))?.contentHash).toBe(digest("first half, second half"));
        expect((await recordAt(n, known))?.contentHash).toBe(digest("known, second half"));
        expect(counts(mgr)).toEqual({ synced: 2, total: 2 });
      } finally {
        await n.cleanup();
      }
    });

    it("keeps an add-back that settles the path while the comparison reads it", async () => {
      const n = await node();
      try {
        const path = join(n.dir, "left-out.txt");
        await writeFile(path, "deleted");
        const mgr = await n.restart();
        const id = recordIdFor(mgr, path);
        await deleteRecord(n, id);
        await mgr.recheckRecords([id]);
        await writeFile(path, "new bytes");
        const later = new Date(Date.now() + MINUTE);
        await utimes(path, later, later);

        // The add-back starts at the first hash, waits in its restore until the
        // comparison has marked the path pending, and finishes before the
        // comparison fails.
        let openGate = () => {};
        const gate = new Promise<void>((resolve) => (openGate = resolve));
        const restore = n.sdk.data.restore.bind(n.sdk.data);
        vi.spyOn(n.sdk.data, "restore").mockImplementationOnce(async (recordId) => {
          await gate;
          return restore(recordId);
        });
        let addBack: ReturnType<FileWatchManager["addBack"]> | undefined;
        let hashes = 0;
        disk.beforeHash = () => {
          if (++hashes === 1) addBack = mgr.addBack(path);
          if (hashes !== 2) return;
          disk.beforeStat = async () => {
            disk.beforeStat = undefined;
            openGate();
            await addBack;
            appendFileSync(path, ", and more");
          };
        };
        await awake(11 * MINUTE);

        expect(await addBack).toMatchObject({ ok: true });
        expect(mgr.getStatus(WATCH_ID)).toMatchObject({ syncedFiles: 1, excluded: [] });
        expect((await recordAt(n, path))?.sizeBytes).toBe("new bytes".length);
      } finally {
        await n.cleanup();
      }
    });

    it("keeps an add-back that ends while the comparison reads a left-out file with its old bytes", async () => {
      const n = await node();
      try {
        const path = join(n.dir, "left-out.txt");
        await writeFile(path, "deleted");
        const mgr = await n.restart();
        const id = recordIdFor(mgr, path);
        await deleteRecord(n, id);
        await mgr.recheckRecords([id]);
        const later = new Date(Date.now() + MINUTE);
        await utimes(path, later, later);

        // The comparison's read ends after the whole add-back.
        let addBack: ReturnType<FileWatchManager["addBack"]> | undefined;
        disk.beforeHash = (read) => {
          if (!addBack) return (addBack = mgr.addBack(read));
        };
        await awake(11 * MINUTE);

        expect(await addBack).toEqual({ ok: true, recordId: id });
        expect(mgr.getStatus(WATCH_ID)).toMatchObject({ syncedFiles: 1, excluded: [] });
        await n.restart();
        expect(n.watcher().getStatus(WATCH_ID)).toMatchObject({ syncedFiles: 1, excluded: [] });
      } finally {
        await n.cleanup();
      }
    });

    it("keeps an add-back that settles the path during the first scan", async () => {
      const n = await node();
      try {
        const path = join(n.dir, "left-out.txt");
        await writeFile(path, "deleted");
        const first = await n.restart();
        const id = recordIdFor(first, path);
        await deleteRecord(n, id);
        await first.recheckRecords([id]);
        await first.shutdown();
        await writeFile(path, "new bytes");
        const later = new Date(Date.now() + MINUTE);
        await utimes(path, later, later);

        // As above, and then the file gets its deleted bytes again while the scan
        // still hashes the new ones.
        let openGate = () => {};
        const gate = new Promise<void>((resolve) => (openGate = resolve));
        const restore = n.sdk.data.restore.bind(n.sdk.data);
        vi.spyOn(n.sdk.data, "restore").mockImplementationOnce(async (recordId) => {
          await gate;
          return restore(recordId);
        });
        let addBack: ReturnType<FileWatchManager["addBack"]> | undefined;
        let hashes = 0;
        disk.beforeHash = () => {
          if (++hashes === 1) addBack = n.watcher().addBack(path);
          if (hashes !== 2) return;
          disk.beforeStat = async () => {
            disk.beforeStat = undefined;
            openGate();
            await addBack;
            writeFileSync(path, "deleted");
          };
        };
        const mgr = await n.restart();

        expect(await addBack).toMatchObject({ ok: true });
        expect((await n.db.get(id as StarkeepId))?.deletedAt).toBeNull();
        expect(mgr.getStatus(WATCH_ID)).toMatchObject({ syncedFiles: 1, excluded: [] });
      } finally {
        await n.cleanup();
      }
    });

    it("reports no loss for a rename after the listing", async () => {
      const n = await node();
      try {
        const old = join(n.dir, "old.txt");
        const renamed = join(n.dir, "renamed.txt");
        await writeFile(old, "one file");
        const mgr = await n.restart();
        disk.afterListing = () => {
          disk.afterListing = undefined;
          renameSync(old, renamed);
        };

        await awake(11 * MINUTE);
        expect(mgr.getStatus(WATCH_ID)).toMatchObject({ totalFiles: 1, possiblyLost: [] });
        await awake(11 * MINUTE);
        expect(await recordAt(n, renamed)).toMatchObject({ originalFilename: "renamed.txt" });
        expect(mgr.getStatus(WATCH_ID)).toMatchObject({ totalFiles: 2, possiblyLost: [] });

        // The old path waits for its own notification.
        report(n, "old.txt");
        await settle();
        expect(mgr.getStatus(WATCH_ID)).toMatchObject({ possiblyLost: [], evicted: [old] });
      } finally {
        await n.cleanup();
      }
    });

    it("leaves an item out that someone deletes while a comparison reads its file", async () => {
      const n = await node();
      try {
        const path = join(n.dir, "deleted.txt");
        await writeFile(path, "deleted by a member");
        const mgr = await n.restart();
        const id = recordIdFor(mgr, path);
        const later = new Date(Date.now() + MINUTE);
        await utimes(path, later, later);
        disk.beforeHash = () => {
          disk.beforeStat = async () => {
            disk.beforeStat = undefined;
            await deleteRecord(n, id);
          };
        };

        await awake(22 * MINUTE);

        expect((await n.db.get(id as StarkeepId))?.deletedAt).not.toBeNull();
        expect(mgr.getStatus(WATCH_ID)).toMatchObject({ syncedFiles: 0, excluded: [path] });
      } finally {
        await n.cleanup();
      }
    });

    it("leaves a deleted item out, at its own path and as a copy", async () => {
      const n = await node({ recursive: true });
      try {
        const path = join(n.dir, "deleted.txt");
        await writeFile(path, "deleted by a member");
        const mgr = await n.restart();
        const id = recordIdFor(mgr, path);
        await deleteRecord(n, id);
        const tombstone = await n.db.get(id as StarkeepId);
        const later = new Date(Date.now() + MINUTE);
        await utimes(path, later, later);
        const copy = join(n.dir, "copies", "deleted.txt");
        await mkdir(join(n.dir, "copies"));
        await writeFile(copy, "deleted by a member");

        await awake(22 * MINUTE);

        expect(mgr.getStatus(WATCH_ID)!.excluded).toEqual([copy, path]);
        expect(await n.db.get(id as StarkeepId)).toEqual(tombstone);
      } finally {
        await n.cleanup();
      }
    });

    it.each(["the listing", "a file's check", "a hash"])(
      "leaves nothing behind of a folder that someone removes during %s",
      async (moment) => {
        const n = await node();
        try {
          const mgr = await n.restart();
          await writeFile(join(n.dir, "new.txt"), "new");
          const remove = () => void mgr.stopWatch(WATCH_ID);
          if (moment === "the listing") disk.afterListing = remove;
          if (moment === "a file's check") disk.beforeStat = remove;
          if (moment === "a hash") disk.beforeHash = remove;

          await awake(11 * MINUTE);
          await awake(11 * MINUTE);

          expect(mgr.getAllStatuses()).toEqual([]);
          expect(disk.listeners.size).toBe(0);
          expect(n.rawDb.prepare("SELECT * FROM watch_files").all()).toEqual([]);
          const hash = createHash("sha256").update("new").digest("hex");
          expect(await n.db.get(contentAddressedId(null, "new.txt", hash))).toBeNull();
        } finally {
          await n.cleanup();
        }
      },
    );

    it.each(["the first scan", "the return of its files"])(
      "starts no listener for a folder that someone removes during %s",
      async (moment) => {
        const n = await node();
        try {
          await writeFile(join(n.dir, "new.txt"), "new");
          const remove = () => void n.watcher().stopWatch(WATCH_ID);
          if (moment === "the first scan") {
            disk.afterListing = remove;
            await n.restart();
          } else {
            await rename(n.dir, join(n.root, "away"));
            await n.restart();
            await rename(join(n.root, "away"), n.dir);
            disk.afterListing = remove;
          }
          await awake(11 * MINUTE);

          expect(n.watcher().getAllStatuses()).toEqual([]);
          expect(disk.listeners.size).toBe(0);
          expect(n.rawDb.prepare("SELECT * FROM watch_files").all()).toEqual([]);
        } finally {
          await n.cleanup();
        }
      },
    );

    it("starts no second listing while one hangs, and still hears notifications", async () => {
      const n = await node();
      let release = () => {};
      try {
        await n.restart();
        disk.listings.length = 0;
        const hang = new Promise<void>((resolve) => (release = resolve));
        disk.beforeListing = () => hang;
        await awake(60 * MINUTE);
        expect(disk.listings).toEqual([n.dir]);

        const path = join(n.dir, "reported.txt");
        await writeFile(path, "reported");
        report(n, "reported.txt");
        await settle();
        expect(await recordAt(n, path)).not.toBeNull();
      } finally {
        release();
        await n.cleanup();
      }
    });

    it("starts no comparison beside a first scan that takes longer than ten minutes", async () => {
      const n = await node();
      let release = () => {};
      try {
        const slow = new Promise<void>((resolve) => (release = resolve));
        disk.beforeListing = () => slow;
        const started = n.restart();
        await awake(30 * MINUTE);
        expect(disk.listings).toEqual([n.dir]);
        release();
        await started;
        expect(disk.listings).toEqual([n.dir, n.dir]);
      } finally {
        release();
        await n.cleanup();
      }
    });

    it("starts no second comparison while the one after the first scan hangs", async () => {
      const n = await node();
      let release = () => {};
      try {
        const hang = new Promise<void>((resolve) => (release = resolve));
        disk.beforeListing = () => (disk.listings.length > 1 ? hang : undefined);
        const started = n.restart();
        await awake(30 * MINUTE);
        expect(disk.listings).toEqual([n.dir, n.dir]);
        release();
        await started;
      } finally {
        release();
        await n.cleanup();
      }
    });

    it("holds one thread while several folders of a network disk hang", async () => {
      const n = await node();
      const other = await mkdtemp(join(tmpdir(), "wtrack-watch-"));
      let release = () => {};
      try {
        const mgr = await n.restart();
        await mgr.startWatch({ id: "other", directoryPath: other, recursive: false });
        disk.listings.length = 0;
        const hang = new Promise<void>((resolve) => (release = resolve));
        disk.beforeListing = () => hang;
        await awake(30 * MINUTE);
        expect(disk.listings).toHaveLength(1);

        disk.beforeListing = undefined;
        release();
        await settle();
        expect([...disk.listings].sort()).toEqual([n.dir, other].sort());
      } finally {
        release();
        await n.cleanup();
        await rm(other, { recursive: true, force: true });
      }
    });

    it("leaves no row of a folder that someone removes while a file is stored", async () => {
      const n = await node();
      try {
        const mgr = await n.restart();
        await writeFile(join(n.dir, "new.txt"), "new");
        const put = n.sdk.data.putWithExistingBlob.bind(n.sdk.data);
        const spy = vi.spyOn(n.sdk.data, "putWithExistingBlob");
        spy.mockImplementationOnce(async (...args) => {
          await mgr.stopWatch(WATCH_ID);
          return put(...args);
        });
        await awake(11 * MINUTE);

        expect(spy).toHaveBeenCalledOnce();
        expect(n.rawDb.prepare("SELECT * FROM watch_files").all()).toEqual([]);
      } finally {
        await n.cleanup();
      }
    });

    it("rests for ten minutes after a comparison that took longer than that", async () => {
      const n = await node();
      let release = () => {};
      try {
        await n.restart();
        disk.listings.length = 0;
        const slow = new Promise<void>((resolve) => (release = resolve));
        disk.beforeListing = () => slow;
        await awake(25 * MINUTE);
        release();
        await settle();

        await awake(9 * MINUTE);
        expect(disk.listings).toEqual([n.dir]);
        await awake(2 * MINUTE);
        expect(disk.listings).toEqual([n.dir, n.dir]);
      } finally {
        release();
        await n.cleanup();
      }
    });

    it("compares again after a wake that came during a comparison", async () => {
      const n = await node();
      let release = () => {};
      try {
        await n.restart();
        disk.listings.length = 0;
        const slow = new Promise<void>((resolve) => (release = resolve));
        disk.beforeListing = () => slow;
        await awake(11 * MINUTE);
        asleep(60 * MINUTE);
        await awake(MINUTE);
        release();
        await settle();
        expect(disk.listings).toEqual([n.dir]);

        await awake(1.5 * MINUTE);
        expect(disk.listings).toEqual([n.dir, n.dir]);
      } finally {
        release();
        await n.cleanup();
      }
    });

    it("works on one missed file at a time, so a network folder that hangs holds one thread", async () => {
      const n = await node();
      try {
        const mgr = await n.restart();
        for (let i = 0; i < 12; i++) await writeFile(join(n.dir, `m-${i}.txt`), `missed ${i}`);
        let open = 0;
        let most = 0;
        disk.beforeStat = async () => {
          most = Math.max(most, ++open);
          await new Promise((resolve) => setTimeout(resolve, 5));
          open--;
        };
        await awake(11 * MINUTE);

        expect(counts(mgr)).toEqual({ synced: 12, total: 12 });
        expect(most).toBe(1);
      } finally {
        await n.cleanup();
      }
    });

    it("lets notifications in between many missed files, and ends soon after a removal", async () => {
      const n = await node();
      try {
        const mgr = await n.restart();
        await Promise.all(
          Array.from({ length: 200 }, (_, i) =>
            writeFile(join(n.dir, `m-${i}.txt`), `missed ${i}`),
          ),
        );
        disk.beforeHash = () => {
          if (disk.hashed.length === 10) {
            writeFileSync(join(n.dir, "reported.txt"), "reported");
            report(n, "reported.txt");
          }
          if (disk.hashed.length === 100) void mgr.stopWatch(WATCH_ID);
        };
        await awake(11 * MINUTE);

        // Only the file that is already in hand comes first.
        expect(disk.hashed.indexOf(join(n.dir, "reported.txt"))).toBe(10);
        expect(disk.hashed.length).toBe(100);
      } finally {
        await n.cleanup();
      }
    });
  });

  /**
   * An app may store the content of a watched file, and the store then holds a
   * copy where the link was. No comparison may write into the folder, bring a
   * deleted file back, or make a second item.
   */
  describe("beside an app that adds the same content", () => {
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    const keyOf = (content: string) =>
      dataRecordObjectKey(LOCAL_USER_SEGMENT, "image/jpeg", digest(content));

    /** What the upload and the registration of a photo do: bytes first, then one item. */
    async function appAdds(n: Node, name: string, content: string): Promise<string> {
      const objectStorageKey = keyOf(content);
      await n.objects.put(objectStorageKey, Buffer.from(content), { contentType: "image/jpeg" });
      const id = contentAddressedId(null, name, digest(content));
      if (!(await n.sdk.data.get(id))) {
        await n.sdk.data.putWithExistingBlob(
          { type: "image/jpeg", originAppId: "photos", originalFilename: name },
          {
            objectStorageKey,
            contentHash: digest(content),
            sizeBytes: Buffer.byteLength(content),
            mimeType: "image/jpeg",
          },
        );
      }
      return id;
    }

    async function edit(path: string, content: string): Promise<void> {
      await writeFile(path, content);
      const later = new Date(Date.now() + MINUTE);
      await utimes(path, later, later);
    }

    /** The person's folder: each file with its bytes, its time and its place on the disk. */
    async function folder(n: Node) {
      return Promise.all(
        (await readdir(n.dir)).sort().map(async (name) => {
          const { mtimeMs, ino } = await lstat(join(n.dir, name));
          return { name, mtimeMs, ino, bytes: await readFile(join(n.dir, name), "utf8") };
        }),
      );
    }

    /** Every item of the library with what it opens. */
    async function items(n: Node) {
      const { records } = await n.db.query({});
      const opened = await Promise.all(
        records.map(async (r) => ({
          name: r.originalFilename,
          opens: (await n.objects.get(r.objectStorageKey))?.data.toString(),
        })),
      );
      return opened.sort((a, b) => String(a.opens).localeCompare(String(b.opens)));
    }

    it.each([
      ["before a comparison finds the edit", false],
      ["after a comparison found the edit", true],
    ])("keeps an edit when the app adds the earlier content %s", async (_, found) => {
      const n = await node();
      try {
        const path = join(n.dir, "beach.jpg");
        await writeFile(path, "earlier");
        const mgr = await n.restart();
        await edit(path, "the edit");
        const before = await folder(n);
        if (found) await awake(11 * MINUTE);

        await appAdds(n, "beach.jpg", "earlier");
        await awake(60 * MINUTE);

        expect(await folder(n)).toEqual(before);
        expect(await items(n)).toEqual([
          { name: "beach.jpg", opens: "earlier" },
          { name: "beach.jpg", opens: "the edit" },
        ]);
        expect(await n.objects.isAlias(keyOf("earlier"))).toBe(false);
        expect(counts(mgr)).toEqual({ synced: 1, total: 1 });
      } finally {
        await n.cleanup();
      }
    });

    it.each([
      ["the folder had first", true],
      ["the app added first", false],
    ])("leaves the file and the copy alone for content that %s", async (_, folderFirst) => {
      const n = await node();
      try {
        const path = join(n.dir, "both.jpg");
        if (folderFirst) await writeFile(path, "in both places");
        const mgr = await n.restart();
        const id = await appAdds(n, "both.jpg", "in both places");
        if (!folderFirst) await writeFile(path, "in both places");
        const before = await folder(n);

        await awake(60 * MINUTE);

        expect(await folder(n)).toEqual(before);
        expect(await items(n)).toEqual([{ name: "both.jpg", opens: "in both places" }]);
        expect(recordIdFor(mgr, path)).toBe(id);
        expect(await n.objects.isAlias(keyOf("in both places"))).toBe(false);
        expect(counts(mgr)).toEqual({ synced: 1, total: 1 });
      } finally {
        await n.cleanup();
      }
    });

    it.each([
      ["a deletion that the computer reported", true, false],
      ["a deletion that the computer reported, with a cloud copy", true, true],
      ["a deletion that nobody reported", false, false],
    ])("brings no file back after %s", async (_, reported, inCloud) => {
      const n = await node();
      try {
        const path = join(n.dir, "gone.jpg");
        await writeFile(path, "a picture that left");
        const mgr = await n.restart();
        if (inCloud) await uploadToCloud(n, recordIdFor(mgr, path));
        await unlink(path);
        if (reported) disk.listeners.get(n.dir)!("rename", "gone.jpg");
        await settle();
        const before = counts(mgr);

        await appAdds(n, "gone.jpg", "a picture that left");
        await awake(60 * MINUTE);

        expect(await folder(n)).toEqual([]);
        expect(await items(n)).toEqual([{ name: "gone.jpg", opens: "a picture that left" }]);
        expect(counts(mgr)).toEqual(before);

        // The person puts the file back, and the item stays one.
        await writeFile(path, "a picture that left");
        await awake(11 * MINUTE);
        expect(await items(n)).toEqual([{ name: "gone.jpg", opens: "a picture that left" }]);
        expect(counts(mgr)).toEqual({ synced: 1, total: 1 });
      } finally {
        await n.cleanup();
      }
    });

    it.each([
      "while the comparison reads the file",
      "before the comparison links the file",
      "after the comparison linked the file",
    ])("makes one item when the app adds the content %s", async (moment) => {
      const n = await node();
      try {
        const path = join(n.dir, "same.jpg");
        const mgr = await n.restart();
        await writeFile(path, "the same content");
        const before = await folder(n);
        let added = 0;
        const add = async () => {
          added++;
          await appAdds(n, "same.jpg", "the same content");
        };
        if (moment.startsWith("while")) {
          disk.beforeHash = () => {
            disk.beforeHash = undefined;
            return add();
          };
        } else {
          const link = n.objects.putSymlink.bind(n.objects);
          vi.spyOn(n.objects, "putSymlink").mockImplementationOnce(async (...args) => {
            if (moment.startsWith("before")) await add();
            await link(...args);
            if (moment.startsWith("after")) await add();
          });
        }

        await awake(60 * MINUTE);

        expect(added).toBe(1);
        expect(await folder(n)).toEqual(before);
        expect(await items(n)).toEqual([{ name: "same.jpg", opens: "the same content" }]);
        expect(await n.objects.isAlias(keyOf("the same content"))).toBe(false);
        expect(counts(mgr)).toEqual({ synced: 1, total: 1 });
      } finally {
        await n.cleanup();
      }
    });
  });

  it("starts one listener per folder, however often it compares", async () => {
    const n = await node();
    try {
      disk.listenersStarted = 0;
      await n.restart();
      disk.listings.length = 0;
      await awake(60 * MINUTE);

      expect(disk.listings.length).toBeGreaterThanOrEqual(5);
      expect(disk.listenersStarted).toBe(1);
    } finally {
      await n.cleanup();
    }
  });

  it("keeps running when the computer stops reporting a folder, and hears it again after 10 minutes", async () => {
    const n = await node();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await n.restart();
      disk.listenersStarted = 0;

      const first = disk.watchers.get(n.dir)!;
      first.emit("error", new Error("the computer gave up"));
      first.emit("error", new Error("the computer gave up"));
      expect(disk.listeners.has(n.dir)).toBe(false);
      expect(log.mock.calls.flat().join("\n")).toContain("the computer gave up");
      expect(log).toHaveBeenCalledTimes(1);

      const unreported = join(n.dir, "unreported.txt");
      await writeFile(unreported, "unreported");
      await awake(11 * MINUTE);
      expect(await recordAt(n, unreported)).not.toBeNull();
      expect(disk.listenersStarted).toBe(1);

      const reported = join(n.dir, "reported.txt");
      await writeFile(reported, "reported");
      disk.listeners.get(n.dir)!("rename", "reported.txt");
      await settle();
      expect(await recordAt(n, reported)).not.toBeNull();
    } finally {
      log.mockRestore();
      await n.cleanup();
    }
  });

  it("reads no file twice when nothing changes, also with a coarse mtime", async () => {
    const n = await node();
    try {
      const path = (name: string) => join(n.dir, name);
      const names = ["known.txt", "touched.txt", "left-out.txt", "returned.txt"];
      // FAT32 disks keep even seconds only.
      const even = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes, 0));
      for (const name of names) {
        await writeFile(path(name), `bytes of ${name}`);
        await utimes(path(name), even(0), even(0));
      }
      const first = await n.restart();
      await deleteRecord(n, recordIdFor(first, path("left-out.txt")));
      await unlink(path("returned.txt"));
      const mgr = await n.restart();
      expect(mgr.getStatus(WATCH_ID)).toMatchObject({
        excluded: [path("left-out.txt")],
        possiblyLost: [path("returned.txt")],
      });

      await writeFile(path("returned.txt"), "bytes of returned.txt");
      await writeFile(path("new.txt"), "bytes of new.txt");
      for (const name of ["touched.txt", "left-out.txt", "returned.txt", "new.txt"]) {
        await utimes(path(name), even(2), even(2));
      }
      disk.hashed.length = 0;
      await awake(11 * MINUTE);
      const once = ["left-out.txt", "new.txt", "returned.txt", "touched.txt"].map(path);
      expect([...disk.hashed].sort()).toEqual(once);

      await awake(60 * MINUTE);
      expect([...disk.hashed].sort()).toEqual(once);
      expect(mgr.getStatus(WATCH_ID)).toMatchObject({
        syncedFiles: 4,
        excluded: [path("left-out.txt")],
        possiblyLost: [],
      });
    } finally {
      await n.cleanup();
    }
  });

  it("reports an unreadable file once, and brings it in once it is readable", async () => {
    const n = await node();
    try {
      const path = (name: string) => join(n.dir, name);
      const names = ["known.txt", "left-out.txt", "new.txt"];
      for (const name of ["known.txt", "left-out.txt"]) await writeFile(path(name), name);
      const mgr = await n.restart();
      const leftOut = recordIdFor(mgr, path("left-out.txt"));
      await deleteRecord(n, leftOut);
      await mgr.recheckRecords([leftOut]);
      const known = recordIdFor(mgr, path("known.txt"));

      const later = new Date(Date.now() + MINUTE);
      for (const name of names) {
        await writeFile(path(name), `an edit of ${name}`);
        await utimes(path(name), later, later);
        await chmod(path(name), 0o000);
      }
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      await awake(60 * MINUTE);

      const lines = logged.mock.calls.map((call) => String(call[0])).sort();
      logged.mockRestore();
      expect(lines).toEqual(names.map((name) => `Failed to ingest ${path(name)}:`));
      expect(recordIdFor(mgr, path("known.txt"))).toBe(known);
      expect(mgr.getStatus(WATCH_ID)).toMatchObject({
        syncedFiles: 0,
        totalFiles: 3,
        possiblyLost: [],
        evicted: [],
        excluded: [path("left-out.txt")],
      });

      for (const name of names) await chmod(path(name), 0o644);
      await awake(11 * MINUTE);
      expect(counts(mgr)).toEqual({ synced: 3, total: 3 });
    } finally {
      await n.cleanup();
    }
  });

  it("writes one line for an outage, and one for a file that is too large", async () => {
    const n = await node();
    try {
      await writeFile(join(n.dir, "large.bin"), "");
      await truncate(join(n.dir, "large.bin"), 3 * 1024 ** 3 + 1);
      const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
      await n.restart();
      await awake(60 * MINUTE);
      await rename(n.dir, join(n.root, "away"));
      await awake(60 * MINUTE);

      const lines = logged.mock.calls.map((call) => String(call[0]));
      logged.mockRestore();
      expect(lines).toEqual([
        expect.stringContaining("Skipping large file"),
        expect.stringContaining("cannot be read now"),
      ]);
    } finally {
      await n.cleanup();
    }
  });

  it("looks again within minutes after someone sets the clock back", async () => {
    const n = await node();
    try {
      await n.restart();
      disk.listings.length = 0;
      vi.setSystemTime(Date.now() - 5 * 60 * MINUTE);
      await awake(2 * MINUTE);
      expect(disk.listings).toEqual([n.dir]);
    } finally {
      await n.cleanup();
    }
  });

  it("ends its timer with the manager, and the timer never keeps the process running", async () => {
    const n = await node();
    try {
      const started = vi.spyOn(globalThis, "setInterval");
      const mgr = await n.restart();
      const timer = started.mock.results[0].value as NodeJS.Timeout;
      started.mockRestore();
      expect(timer.hasRef()).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await mgr.shutdown();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await n.cleanup();
    }
  });

  it("compares three folders one after another after a wake", async () => {
    const n = await node();
    const others = [
      await mkdtemp(join(tmpdir(), "wtrack-watch-")),
      await mkdtemp(join(tmpdir(), "wtrack-watch-")),
    ];
    try {
      const mgr = await n.restart();
      for (const [i, dir] of others.entries()) {
        await mgr.startWatch({ id: `other-${i}`, directoryPath: dir, recursive: false });
      }
      let open = 0;
      let most = 0;
      disk.beforeListing = async () => {
        most = Math.max(most, ++open);
        await new Promise((resolve) => setTimeout(resolve, 30));
      };
      disk.afterListing = () => open--;
      disk.listings.length = 0;

      asleep(8 * 60 * MINUTE);
      await awake(1.5 * MINUTE);

      expect([...disk.listings].sort()).toEqual([n.dir, ...others].sort());
      expect(most).toBe(1);
    } finally {
      await n.cleanup();
      for (const dir of others) await rm(dir, { recursive: true, force: true });
    }
  });

  it("starts nothing while the computer wakes itself for up to 45 seconds", async () => {
    const n = await node();
    try {
      await n.restart();
      disk.listings.length = 0;
      for (let i = 0; i < 20; i++) {
        asleep(15 * MINUTE);
        await vi.advanceTimersByTimeAsync(45_000);
      }
      await settle();
      expect(disk.listings).toEqual([]);

      await awake(MINUTE);
      expect(disk.listings).toEqual([n.dir]);
    } finally {
      await n.cleanup();
    }
  });
});
