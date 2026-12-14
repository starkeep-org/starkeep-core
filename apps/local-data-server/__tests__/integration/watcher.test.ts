/**
 * Tier-1 watcher: a real watched temp directory driven through the
 * loopback-authorized /watches surface, with ingestion observed through the
 * Drive identity on the common-records plane. (Plan §3 "Watcher".)
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  appendFile,
  unlink,
  utimes,
  truncate,
  rename,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import { builtinAppCreds, eventually, listRecords, type InstalledApp } from "../helpers.js";

let server: LocalDataServer;
let drive: InstalledApp;
let watchDir: string;
let watchId: string;

interface WatchStatus {
  id: string;
  directoryPath: string;
  state: string;
  totalFiles: number;
  syncedFiles: number;
  lastScanAt: string | null;
  /** Left the disk with no cloud copy confirmed — the one new way to lose data. */
  possiblyLost: string[];
  /** On disk, and left out of the library because the person deleted the record. */
  excluded: string[];
  /** Left the disk, bytes proved in the cloud; a read brings them back. */
  evicted: string[];
}

async function getWatches(s: LocalDataServer): Promise<WatchStatus[]> {
  const res = await fetch(`${s.url}/watches`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { watches: WatchStatus[] }).watches;
}

async function fileStatus(
  s: LocalDataServer,
  filePath: string,
): Promise<{ watched: boolean; synced: boolean; watchId?: string; recordId?: string }> {
  const res = await fetch(`${s.url}/watches/file-status?path=${encodeURIComponent(filePath)}`);
  expect(res.status).toBe(200);
  return (await res.json()) as { watched: boolean; synced: boolean; recordId?: string };
}

beforeAll(async () => {
  server = await startLocalDataServer();
  drive = await builtinAppCreds(server, "starkeep-drive");

  watchDir = await mkdtemp(join(tmpdir(), "starkeep-watch-"));
  await writeFile(join(watchDir, "a.jpg"), "jpeg-bytes-a");
  await mkdir(join(watchDir, "sub"));
  await writeFile(join(watchDir, "sub", "b.txt"), "text-bytes-b");
  // Default-excluded name and a caller-excluded pattern.
  await writeFile(join(watchDir, ".DS_Store"), "junk");
  await writeFile(join(watchDir, "skip.tmp"), "tmp-bytes");
  // Sparse files exercise the exact boundary without allocating gigabytes of disk.
  await writeFile(join(watchDir, "video.mp4"), "");
  await truncate(join(watchDir, "video.mp4"), 3 * 1024 ** 3);
  await writeFile(join(watchDir, "big.bin"), "");
  await truncate(join(watchDir, "big.bin"), 3 * 1024 ** 3 + 1);
}, 60_000);

afterAll(async () => {
  await server.stop();
  await rm(watchDir, { recursive: true, force: true });
});

