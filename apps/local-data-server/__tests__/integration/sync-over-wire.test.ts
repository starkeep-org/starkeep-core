/**
 * Tier-1 sync end-to-end across the wire (plan §4): two real
 * local-data-server processes (A, B) exchanging through one fake cloud over
 * HTTP, with real SQLite + FS storage on both sides. Replaces the deleted
 * scripts/test-sync.sh smoke script as a real test.
 *
 * Exchanges are driven deterministically: tick interval is effectively
 * infinite, and convergence is forced with explicit /sync/now rounds.
 * (Both servers run with a small syncMaxItems, so multi-record flows also
 * exercise multi-round pagination drain.)
 *
 * Not covered here: common-record LWW *update* conflict — there is no public
 * HTTP surface that mutates an existing common record in place (metadata
 * lives in its own table; the watcher re-ingests modified files as new
 * records). The engine's S5 concurrent suite owns LWW semantics.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, writeFile, unlink, readFile, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FsObjectStorageAdapter } from "@starkeep/storage-fs";
import {
  startLocalDataServer,
  startFakeCloud,
  type LocalDataServer,
  type FakeCloud,
  FAKE_CLOUD_USER_ID,
} from "@starkeep/testkit";
import {
  builtinAppCreds,
  installApp,
  putAppFile,
  testAppManifest,
  createRecordWithBytes,
  listRecords,
  eventually,
  openSse,
  registerWithBytes,
  type InstalledApp,
} from "../helpers.js";

const PAGE_LIMIT = 5;

/**
 * A record in a category the sync-down ceiling does not govern.
 *
 * This suite is about replication itself — every blob reaching every node.
 * Image and video originals no longer do that by design: a node
 * receives them only on demand, and receives their stand-ins up to its
 * ceiling. `stand-ins-sync.test.ts` covers that behaviour; here a document
 * keeps the question this suite asks unchanged.
 */
function createGenericRecord(
  app: InstalledApp,
  options: Parameters<typeof createRecordWithBytes>[1] = {},
): ReturnType<typeof createRecordWithBytes> {
  return createRecordWithBytes(app, {
    type: "document/pdf",
    contentType: "application/pdf",
    ...options,
  });
}

let cloud: FakeCloud;
let serverA: LocalDataServer;
let serverB: LocalDataServer;
let driveA: InstalledApp;
let driveB: InstalledApp;

async function syncNow(app: InstalledApp): Promise<{ applied: number; shipped: number }> {
  const res = await app.fetch("/sync/now", { method: "POST" });
  expect(res.status).toBe(200);
  return (await res.json()) as { applied: number; shipped: number };
}

/**
 * Drive both servers until they stop moving.
 *
 * Requires **two consecutive quiet rounds**, not one. A single quiet round does
 * not mean converged: creating a record nudges a background exchange on a 50 ms
 * debounce, and `transferFile` returns false for a key whose transfer is
 * already in flight — so a `/sync/now` round can truthfully report nothing
 * applied and nothing shipped while the background round is mid-transfer.
 * Stopping there hands the test a half-finished state, which shows up as a
 * missing blob or a 404 on a file URL, only under load, only sometimes.
 *
 * The short pause between the two checks is what gives the in-flight transfer
 * somewhere to land.
 */
async function converge(maxRounds = 30): Promise<void> {
  let quiet = 0;
  for (let i = 0; i < maxRounds; i++) {
    const a = await syncNow(driveA);
    const b = await syncNow(driveB);
    const still = a.applied === 0 && a.shipped === 0 && b.applied === 0 && b.shipped === 0;
    if (!still) {
      quiet = 0;
      continue;
    }
    quiet += 1;
    if (quiet >= 2) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`did not converge within ${maxRounds} rounds`);
}

/** One watch's status, read over the server's own HTTP surface. */
async function watchOn(
  server: LocalDataServer,
  directoryPath: string,
): Promise<{ excluded: string[]; possiblyLost: string[]; evicted: string[] }> {
  const res = await fetch(`${server.url}/watches`);
  expect(res.status).toBe(200);
  const { watches } = (await res.json()) as {
    watches: Array<{
      directoryPath: string;
      excluded: string[];
      possiblyLost: string[];
      evicted: string[];
    }>;
  };
  const watch = watches.find((w) => w.directoryPath === directoryPath);
  if (!watch) throw new Error(`no watch for ${directoryPath}`);
  return watch;
}

async function fetchBytes(app: InstalledApp, recordId: string): Promise<string> {
  const urlRes = await app.fetch(`/data/records/${recordId}/file-url`);
  expect(urlRes.status).toBe(200);
  const { url } = (await urlRes.json()) as { url: string };
  const bytes = await fetch(url);
  expect(bytes.status).toBe(200);
  return bytes.text();
}