describe("initial scan", () => {
  it("registers a watch and ingests the eligible files only", { timeout: 90_000 }, async () => {
    const res = await fetch(`${server.url}/watches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        directoryPath: watchDir,
        recursive: true,
        excludePatterns: ["*.tmp"],
      }),
    });
    expect(res.status).toBe(200);
    const { watch } = (await res.json()) as { watch: WatchStatus };
    watchId = watch.id;
    expect(watch.state).toBe("watching");
    // a.jpg, video.mp4 and sub/b.txt; .DS_Store and *.tmp excluded, big.bin skipped.
    expect(watch.totalFiles).toBe(3);
    expect(watch.syncedFiles).toBe(3);

    const records = await listRecords(drive);
    const names = records.map((r) => r.original_filename);
    expect(names).toContain("a.jpg");
    expect(names).toContain("b.txt");
    expect(names).not.toContain("skip.tmp");
    expect(names).not.toContain(".DS_Store");
    expect(names).not.toContain("big.bin");
    expect((await stat(join(watchDir, "big.bin"))).size).toBe(3 * 1024 ** 3 + 1);
    expect(records.find((r) => r.original_filename === "video.mp4")).toMatchObject({
      size_bytes: 3 * 1024 ** 3,
      // SHA-256 of 3 GiB of zeros.
      content_hash: "305b66a59d15b252092fbda9d09711230c429f351897cbd430e7b55a35fd3b97",
    });
  });

  it("ingests a photo with no metadata row at all", async () => {
    // The layering rule, held in place by a test because the easiest way to
    // make a watcher-ingested photo work everywhere is to teach the watcher to
    // read EXIF — and that is exactly the move the architecture forbids.
    //
    // The watcher has a type guessed from a filename extension, a filename, and
    // a path. It holds no decoder for any format, so it must not write derived
    // columns; registering a file is not understanding it. A watcher-ingested
    // photo stays dimensionless until a Photos node derives from it and
    // backfills, which is the intended division of labour.
    const records = await listRecords(drive);
    const aRecord = records.find((r) => r.original_filename === "a.jpg")!;
    expect(aRecord).toBeDefined();

    const res = await drive.fetch(`/data/records/${aRecord.id}/metadata/image`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { metadata: unknown }).metadata).toBeNull();
  });

  it("rejects a duplicate watch for the same directory", async () => {
    const res = await fetch(`${server.url}/watches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directoryPath: watchDir }),
    });
    expect(res.status).toBe(409);
  });

  it("rejects a watch for a missing directory", async () => {
    const res = await fetch(`${server.url}/watches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ directoryPath: join(watchDir, "does-not-exist") }),
    });
    expect(res.status).toBe(400);
  });

  it("serves the watched file's bytes through the object store (symlink path)", async () => {
    const records = await listRecords(drive);
    const aRecord = records.find((r) => r.original_filename === "a.jpg")!;
    expect(aRecord).toBeDefined();

    const urlRes = await drive.fetch(`/data/records/${aRecord.id}/file-url`);
    expect(urlRes.status).toBe(200);
    const { url } = (await urlRes.json()) as { url: string };
    const bytes = await fetch(url);
    expect(bytes.status).toBe(200);
    expect(await bytes.text()).toBe("jpeg-bytes-a");
  });

  it("reports file and directory watch status", async () => {
    const file = await fileStatus(server, join(watchDir, "a.jpg"));
    expect(file).toMatchObject({ watched: true, synced: true, watchId });
    expect(file.recordId).toBeTruthy();

    const dirRes = await fetch(
      `${server.url}/watches/directory-status?path=${encodeURIComponent(join(watchDir, "sub"))}`,
    );
    expect(await dirRes.json()).toMatchObject({ watched: true, watchId });

    const outside = await fileStatus(server, "/somewhere/else/file.jpg");
    expect(outside).toMatchObject({ watched: false, synced: false });
  });
});

describe("live filesystem events", () => {
  it("ingests a 160 MiB APK added after the scan", async () => {
    const apk = join(watchDir, "release.apk");
    await writeFile(apk, "");
    await truncate(apk, 160 * 1024 ** 2);
    await eventually(async () => {
      const record = (await listRecords(drive)).find((r) => r.original_filename === "release.apk");
      expect(record?.size_bytes).toBe(160 * 1024 ** 2);
    });
  });

  it("a file added on disk becomes a record", async () => {
    await writeFile(join(watchDir, "c.png"), "png-bytes-c");
    await eventually(async () => {
      const records = await listRecords(drive);
      expect(records.map((r) => r.original_filename)).toContain("c.png");
    });
  });

  it("records the file's own dates, on the list and on the single record", async () => {
    // Dated before the watcher sees it: a rename keeps the mtime, so the
    // record's capture time is the file's 2020 date, not today.
    const staging = await mkdtemp(join(tmpdir(), "starkeep-dated-"));
    const staged = join(staging, "dated.txt");
    await writeFile(staged, "dated-bytes");
    const mtime = new Date("2020-01-02T03:04:05.000Z");
    await utimes(staged, mtime, mtime);
    const birth = (await stat(staged)).birthtimeMs;
    await rename(staged, join(watchDir, "dated.txt"));
    await rm(staging, { recursive: true, force: true });

    const record = await eventually(async () => {
      const found = (await listRecords(drive)).find((r) => r.original_filename === "dated.txt");
      expect(found).toBeDefined();
      return found!;
    });
    expect(record["original_updated_at"]).toBe(mtime.toISOString());
    // Birth time is the filesystem's to report; 0 means it reports none.
    expect(record["original_created_at"]).toBe(birth > 0 ? new Date(birth).toISOString() : null);
    // Starkeep's own record times are a separate fact.
    expect(record["created_at"]).not.toBe(mtime.toISOString());

    const single = (await (await drive.fetch(`/data/records/${record.id}`)).json()) as {
      record: Record<string, unknown>;
    };
    expect(single.record["original_updated_at"]).toBe(mtime.toISOString());
    expect(single.record["original_created_at"]).toBe(record["original_created_at"]);

    // The dates are filterable columns of the records grammar.
    const where = encodeURIComponent(
      JSON.stringify({ original_updated_at: { lt: "2021-01-01T00:00:00.000Z" } }),
    );
    const old = await listRecords(drive, `?where=${where}`);
    expect(old.map((r) => r.original_filename)).toEqual(["dated.txt"]);

    // They are ordering keys too, nulls last in either direction.
    for (const column of ["original_updated_at", "original_created_at"]) {
      for (const direction of ["asc", "desc"] as const) {
        const rows = await listRecords(drive, `?order=${column}.${direction}`);
        expect(rows.map((r) => r.original_filename)).toContain("dated.txt");
        const dates = rows.map((r) => r[column] as string | null);
        const present = dates.filter((d): d is string => d !== null);
        expect(dates.slice(0, present.length)).toEqual(present);
        const sorted = [...present].sort();
        expect(present).toEqual(direction === "asc" ? sorted : sorted.reverse());
      }
    }
    const oldestFirst = await listRecords(drive, "?order=original_updated_at.asc");
    expect(oldestFirst[0]!.original_filename).toBe("dated.txt");
  });

  it("a modified file is re-ingested under a new record", async () => {
    const before = await fileStatus(server, join(watchDir, "a.jpg"));
    await appendFile(join(watchDir, "a.jpg"), "-modified");
    await eventually(async () => {
      const after = await fileStatus(server, join(watchDir, "a.jpg"));
      expect(after.synced).toBe(true);
      expect(after.recordId).toBeTruthy();
      expect(after.recordId).not.toBe(before.recordId);
    });
    // The new record serves the new bytes.
    const after = await fileStatus(server, join(watchDir, "a.jpg"));
    const urlRes = await drive.fetch(`/data/records/${after.recordId}/file-url`);
    const { url } = (await urlRes.json()) as { url: string };
    expect(await (await fetch(url)).text()).toBe("jpeg-bytes-a-modified");
  });

  it("a file deleted on disk leaves the record alone, and says so", async () => {
    // A watched folder is one node's *view* of the library, so a removal from it
    // is not a vote to delete the item everywhere. The old behaviour tombstoned
    // the record, which propagated to the cloud and to every other node: a backup
    // machine whose folder was cleaned deleted the library's only remaining copy.
    const tracked = await fileStatus(server, join(watchDir, "c.png"));
    expect(tracked.recordId).toBeTruthy();
    await unlink(join(watchDir, "c.png"));

    // No cloud is configured here, so no cloud copy can be proved — which is the
    // reported case rather than a state: nothing is removed from disk, because
    // unlinking a link whose target is gone would destroy the last reference to
    // the content.
    await eventually(async () => {
      const [watch] = await getWatches(server);
      expect(watch!.possiblyLost).toContain(join(watchDir, "c.png"));
    });
    const records = await listRecords(drive);
    expect(records.map((r) => r.id)).toContain(tracked.recordId);
    // The bytes are genuinely gone — the file was the only copy — which is what
    // "possibly lost" names and why it is reported rather than stated as a state.
    // The remedy is the person's: restore the file, or delete the record.
    expect((await drive.fetch(`/data/records/${tracked.recordId}/file-url`)).status).toBe(404);
  });

  it("deleting the record does not bring the file back, and the path says why", async () => {
    // Resurrection, which defeated every other deletion behaviour. A record id is
    // a pure function of parent, filename and content hash, so re-ingesting the
    // same file writes the tombstoned row's *own* id — and `put` upserts every
    // column, so one call was the whole resurrection with no second write to catch.
    await writeFile(join(watchDir, "deleted-on-purpose.txt"), "bytes-to-delete");
    await eventually(async () => {
      const tracked = await fileStatus(server, join(watchDir, "deleted-on-purpose.txt"));
      expect(tracked.recordId).toBeTruthy();
    });
    const tracked = await fileStatus(server, join(watchDir, "deleted-on-purpose.txt"));

    const del = await drive.fetch(`/data/records/${tracked.recordId}`, { method: "DELETE" });
    expect(del.status).toBe(200);

    // Touch the file so the watcher looks at it again, as a re-save would.
    const later = new Date(Date.now() + 30_000);
    await utimes(join(watchDir, "deleted-on-purpose.txt"), later, later);
    await eventually(async () => {
      const [watch] = await getWatches(server);
      expect(watch!.excluded).toContain(join(watchDir, "deleted-on-purpose.txt"));
    });
    const records = await listRecords(drive);
    expect(records.map((r) => r.id)).not.toContain(tracked.recordId);
  });

  it("the excluded path can be added back, as itself", async () => {
    const path = join(watchDir, "deleted-on-purpose.txt");
    const before = await fileStatus(server, path);
    const res = await fetch(`${server.url}/watches/add-back`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    expect(res.status).toBe(200);
    // The same id, not a copy: the id names the content, so re-ingesting lands on
    // the tombstoned row — which is why the action restores rather than re-puts.
    expect(((await res.json()) as { recordId: string }).recordId).toBe(before.recordId);

    const records = await listRecords(drive);
    expect(records.map((r) => r.id)).toContain(before.recordId);
    const [watch] = await getWatches(server);
    expect(watch!.excluded).not.toContain(path);
  });

  it("a file removed while the watcher was stopped is reconciled on the next start", async () => {
    // The startup scan enumerated the files that exist and never compared against
    // the tracking table, so a removal while the server was down was invisible.
    await writeFile(join(watchDir, "gone-while-down.txt"), "bytes-going-away");
    await eventually(async () => {
      expect(
        (await fileStatus(server, join(watchDir, "gone-while-down.txt"))).recordId,
      ).toBeTruthy();
    });

    await server.stopKeepData();
    await unlink(join(watchDir, "gone-while-down.txt"));
    server = await startLocalDataServer({ starkeepDir: server.starkeepDir });
    drive = await builtinAppCreds(server, "starkeep-drive");

    await eventually(async () => {
      const [watch] = await getWatches(server);
      expect(watch!.possiblyLost).toContain(join(watchDir, "gone-while-down.txt"));
    });
  });

  it("excluded patterns are honored for files added after the scan", async () => {
    await writeFile(join(watchDir, "later.tmp"), "late-tmp");
    await writeFile(join(watchDir, "later.txt"), "late-txt");
    await eventually(async () => {
      const records = await listRecords(drive);
      expect(records.map((r) => r.original_filename)).toContain("later.txt");
    });
    const records = await listRecords(drive);
    expect(records.map((r) => r.original_filename)).not.toContain("later.tmp");
  });
});

describe("persistence across restart", () => {
  it("watches.json restores the watch and catches up on files added while down", async () => {
    await server.stopKeepData();
    await writeFile(join(watchDir, "offline.pdf"), "pdf-bytes-offline");

    server = await startLocalDataServer({ starkeepDir: server.starkeepDir });
    drive = await builtinAppCreds(server, "starkeep-drive");

    const watches = await getWatches(server);
    expect(watches.map((w) => w.id)).toContain(watchId);

    await eventually(async () => {
      const records = await listRecords(drive);
      expect(records.map((r) => r.original_filename)).toContain("offline.pdf");
    });
  });

  it("DELETE /watches/:id stops the watch and removes it from config", async () => {
    const res = await fetch(`${server.url}/watches/${watchId}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await getWatches(server)).toEqual([]);

    // No longer watched: a new file does not become a record.
    await writeFile(join(watchDir, "after-stop.txt"), "ignored");
    await new Promise((r) => setTimeout(r, 500));
    const records = await listRecords(drive);
    expect(records.map((r) => r.original_filename)).not.toContain("after-stop.txt");
  });
});