function serverConfig(cloudUrl: string) {
  return {
    apiGatewayUrl: cloudUrl,
    pullIntervalMs: 600_000,
    pushDebounceMs: 50,
    syncMaxItems: PAGE_LIMIT,
  };
}

beforeAll(async () => {
  cloud = await startFakeCloud();
  serverA = await startLocalDataServer({
    config: serverConfig(cloud.url),
  });
  serverB = await startLocalDataServer({
    config: serverConfig(cloud.url),
  });
  driveA = await builtinAppCreds(serverA, "starkeep-drive");
  driveB = await builtinAppCreds(serverB, "starkeep-drive");
}, 60_000);

afterAll(async () => {
  await serverA?.stop();
  await serverB?.stop();
  await cloud?.close();
});

describe("common records across the wire", () => {
  it(
    "a record created on A arrives on B with its blob resident, kicking B's /events",
    { timeout: 30_000 },
    async () => {
      const sseB = openSse(`${serverB.url}/events`);
      try {
        const { record } = await createGenericRecord(driveA, {
          bytes: "wire-bytes-1",
          fileName: "wire-1.jpg",
        });
        await converge();

        const onB = await listRecords(driveB);
        const arrived = onB.find((r) => r.id === record.id);
        expect(arrived).toBeDefined();
        expect(arrived!.original_filename).toBe("wire-1.jpg");

        // Blob is resident on B, served from B's own object store.
        expect(await fetchBytes(driveB, record.id)).toBe("wire-bytes-1");

        // The sync-applied remote change kicked B's SSE stream with an empty
        // payload (the deferred half of the /events contract).
        await eventually(() => {
          expect(sseB.dataEvents.length).toBeGreaterThan(0);
        });
        expect(sseB.dataEvents.every((d) => d === "")).toBe(true);
      } finally {
        await sseB.close();
      }
    },
  );

  it("a watched file deleted on A evicts there and never reaches B", async () => {
    // The data-loss path this replaces: the watcher used to map a disk removal onto
    // a platform tombstone, which propagated to the cloud and to every other node.
    // A backup machine whose watched folder was cleaned deleted the library's only
    // remaining copy of its own backup.
    const watchDir = await mkdtemp(join(tmpdir(), "starkeep-wire-watch-"));
    try {
      await writeFile(join(watchDir, "kept.txt"), "kept-bytes");
      const watchRes = await fetch(`${serverA.url}/watches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ directoryPath: watchDir }),
      });
      expect(watchRes.status).toBe(200);

      await converge();
      const onB = await listRecords(driveB);
      const kept = onB.find((r) => r.original_filename === "kept.txt");
      expect(kept).toBeDefined();

      // The removal reaches A's watcher, which reports it rather than deleting.
      // This harness's cloud answers `stat` with no stored checksum, so the
      // durability proof cannot confirm anything and the path lands in
      // `possiblyLost` — the conservative branch. The proven branch, where the
      // bytes are let go and the record reads `evicted`, is covered in
      // `watcher-tracking.test.ts`, where the probe can confirm a checksum.
      await unlink(join(watchDir, "kept.txt"));
      await eventually(async () => {
        const res = await fetch(`${serverA.url}/watches`);
        const { watches } = (await res.json()) as {
          watches: Array<{ directoryPath: string; possiblyLost: string[] }>;
        };
        const watch = watches.find((w) => w.directoryPath === watchDir)!;
        expect(watch.possiblyLost).toContain(join(watchDir, "kept.txt"));
      });
      await converge();

      // The point of the test, either branch: no tombstone left A, so the record
      // is live on A and still live on B.
      expect((await listRecords(driveA)).map((r) => r.id)).toContain(kept!.id);
      expect((await listRecords(driveB)).map((r) => r.id)).toContain(kept!.id);
      // B never held the removal, so B can still read the bytes.
      expect(await fetchBytes(driveB, kept!.id)).toBe("kept-bytes");
    } finally {
      await rm(watchDir, { recursive: true, force: true });
    }
  });

  it(
    "a watched file's record deleted on B is excluded on A, and comes back when B restores it",
    { timeout: 30_000 },
    async () => {
      // The watcher's resurrection guard runs on a filesystem event or a scan, and a
      // delete on B changes nothing on A's disk — so without the recheck the round
      // drives, A's watch status read `synced` for a record the library had deleted,
      // and an excluded path whose record B later restored stayed excluded for ever.
      const watchDir = await mkdtemp(join(tmpdir(), "starkeep-wire-remote-delete-"));
      const filePath = join(watchDir, "deleted-on-b.txt");
      try {
        await writeFile(filePath, "bytes-deleted-from-another-node");
        const watchRes = await fetch(`${serverA.url}/watches`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ directoryPath: watchDir }),
        });
        expect(watchRes.status).toBe(200);

        await converge();
        const onB = await listRecords(driveB);
        const arrived = onB.find((r) => r.original_filename === "deleted-on-b.txt");
        expect(arrived).toBeDefined();

        const deleteRes = await driveB.fetch(`/data/records/${arrived!.id}`, { method: "DELETE" });
        expect(deleteRes.status).toBe(200);
        await converge();

        await eventually(async () => {
          const watch = await watchOn(serverA, watchDir);
          expect(watch.excluded).toContain(filePath);
        });
        // The file itself is untouched. Excluding a path is the library's opinion
        // about the record, and never a removal from the person's folder.
        expect(await readFile(filePath, "utf8")).toBe("bytes-deleted-from-another-node");

        const restoreRes = await driveB.fetch(`/data/records/${arrived!.id}/restore`, {
          method: "POST",
        });
        expect(restoreRes.status).toBe(200);
        await converge();

        await eventually(async () => {
          const watch = await watchOn(serverA, watchDir);
          expect(watch.excluded).toEqual([]);
        });
        // Live on both sides again, and readable on A from the file that never left.
        expect(await fetchBytes(driveA, arrived!.id)).toBe("bytes-deleted-from-another-node");
      } finally {
        await rm(watchDir, { recursive: true, force: true });
      }
    },
  );

  it("drains more than one round of records with the small item cap", async () => {
    const count = PAGE_LIMIT * 2 + 2;
    // Clear before creating: the 50 ms debounce nudge starts shipping pages
    // while the creation loop is still running, and those rounds count too.
    cloud.clearExchangeLog();
    const created: string[] = [];
    for (let i = 0; i < count; i++) {
      const { record } = await createGenericRecord(driveA, {
        bytes: `page-bytes-${i}`,
        fileName: `page-${i}.jpg`,
      });
      created.push(record.id);
    }
    // Drain to the actual end state rather than to a single quiet round.
    //
    // `converge()` alone is not sufficient here and the difference is a real
    // race, not test flakiness for its own sake: creating a record nudges a
    // background exchange on a 50 ms debounce, and `transferFile` returns false
    // for a key whose transfer is already in flight. So a `/sync/now` round can
    // truthfully report "nothing shipped" while a concurrent background round is
    // mid-transfer, and converge() reads that as done. Under parallel test load
    // that happened often enough to fail this assertion intermittently.
    // (The idle pull interval is 600 s in this config, so rounds only happen
    // when driven — hence converge() inside the retry rather than beside it.)
    await eventually(async () => {
      await converge();
      const ids = new Set((await listRecords(driveB)).map((r) => r.id));
      for (const id of created) expect(ids.has(id)).toBe(true);
    });

    // No single exchange round carried more than the page limit.
    for (const entry of cloud.exchangeLog) {
      expect(entry.inRecords + entry.inAppRows).toBeLessThanOrEqual(PAGE_LIMIT);
      expect(entry.outRecords + entry.outAppRows).toBeLessThanOrEqual(PAGE_LIMIT);
    }
    // …and every record got there. With a per-round cap of PAGE_LIMIT and more
    // than PAGE_LIMIT records, that *entails* multiple shipping rounds, which is
    // what this test is about. Asserting the entailment rather than counting
    // rounds directly keeps it independent of how the background nudges happen
    // to interleave.
    const shippedIn = cloud.exchangeLog.reduce((n, e) => n + e.inRecords, 0);
    expect(shippedIn).toBeGreaterThanOrEqual(count);
    expect(count).toBeGreaterThan(PAGE_LIMIT);
  });

  it(
    "a watched file of a type no app recognizes reaches the other computer as other/other, with its own bytes (DRIVE-031)",
    { timeout: 60_000 },
    async () => {
      const watchDir = await mkdtemp(join(tmpdir(), "starkeep-wire-unknown-type-"));
      try {
        await writeFile(join(watchDir, "notes.xyz"), "bytes-of-an-unknown-type");
        const watchRes = await fetch(`${serverA.url}/watches`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ directoryPath: watchDir }),
        });
        expect(watchRes.status).toBe(200);

        const onB = await eventually(
          async () => {
            await converge();
            const found = (await listRecords(driveB)).find(
              (r) => r.original_filename === "notes.xyz",
            );
            expect(found, "notes.xyz on the second computer").toBeDefined();
            return found!;
          },
          { timeoutMs: 20_000 },
        );
        expect(onB.type).toBe("other/other");
        expect(await fetchBytes(driveB, onB.id)).toBe("bytes-of-an-unknown-type");

        // Drive's row reads "Synced" when the cloud's listing, which Drive reads through
        // this proxy, holds the record at the second computer's version or later.
        const cloudRes = await driveB.fetch(
          `/cloud/data/records?where=${encodeURIComponent(JSON.stringify({ type: "other/other" }))}`,
        );
        expect(cloudRes.status).toBe(200);
        const { records: inCloud } = (await cloudRes.json()) as {
          records: Array<{ id: string; type: string; version?: number }>;
        };
        const cloudCopy = inCloud.find((r) => r.id === onB.id);
        expect(cloudCopy, "notes.xyz in the cloud's listing").toBeDefined();
        expect(cloudCopy!.type).toBe("other/other");
        expect(onB.version).toEqual(expect.any(Number));
        expect(cloudCopy!.version).toBeGreaterThanOrEqual(onB.version!);
      } finally {
        await rm(watchDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "a delete and a restore of a file of a type no app recognizes reach the cloud and the other computer",
    { timeout: 60_000 },
    async () => {
      const { record } = await createGenericRecord(driveA, {
        type: "other/other",
        contentType: "application/octet-stream",
        bytes: "deleted-unknown-type",
        fileName: "deleted.xyz",
      });
      const ids = async (app: InstalledApp, path: string) => {
        const res = await app.fetch(path);
        expect(res.status).toBe(200);
        return ((await res.json()) as { records: Array<{ id: string }> }).records.map((r) => r.id);
      };
      await converge();
      expect(await ids(driveB, "/data/records?limit=1000")).toContain(record.id);

      const deleted = await driveA.fetch(`/data/records/${record.id}`, { method: "DELETE" });
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      await converge();
      expect(await ids(driveA, "/cloud/data/records?limit=1000")).not.toContain(record.id);
      expect(await ids(driveB, "/data/records?limit=1000")).not.toContain(record.id);
      expect(await ids(driveB, "/data/records?limit=1000&deleted=only")).toContain(record.id);

      const restored = await driveB.fetch(`/data/records/${record.id}/restore`, { method: "POST" });
      expect(restored.status, await restored.clone().text()).toBe(200);
      await converge();
      expect(await ids(driveB, "/cloud/data/records?limit=1000")).toContain(record.id);
      expect(await ids(driveA, "/data/records?limit=1000")).toContain(record.id);
      expect(await fetchBytes(driveA, record.id)).toBe("deleted-unknown-type");
    },
  );

  // STA-192: the watcher skips the 6 GB video, which exceeds the 3 GiB watch limit,
  // so the video never joins the library and this test never reaches upload.
  it.fails(
    "a 6 GB video added to a watched folder reaches the cloud (BYTES-017)",
    { timeout: 60_000 },
    async () => {
      const watchDir = await mkdtemp(join(tmpdir(), "starkeep-wire-6gb-"));
      try {
        // Sparse: 6 GB on paper, nothing on disk until written.
        const video = join(watchDir, "holiday.mp4");
        await writeFile(video, "");
        await truncate(video, 6 * 1024 ** 3);
        const watchRes = await fetch(`${serverA.url}/watches`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ directoryPath: watchDir }),
        });
        expect(watchRes.status).toBe(200);

        await eventually(
          async () => {
            await converge();
            const names = (await listRecords(driveB)).map((r) => r.original_filename);
            expect(names, "the video's record on the other computer, through the cloud").toContain(
              "holiday.mp4",
            );
          },
          { timeoutMs: 20_000 },
        );
      } finally {
        await rm(watchDir, { recursive: true, force: true });
      }
    },
  );
});

describe("two nodes producing the same file", () => {
  /**
   * The regression test for the sync wedge of 2026-08-29.
   *
   * `common_data_records` enforces `UNIQUE(original_filename, content_hash)` over
   * live rows. Before record ids were content-addressed, two nodes that
   * produced the same file each minted their own ULID, and applying the second
   * one raised that constraint out of the exchange loop — which stopped **all**
   * sync for the app, in both directions, permanently, while `/sync/now` went
   * on answering 200.
   *
   * This is not a contrived state. Deriving on each device rather than shipping
   * derived bytes is the design, so two devices sweeping one library both
   * derive the same rendition; two devices importing one SD card both ingest
   * the same photo. Either way the second copy to arrive is the one that used
   * to break everything.
   *
   * Found by a tier-3 cloud journey, which is an expensive place to find it.
   * That is why it is asserted here.
   */
  it("converge on one record instead of wedging the exchange", { timeout: 30_000 }, async () => {
    const bytes = "same-bytes-on-both-nodes";
    const fileName = "collision.jpg";

    // Independently, with no sync in between — the race the bug needs.
    const { record: onA } = await createGenericRecord(driveA, { bytes, fileName });
    const { record: onB } = await createGenericRecord(driveB, { bytes, fileName });

    // Same file, same id, without either node having heard of the other. This
    // is the property the whole fix rests on; everything below is what it buys.
    expect(onB.id).toBe(onA.id);

    // The exchange completes. Before the fix this threw and `converge` never
    // finished, because no round could get past the colliding row.
    await converge();

    // One record, not two, and it is that one.
    const seenByA = (await listRecords(driveA)).filter((r) => r.original_filename === fileName);
    const seenByB = (await listRecords(driveB)).filter((r) => r.original_filename === fileName);
    expect(seenByA).toHaveLength(1);
    expect(seenByB).toHaveLength(1);
    expect(seenByA[0]!.id).toBe(onA.id);
    expect(seenByB[0]!.id).toBe(onA.id);

    // And it is a real record on both sides, not a row that merged into a
    // broken state: the bytes are resident and readable from each node's own
    // object store.
    expect(await fetchBytes(driveA, onA.id)).toBe(bytes);
    expect(await fetchBytes(driveB, onA.id)).toBe(bytes);
  });

  it(
    "keeps sync working afterwards, which is what the wedge took away",
    { timeout: 30_000 },
    async () => {
      // The collision's cost was never the one record — it was that every later
      // round died at the same place. A record created after the collision has to
      // still cross the wire.
      const { record } = await createGenericRecord(driveA, {
        bytes: "after-the-collision",
        fileName: "after-collision.jpg",
      });
      await converge();

      const arrived = (await listRecords(driveB)).find((r) => r.id === record.id);
      expect(arrived).toBeDefined();
      expect(await fetchBytes(driveB, record.id)).toBe("after-the-collision");
    },
  );

  /**
   * The other half of the same decision, and the reason `parent_id` is in the
   * key rather than only the filename and the bytes.
   *
   * Two copies of one photo under different names are two legal records. A
   * derived file is named after its *parent's filename*, and nothing makes a
   * filename unique, so two parents can hand their renditions one name; strip
   * EXIF on the way — which every derivation does — and the derived bytes are
   * identical too. Keyed on filename and bytes alone, those two renditions are
   * one record, and `parent_id` is a single scalar column, so the second one
   * registered does not join the first: it takes the first original's rendition
   * away, on one node, with no sync involved and nothing reported.
   */
  it("keeps two originals' identical renditions apart", { timeout: 30_000 }, async () => {
    const originalBytes = "one-photo-two-copies";
    const derivedBytes = "one-rendition-either-way";
    const derivedName = "thumb_copy.jpg";

    const { record: copyOne } = await createGenericRecord(driveA, {
      bytes: originalBytes,
      fileName: "copy-one.jpg",
    });
    const { record: copyTwo } = await createGenericRecord(driveA, {
      bytes: originalBytes,
      fileName: "copy-two.jpg",
    });
    expect(copyTwo.id).not.toBe(copyOne.id);

    const { record: fromOne } = await createGenericRecord(driveA, {
      bytes: derivedBytes,
      fileName: derivedName,
      parentId: copyOne.id,
    });
    const { record: fromTwo } = await createGenericRecord(driveA, {
      bytes: derivedBytes,
      fileName: derivedName,
      parentId: copyTwo.id,
    });

    // Two records, each still under the original it came from. Keyed without
    // the parent these are one id, and the second registration overwrites the
    // first row's `parent_id` — so this assertion is the whole point.
    expect(fromTwo.id).not.toBe(fromOne.id);
    expect(fromOne.parent_id).toBe(copyOne.id);
    expect(fromTwo.parent_id).toBe(copyTwo.id);

    // Each original still has its own rendition and only its own.
    for (const [parent, child] of [
      [copyOne, fromOne],
      [copyTwo, fromTwo],
    ] as const) {
      const children = await listRecords(
        driveA,
        `?where=${encodeURIComponent(JSON.stringify({ parent_id: parent.id }))}`,
      );
      expect(children.map((r) => r.id)).toEqual([child.id]);
    }

    // And both survive the wire intact rather than merging on the way.
    await converge();
    for (const [parent, child] of [
      [copyOne, fromOne],
      [copyTwo, fromTwo],
    ] as const) {
      const children = await listRecords(
        driveB,
        `?where=${encodeURIComponent(JSON.stringify({ parent_id: parent.id }))}`,
      );
      expect(children.map((r) => r.id)).toEqual([child.id]);
      expect(await fetchBytes(driveB, child.id)).toBe(derivedBytes);
    }
  });

  /**
   * Parentage narrows the key, so it has to be checked that it does not narrow
   * away the convergence the key exists for. Two nodes deriving one rendition
   * from one parent is the production shape — deriving on each device rather
   * than shipping derived bytes is the design — and the child ids agree only
   * because the parent id does.
   */
  it(
    "still converges when two nodes derive one rendition from one parent",
    { timeout: 30_000 },
    async () => {
      const { record: parent } = await createGenericRecord(driveA, {
        bytes: "the-shared-original",
        fileName: "shared-original.jpg",
      });
      await converge();

      const derived = "the-same-rendition";
      const derivedName = "thumb_shared-original.jpg";
      const { record: onA } = await createGenericRecord(driveA, {
        bytes: derived,
        fileName: derivedName,
        parentId: parent.id,
      });
      const { record: onB } = await createGenericRecord(driveB, {
        bytes: derived,
        fileName: derivedName,
        parentId: parent.id,
      });
      expect(onB.id).toBe(onA.id);

      await converge();
      for (const node of [driveA, driveB]) {
        const children = await listRecords(
          node,
          `?where=${encodeURIComponent(JSON.stringify({ parent_id: parent.id }))}`,
        );
        expect(children.map((r) => r.id)).toEqual([onA.id]);
        expect(await fetchBytes(node, onA.id)).toBe(derived);
      }
    },
  );
});

describe("app-specific rows across the wire", () => {
  const manifest = testAppManifest();
  let appA: InstalledApp;

  it("rows from A reach the cloud but do not land on B until the app is installed there", async () => {
    appA = await installApp(serverA, manifest);
    cloud.installApp(manifest);

    const insert = await appA.fetch("/app-data/db/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ row: { note_id: "wire-note", body: "from A" } }),
    });
    expect(insert.status).toBe(200);

    await converge();
    // The row is in the cloud responder's app table…
    expect(cloud.appRows("testapp", "notes").map((r) => r["note_id"])).toContain("wire-note");
    // …but B runs no engine for the app (not installed there): only Drive.
    const statusB = await driveB.fetch("/sync/status");
    const { perApp } = (await statusB.json()) as { perApp: Array<{ appId: string }> };
    expect(perApp.map((e) => e.appId)).toEqual(["starkeep-drive"]);
  });

  it("installing the app on B backfills the rows", async () => {
    const appB = await installApp(serverB, manifest);
    await converge();
    await eventually(async () => {
      const rows = await appB.fetch("/app-data/db/notes");
      expect(rows.status).toBe(200);
      const { rows: data } = (await rows.json()) as { rows: Array<Record<string, unknown>> };
      expect(data.map((r) => r["note_id"])).toContain("wire-note");
    });
  });
});

describe("app-specific files across the wire", () => {
  const filesManifest = testAppManifest({ id: "files-app" });
  let filesA: InstalledApp;
  let filesB: InstalledApp;

  beforeAll(async () => {
    filesA = await installApp(serverA, filesManifest);
    filesB = await installApp(serverB, filesManifest);
    cloud.installApp(filesManifest);
  });

  /** Resolve an app-private file's bytes through the presigned GET, or null on 404. */
  async function coverBytes(app: InstalledApp, subKey: string): Promise<string | null> {
    const res = await app.fetch(`/app-data/files/${subKey}`);
    if (res.status === 404) return null;
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const bytes = await fetch(url);
    expect(bytes.status).toBe(200);
    return bytes.text();
  }

  it(
    "a cover set on A uploads to the cloud and resolves on B with its bytes",
    { timeout: 30_000 },
    async () => {
      await putAppFile(filesA, "cover", "cover-from-A", "image/png");

      // Drained to the end state rather than trusting one quiet round.
      // `converge()` stops when a round reports nothing applied and nothing
      // shipped, and that is not the same as "finished": creating a file nudges a
      // background exchange on a 50 ms debounce, and `transferFile` returns false
      // for a key whose transfer is already in flight — so a `/sync/now` round can
      // truthfully report quiet while the background round is mid-transfer.
      await eventually(async () => {
        await converge();
        // Reached the cloud: the index row landed in the cloud-side app table.
        const cloudKeys = cloud
          .appRows("files-app", "_starkeep_sync_records")
          .map((r) => r["object_storage_key"]);
        expect(cloudKeys).toContain(`apps/files-app/${FAKE_CLOUD_USER_ID}/syncable/cover`);
        // And the blob is resident in cloud storage.
        expect(await cloud.hasBlob(`apps/files-app/${FAKE_CLOUD_USER_ID}/syncable/cover`)).toBe(
          true,
        );
      });

      // Came down to B: existence (index) + bytes (blob) both resident locally.
      await eventually(async () => {
        await converge();
        expect(await coverBytes(filesB, "cover")).toBe("cover-from-A");
      });
    },
  );

  it("a cover set on the cloud syncs down to a local server", { timeout: 30_000 }, async () => {
    // Originates the write on the cloud side, as the cloud-served app would
    // via the broker's presign → upload → register flow.
    await cloud.setAppFile("files-app", "banner", "cover-from-cloud", "image/png");

    await eventually(async () => {
      await converge();
      expect(await coverBytes(filesA, "banner")).toBe("cover-from-cloud");
    });
  });
});

describe("blob staging across the wire", () => {
  it("a one-shot blob failure stages the record on B and the next round repairs it", async () => {
    const { record } = await createGenericRecord(driveA, {
      bytes: "staged-bytes",
      fileName: "staged.jpg",
    });
    await syncNow(driveA); // record + blob now in the cloud

    // Fails for every round this call makes, not just the first. `/sync/now`
    // drains in rounds and no longer reports a round whose transfer failed as
    // complete, so a single-shot failure is repaired inside the same call and
    // the staged state is never observable from outside.
    cloud.failures.blobGets = 100;
    await syncNow(driveB); // blob download fails → staged, watermark held

    const bytesWhileStaged = await driveB.fetch(`/data/records/${record.id}/file-url`);
    expect(bytesWhileStaged.status).not.toBe(200);

    // Next rounds repair: blob lands and the record is fully resident.
    cloud.failures.blobGets = 0;
    await eventually(async () => {
      await syncNow(driveB);
      expect(await fetchBytes(driveB, record.id)).toBe("staged-bytes");
    });
  });
});

describe("an original lost on the device that took it, before it uploaded", () => {
  // STA-190: nothing tells the other devices that the original is gone, so they
  // go on answering that the cloud holds it.
  it.fails(
    "the other computer says the original is not available anywhere, not that it is in the cloud (BYTES-011)",
    { timeout: 60_000 },
    async () => {
      // A plays the phone. Its uploads fail while the photo is new, so the
      // original never reaches the cloud before A loses it.
      cloud.failures.blobPuts = 1_000_000;
      try {
        const { status, body } = await registerWithBytes(driveA, {
          type: "image/jpeg",
          contentType: "image/jpeg",
          bytes: `camera-roll-photo-${Math.random()}`,
          fileName: "lost-before-upload.jpg",
          fidelity: 6000,
        });
        expect(status, JSON.stringify(body)).toBeLessThan(300);
        const id = body.record!.id;
        const res = await driveA.fetch(`/data/records/${id}`);
        const row = ((await res.json()) as { record: Record<string, string> }).record;
        const path = row.path!;
        const key = row.objectStorageKey ?? row.object_storage_key;
        expect(path.startsWith(serverA.starkeepDir)).toBe(true);
        // The member deletes the photo from the camera roll.
        await rm(path);
        cloud.failures.blobPuts = 0;

        await converge();
        // The original never reached the cloud.
        expect(key).toBeTruthy();
        expect(cloud.blobPutLog).not.toContain(key);
        const where = encodeURIComponent(JSON.stringify({ id }));
        const listed = await driveB.fetch(`/data/records?where=${where}`);
        expect(listed.status).toBe(200);
        const [onB] = (
          (await listed.json()) as {
            records: Array<{ id: string; stand_ins: { original_placement: string } }>;
          }
        ).records;
        expect(onB?.id, "the photo's record on the other computer").toBe(id);
        expect(["here", "cloud"]).not.toContain(onB!.stand_ins.original_placement);
      } finally {
        cloud.failures.blobPuts = 0;
      }
    },
  );
});

describe("verification and repair across the wire", () => {
  /**
   * Delete a common record from a running server's SQLite, behind its back.
   *
   * The point of the case is a loss the node itself did not perform — a
   * corrupted page, a restore from an older backup, a bug in something else. A
   * deletion the server *made* would write a tombstone and sync it, which is
   * ordinary convergence and not what the digest exists for.
   */
  function loseCommonRecord(server: LocalDataServer, id: string): void {
    // The server may still be finishing a write from the last sync round. Wait
    // for its lock rather than failing with "database is locked".
    const db = new DatabaseSync(join(server.starkeepDir, "data.db"), { timeout: 5_000 });
    try {
      db.prepare("DELETE FROM common_data_records WHERE id = ?").run(id);
    } finally {
      db.close();
    }
  }

  async function verifyDrive(app: InstalledApp) {
    const res = await app.fetch("/sync/verify", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      channels: Array<{
        appId: string;
        result: {
          supported: boolean;
          localRows: number;
          peerRows: number;
          divergentBuckets: number;
          missingLocally: number;
        } | null;
        error: string | null;
      }>;
    };
    const drive = body.channels.find((c) => c.appId === "starkeep-drive");
    expect(drive, "the Drive channel must be among the verified channels").toBeDefined();
    expect(drive!.error).toBeNull();
    expect(drive!.result?.supported, "the peer must have answered with a digest").toBe(true);
    return drive!.result!;
  }

  it(
    "finds a row lost from the middle of B's table and repairs it",
    { timeout: 60_000 },
    async () => {
      // The whole digest/repair mechanism has only ever run in-process. Over the
      // wire it has three more places to fail than the engine tests can see: the
      // digest has to survive JSON both ways, the peer has to be a responder that
      // actually computes buckets rather than a harness, and the repair floor has
      // to reach the SQLite state store and come back out on the next tick.
      const created = [];
      for (let i = 0; i < 3; i += 1) {
        const { record } = await createGenericRecord(driveA, {
          bytes: `verify-bytes-${i}`,
          fileName: `verify-${i}.jpg`,
        });
        created.push(record);
      }
      await converge();
      for (let i = 0; i < 3; i += 1) {
        expect(await fetchBytes(driveB, created[i]!.id)).toBe(`verify-bytes-${i}`);
      }

      // Lose the middle row on B. Not the newest: B's coverage watermark is a
      // MAX per author, so a loss underneath it leaves the watermark exactly
      // where it was and the cloud goes on believing B holds the row.
      const lost = created[1]!;
      loseCommonRecord(serverB, lost.id);

      // An ordinary round is blind to it, which is the finding the digest exists
      // for rather than a quirk of this test.
      const blind = await syncNow(driveB);
      expect(blind.applied).toBe(0);
      expect((await listRecords(driveB)).some((r) => r.id === lost.id)).toBe(false);

      // The check sees it, in the direction that means "am I whole?".
      const found = await verifyDrive(driveB);
      expect(found.missingLocally).toBeGreaterThan(0);
      expect(found.localRows).toBe(found.peerRows - 1);
      // And it is not confused about which side lost something: the cloud is
      // missing nothing, so the outbound repair trigger stays silent.
      expect(found.divergentBuckets).toBe(0);

      // The repair is armed, not performed — the ordinary scan carries it out on
      // the next round, through the path every other test already exercises.
      await eventually(async () => {
        await syncNow(driveB);
        expect(await fetchBytes(driveB, lost.id)).toBe("verify-bytes-1");
      });

      // …and the follow-up check reports whole, so the floor retired rather than
      // leaving the channel re-shipping that range forever.
      const after = await verifyDrive(driveB);
      expect(after.missingLocally).toBe(0);
      expect(after.divergentBuckets).toBe(0);
      expect(after.localRows).toBe(after.peerRows);
    },
  );

  // STA-191: nothing on the computer notices that the cloud lost the bytes.
  it.fails(
    "puts a photo's original back in the cloud from the computer that holds it, after the cloud lost its bytes (BYTES-013)",
    { timeout: 60_000 },
    async () => {
      const { record } = await createRecordWithBytes(driveA, {
        bytes: "photo-original-bytes-the-cloud-loses",
        fileName: "lost-in-the-cloud.jpg",
      });
      await converge();
      const res = await driveA.fetch(`/data/records/${record.id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      const row = (body.record ?? body) as {
        objectStorageKey?: string;
        object_storage_key?: string;
      };
      const key = (row.objectStorageKey ?? row.object_storage_key)!;
      expect(key).toBeTruthy();
      const cloudObjects = new FsObjectStorageAdapter({ basePath: join(cloud.dir, "objects") });
      await cloudObjects.init();
      await eventually(async () => {
        await converge();
        expect(await cloudObjects.has(key)).toBe(true);
      });
      // The computer still holds the original.
      expect(await fetchBytes(driveA, record.id)).toBe("photo-original-bytes-the-cloud-loses");

      // The cloud's storage loses the bytes, behind every node's back.
      await cloudObjects.delete(key);
      expect(await cloudObjects.has(key)).toBe(false);

      // The computer keeps running, and syncs.
      await eventually(
        async () => {
          await syncNow(driveA);
          expect(await cloudObjects.has(key), "the original's bytes in the cloud").toBe(true);
        },
        { timeoutMs: 20_000 },
      );
      const back = await cloudObjects.get(key);
      expect(Buffer.from(back!.data).toString()).toBe("photo-original-bytes-the-cloud-loses");
    },
  );

  it("reports a healthy channel as whole, in both directions", async () => {
    await converge();
    const result = await verifyDrive(driveA);
    expect(result.divergentBuckets).toBe(0);
    expect(result.missingLocally).toBe(0);
    expect(result.localRows).toBe(result.peerRows);
  });
});

describe("restart durability", () => {
  it(
    "B restarts mid-stream, restores watermarks, and converges without a re-ship storm",
    { timeout: 60_000 },
    async () => {
      await converge();

      // Restart B on the same data dir and port.
      const { starkeepDir, port } = serverB;
      await serverB.stopKeepData();
      serverB = await startLocalDataServer({ starkeepDir, port });
      driveB = await builtinAppCreds(serverB, "starkeep-drive");

      cloud.clearExchangeLog();
      const quiet = await syncNow(driveB);
      // Watermarks/HLC came back from the SQLite state store: nothing re-ships,
      // nothing re-applies.
      expect(quiet).toEqual({ applied: 0, shipped: 0, complete: true });
      expect(
        cloud.exchangeLog.filter((e) => e.appId === "starkeep-drive" && e.inRecords > 0),
      ).toEqual([]);

      // And new writes still converge after the restart.
      const { record } = await createGenericRecord(driveA, {
        bytes: "post-restart-bytes",
        fileName: "post-restart.jpg",
      });
      await converge();
      expect(await fetchBytes(driveB, record.id)).toBe("post-restart-bytes");
    },
  );
});
