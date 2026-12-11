/**
 * Cross-app record labels over HTTP.
 *
 * The case that matters is the *cross-app* one: an app holding only a `read`
 * grant on a type, labelling records another app created. A test where the
 * origin app labels its own records would exercise none of what is new.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import {
  installApp,
  testAppManifest,
  createRecordWithBytes,
  type InstalledApp,
} from "../helpers.js";

let server: LocalDataServer;
/** Owns the images: readwrite on image/jpeg + image/png. */
let owner: InstalledApp;
/** Third party: **read-only** on image/jpeg, declares two label keys. */
let annotator: InstalledApp;
/** Declares no label keys at all. */
let silent: InstalledApp;

beforeAll(async () => {
  server = await startLocalDataServer();
  owner = await installApp(
    server,
    testAppManifest({
      id: "owner",
      infraRequirements: {
        fileAccess: [
          { types: ["image/jpeg", "image/png"], access: "readwrite", rationale: "test" },
        ],
        labelKeys: [{ key: "thumbnail", description: "A derived thumbnail" }],
      },
    }),
  );
  annotator = await installApp(
    server,
    testAppManifest({
      id: "annotator",
      infraRequirements: {
        // Read only. Labelling must work anyway — that is the whole point of
        // pricing a label write at a read grant.
        fileAccess: [{ types: ["image/jpeg"], access: "read", rationale: "test" }],
        labelKeys: [
          { key: "faces-detected", description: "Faces were found in this image" },
          { key: "face-count", description: "How many faces" },
        ],
      },
    }),
  );
  silent = await installApp(
    server,
    testAppManifest({
      id: "silent",
      infraRequirements: {
        fileAccess: [{ types: ["image/jpeg"], access: "read", rationale: "test" }],
      },
    }),
  );
}, 60_000);

afterAll(async () => {
  await server.stop();
});

async function setLabels(
  app: InstalledApp,
  labels: Array<{ recordId: string; key: string; value?: string }>,
): Promise<Response> {
  return app.fetch("/data/labels", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ labels }),
  });
}

async function replaceValues(
  app: InstalledApp,
  labels: Array<{ recordId: string; key: string; values: string[] }>,
): Promise<Response> {
  return app.fetch("/data/labels/values", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ labels }),
  });
}

describe("writing labels", () => {
  it("lets a read-only app label another app's record", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "read-grant.jpg" });

    const res = await setLabels(annotator, [
      { recordId: record.id, key: "faces-detected" },
      { recordId: record.id, key: "face-count", value: "3" },
    ]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ written: 2 });
  });

  it("rejects a key the app's manifest does not declare", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "undeclared.jpg" });
    const res = await setLabels(annotator, [{ recordId: record.id, key: "not-declared" }]);
    expect(res.status).toBe(400);
    expect((await res.json()).detail).toContain("not declared");
  });

  it("rejects every key from an app that declared none", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "silent.jpg" });
    const res = await setLabels(silent, [{ recordId: record.id, key: "anything" }]);
    expect(res.status).toBe(400);
  });

  it("403s a label on a type the app cannot read", async () => {
    // annotator has image/jpeg only; this is a png.
    const { record } = await createRecordWithBytes(owner, {
      type: "image/png",
      contentType: "image/png",
      fileName: "unreadable.png",
    });
    const res = await setLabels(annotator, [{ recordId: record.id, key: "faces-detected" }]);
    expect(res.status).toBe(403);
  });

  it("rejects a label on a record that does not exist", async () => {
    const res = await setLabels(annotator, [
      { recordId: "01J000000000000000000MISSING", key: "faces-detected" },
    ]);
    expect(res.status).toBe(400);
  });

  it("rejects an oversized value", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "big-value.jpg" });
    const res = await setLabels(annotator, [
      { recordId: record.id, key: "face-count", value: "x".repeat(200) },
    ]);
    expect(res.status).toBe(400);
  });

  it("adds a second value to a key rather than overwriting", async () => {
    // A key is set-valued, so this is two rows and not an update. It is the
    // single behaviour change every writer has to know about, and it produces
    // no error — the key simply reads back as two answers at once.
    const { record } = await createRecordWithBytes(owner, { fileName: "upsert.jpg" });
    await setLabels(annotator, [{ recordId: record.id, key: "face-count", value: "1" }]);
    await setLabels(annotator, [{ recordId: record.id, key: "face-count", value: "9" }]);

    const counts = (await labelsFor(owner, record.id)).filter((l) => l.key === "face-count");
    expect(counts.map((l) => l.value).sort()).toEqual(["1", "9"]);
  });

  it("writes two values of one key in a single batch", async () => {
    // Deduped on three columns this batch collapses to one row, silently
    // turning a set-valued write into a single-valued one.
    const { record } = await createRecordWithBytes(owner, { fileName: "multi.jpg" });
    const res = await setLabels(annotator, [
      { recordId: record.id, key: "face-count", value: "1" },
      { recordId: record.id, key: "face-count", value: "2" },
    ]);
    expect(res.status).toBe(200);
    expect((await res.json()).written).toBe(2);

    const counts = (await labelsFor(owner, record.id)).filter((l) => l.key === "face-count");
    expect(counts.map((l) => l.value).sort()).toEqual(["1", "2"]);
  });

  it("updates a single-valued key in place with the set-valued write", async () => {
    // The endpoint that replaces: `9` arrives and `1` is tombstoned, in one
    // atomic step. This is what a plain write used to do, and what an app
    // treating a key as single-valued now has to ask for explicitly.
    const { record } = await createRecordWithBytes(owner, { fileName: "replace.jpg" });
    await setLabels(annotator, [{ recordId: record.id, key: "face-count", value: "1" }]);
    expect(
      (await replaceValues(annotator, [{ recordId: record.id, key: "face-count", values: ["9"] }]))
        .status,
    ).toBe(200);

    const counts = (await labelsFor(owner, record.id)).filter((l) => l.key === "face-count");
    expect(counts.map((l) => l.value)).toEqual(["9"]);
  });

  it("caps the values one key may hold on one record, counting stored rows", async () => {
    // The value-side counterpart of the per-app key cap. Counted over the batch
    // alone it is cleared by sending 32 values repeatedly — exactly the
    // smuggling channel it exists to close.
    const { record } = await createRecordWithBytes(owner, { fileName: "cap.jpg" });
    const values = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        recordId: record.id,
        key: "face-count",
        value: String(from + i),
      }));

    expect((await setLabels(annotator, values(0, 30))).status).toBe(200);
    // 30 stored + 5 new = 35, over the 32 cap, though the batch itself is tiny.
    const over = await setLabels(annotator, values(30, 5));
    expect(over.status).toBe(400);
    expect((await over.json()).detail).toContain("32 values");
    // Re-writing values it already holds costs no slots.
    expect((await setLabels(annotator, values(0, 30))).status).toBe(200);
  });

  it("retracts every value of a key when no value is given", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "retract-all.jpg" });
    await setLabels(annotator, [
      { recordId: record.id, key: "face-count", value: "1" },
      { recordId: record.id, key: "face-count", value: "2" },
      { recordId: record.id, key: "faces-detected" },
    ]);

    const res = await annotator.fetch("/data/labels/retract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ labels: [{ recordId: record.id, key: "face-count" }] }),
    });
    expect(res.status).toBe(200);

    // Only face-count went; the other key is untouched.
    expect((await labelsFor(owner, record.id)).map((l) => l.key)).toEqual(["faces-detected"]);
  });

  it("has no way to express another app's namespace", async () => {
    // app_id is server-set from the authenticated subject, so a request
    // carrying one is not rejected — it is simply not a thing the body has.
    // The label lands under the *caller's* id whatever it claims.
    const { record } = await createRecordWithBytes(owner, { fileName: "no-squat.jpg" });
    const res = await annotator.fetch("/data/labels", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        labels: [{ recordId: record.id, key: "faces-detected", appId: "owner" }],
      }),
    });
    expect(res.status).toBe(200);

    const labels = await labelsFor(owner, record.id);
    expect(labels.map((l) => l.app_id)).toEqual(["annotator"]);
  });
});

describe("reading labels", () => {
  it("hydrates labels only when include=labels is asked for", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "hydrate.jpg" });
    await setLabels(annotator, [{ recordId: record.id, key: "face-count", value: "2" }]);

    const withLabels = await listWith(owner, "?include=labels&limit=1000");
    const row = withLabels.find((r) => r.id === record.id)!;
    expect(row.labels).toEqual([
      { app_id: "annotator", key: "face-count", value: "2", label: "annotator/face-count" },
    ]);

    const without = await listWith(owner, "?limit=1000");
    expect(without.find((r) => r.id === record.id)!.labels).toBeUndefined();
  });

  it("renders each label the same way on the single-record route as on the list", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "single.jpg" });
    await setLabels(annotator, [{ recordId: record.id, key: "face-count", value: "3" }]);

    const res = await owner.fetch(`/data/records/${record.id}?include=labels`);
    expect(res.status).toBe(200);
    const { record: single } = (await res.json()) as { record: { labels: unknown[] } };
    expect(single.labels).toEqual([
      { app_id: "annotator", key: "face-count", value: "3", label: "annotator/face-count" },
    ]);
  });

  it("returns an empty array, not null, for a record with no labels", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "unlabelled.jpg" });
    const rows = await listWith(owner, "?include=labels&limit=1000");
    expect(rows.find((r) => r.id === record.id)!.labels).toEqual([]);
  });

  it("shows every app's labels to any app that can read the type", async () => {
    // No per-namespace read gating: labels are assertions offered to other
    // apps, so hiding who said what would defeat the point.
    const { record } = await createRecordWithBytes(owner, { fileName: "cross-read.jpg" });
    await setLabels(annotator, [{ recordId: record.id, key: "faces-detected" }]);
    await setLabels(owner, [{ recordId: record.id, key: "thumbnail" }]);

    const seenByAnnotator = await labelsFor(annotator, record.id);
    expect(new Set(seenByAnnotator.map((l) => l.label))).toEqual(
      new Set(["annotator/faces-detected", "owner/thumbnail"]),
    );
  });

  it("narrows hydration to the namespaces asked for with labelApps", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "narrow.jpg" });
    await setLabels(annotator, [{ recordId: record.id, key: "faces-detected" }]);
    await setLabels(owner, [{ recordId: record.id, key: "thumbnail" }]);

    const rows = await listWith(owner, "?include=labels&labelApps=owner&limit=1000");
    expect(rows.find((r) => r.id === record.id)!.labels).toEqual([
      { app_id: "owner", key: "thumbnail", value: "", label: "owner/thumbnail" },
    ]);
  });

  it("combines with include=metadata in the same comma list", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "both.jpg" });
    await setLabels(annotator, [{ recordId: record.id, key: "faces-detected" }]);

    const rows = await listWith(owner, "?include=metadata,labels&limit=1000");
    const row = rows.find((r) => r.id === record.id)!;
    expect(row.labels).toHaveLength(1);
    expect("metadata" in row).toBe(true);
  });
});

describe("reverse query", () => {
  it("finds records another app labelled, across the namespace boundary", async () => {
    const a = await createRecordWithBytes(owner, { fileName: "rev-a.jpg" });
    const b = await createRecordWithBytes(owner, { fileName: "rev-b.jpg" });
    await createRecordWithBytes(owner, { fileName: "rev-c.jpg" });
    await setLabels(annotator, [
      { recordId: a.record.id, key: "faces-detected" },
      { recordId: b.record.id, key: "faces-detected" },
    ]);

    const found = await listWith(owner, "?label=annotator/faces-detected&limit=1000");
    const ids = new Set(found.map((r) => r.id));
    expect(ids.has(a.record.id)).toBe(true);
    expect(ids.has(b.record.id)).toBe(true);
  });

  it("filters by exact value with labelValue", async () => {
    const one = await createRecordWithBytes(owner, { fileName: "val-1.jpg" });
    const two = await createRecordWithBytes(owner, { fileName: "val-2.jpg" });
    await setLabels(annotator, [
      { recordId: one.record.id, key: "face-count", value: "1" },
      { recordId: two.record.id, key: "face-count", value: "7" },
    ]);

    const found = await listWith(owner, "?label=annotator/face-count&labelValue=7&limit=1000");
    const ids = new Set(found.map((r) => r.id));
    expect(ids.has(two.record.id)).toBe(true);
    expect(ids.has(one.record.id)).toBe(false);
  });

  it("400s labelValue without label", async () => {
    const res = await owner.fetch("/data/records?labelValue=7");
    expect(res.status).toBe(400);
  });

  it("400s a malformed label ref", async () => {
    const res = await owner.fetch("/data/records?label=no-slash");
    expect(res.status).toBe(400);
  });

  it("400s a page_token this server did not issue, rather than restarting", async () => {
    // The reverse query pages with the grammar's token now, and the grammar
    // rejects a token it did not cut. Answering the first page instead is the
    // worse failure: a caller that asked to continue and got the beginning has
    // no way to notice, and pages forever.
    const res = await owner.fetch(
      "/data/records?label=annotator/faces-detected&page_token=hand-edited",
    );
    expect(res.status).toBe(400);
    expect(String(((await res.json()) as { error: string }).error)).toMatch(/page_token/);
  });

  it("continues a ?label= page from a token /data/labels cut", async () => {
    // The two routes read one table in one order, so their tokens are
    // interchangeable rather than merely similar. Before this phase they were
    // two encodings of the same page and neither would decode the other's.
    const made: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { record } = await createRecordWithBytes(owner, { fileName: `xfer-${i}.jpg` });
      made.push(record.id);
    }
    await setLabels(
      annotator,
      made.map((recordId) => ({ recordId, key: "faces-detected" })),
    );

    const labelsRes = await owner.fetch(
      `/data/labels?where=${encodeURIComponent(
        JSON.stringify({ app_id: "annotator", key: "faces-detected" }),
      )}&limit=1`,
    );
    expect(labelsRes.status).toBe(200);
    const labelsBody = (await labelsRes.json()) as {
      rows: Array<{ record_id: string }>;
      page_token: string | null;
    };
    expect(labelsBody.page_token).toBeTruthy();

    const recordsRes = await owner.fetch(
      `/data/records?label=annotator/faces-detected&limit=1000&page_token=${encodeURIComponent(
        labelsBody.page_token!,
      )}`,
    );
    expect(recordsRes.status).toBe(200);
    const { records } = (await recordsRes.json()) as { records: Array<{ id: string }> };
    // Everything the label route already handed out is behind the token, so the
    // record route continues from there rather than starting again.
    const seen = records.map((r) => r.id);
    expect(seen).not.toContain(labelsBody.rows[0]!.record_id);
    for (const id of made.filter((id) => id !== labelsBody.rows[0]!.record_id)) {
      expect(seen).toContain(id);
    }
  });

  it("pages to exhaustion without skipping or repeating", async () => {
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { record } = await createRecordWithBytes(owner, { fileName: `page-rev-${i}.jpg` });
      made.push(record.id);
    }
    await setLabels(
      annotator,
      made.map((id) => ({ recordId: id, key: "faces-detected" })),
    );

    const seen: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const res = await owner.fetch(
        `/data/records?label=annotator/faces-detected&limit=2${
          cursor ? `&page_token=${encodeURIComponent(cursor)}` : ""
        }`,
      );
      const body = (await res.json()) as {
        records: Array<{ id: string }>;
        nextCursor: string | null;
      };
      seen.push(...body.records.map((r) => r.id));
      cursor = body.nextCursor;
      expect(++guard).toBeLessThan(50);
    } while (cursor !== null);

    expect(new Set(seen).size).toBe(seen.length);
    for (const id of made) expect(seen).toContain(id);
  });
});

describe("reverse query across a partially-readable library", () => {
  it("returns only readable records, keeps pages full, and finds every match", async () => {
    // The case the reverse index's INCLUDE (record_type) column exists for.
    // annotator can read image/jpeg but not image/png, and owner labels both.
    // Two things have to hold at once: a page of N comes back with N matches
    // rather than however many survived a post-fetch filter, AND paging to
    // exhaustion still finds every readable match.
    const jpegIds: string[] = [];
    const pngIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const jpeg = await createRecordWithBytes(owner, { fileName: `mixed-${i}.jpg` });
      const png = await createRecordWithBytes(owner, {
        type: "image/png",
        contentType: "image/png",
        fileName: `mixed-${i}.png`,
      });
      jpegIds.push(jpeg.record.id);
      pngIds.push(png.record.id);
    }
    await setLabels(
      owner,
      [...jpegIds, ...pngIds].map((id) => ({ recordId: id, key: "thumbnail" })),
    );

    const seen: string[] = [];
    let cursor: string | null = null;
    let shortPages = 0;
    let guard = 0;
    do {
      const res = await annotator.fetch(
        `/data/records?label=owner/thumbnail&limit=2${
          cursor ? `&page_token=${encodeURIComponent(cursor)}` : ""
        }`,
      );
      const body = (await res.json()) as {
        records: Array<{ id: string; type: string }>;
        nextCursor: string | null;
      };
      // Nothing unreadable leaks, whatever the paging does.
      expect(body.records.every((r) => r.type === "image/jpeg")).toBe(true);
      if (body.nextCursor !== null && body.records.length < 2) shortPages++;
      seen.push(...body.records.map((r) => r.id));
      cursor = body.nextCursor;
      expect(++guard).toBeLessThan(50);
    } while (cursor !== null);

    // Every readable match, each exactly once — and none of the png ones.
    // (Other tests in this file label jpegs with the same key, so this is a
    // superset check rather than an equality one.)
    for (const id of jpegIds) expect(seen).toContain(id);
    for (const id of pngIds) expect(seen).not.toContain(id);
    expect(new Set(seen).size).toBe(seen.length);
    // The grant filter runs inside the scan, so no page short-changed the
    // caller on account of unreadable rows.
    expect(shortPages).toBe(0);
  });

  it("drops an orphaned label from a page without ending the results", async () => {
    // A label whose record was deleted in a way that raced sync: the label row
    // is still live while the record is gone. That is the one thing that can
    // still short a page, and the whole reason the contract is "page until
    // nextCursor is null" rather than "stop on a short page". Simulated by
    // tombstoning the record row directly, which is what an inbound delete
    // does without going through the label cascade.
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const { record } = await createRecordWithBytes(owner, { fileName: `orphan-${i}.jpg` });
      ids.push(record.id);
    }
    await setLabels(
      annotator,
      ids.map((id) => ({ recordId: id, key: "faces-detected" })),
    );

    // Wait for any write the server still holds rather than failing with
    // "database is locked".
    const db = new DatabaseSync(join(server.starkeepDir, "data.db"), { timeout: 5_000 });
    try {
      db.prepare(`UPDATE common_data_records SET deleted_at = updated_at WHERE id = ?`).run(ids[1]);
    } finally {
      db.close();
    }

    const pages: Array<{ size: number; last: boolean }> = [];
    const seen: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const res = await owner.fetch(
        `/data/records?label=annotator/faces-detected&limit=2${
          cursor ? `&page_token=${encodeURIComponent(cursor)}` : ""
        }`,
      );
      const body = (await res.json()) as {
        records: Array<{ id: string }>;
        nextCursor: string | null;
      };
      const matching = body.records.filter((r) => ids.includes(r.id));
      pages.push({ size: matching.length, last: body.nextCursor === null });
      seen.push(...matching.map((r) => r.id));
      cursor = body.nextCursor;
      expect(++guard).toBeLessThan(50);
    } while (cursor !== null);

    // The orphan is gone from the results...
    expect(seen).not.toContain(ids[1]);
    // ...but every other record is there, which only holds if the caller kept
    // paging past the short page the orphan produced.
    for (const id of [ids[0], ids[2], ids[3]]) expect(seen).toContain(id);
    expect(pages.some((p) => p.size < 2 && !p.last)).toBe(true);
  });
});

describe("retraction", () => {
  it("hides a retracted label from both read paths", async () => {
    const { record } = await createRecordWithBytes(owner, { fileName: "retract.jpg" });
    await setLabels(annotator, [{ recordId: record.id, key: "faces-detected" }]);

    const res = await annotator.fetch("/data/labels/retract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ labels: [{ recordId: record.id, key: "faces-detected" }] }),
    });
    expect(res.status).toBe(200);

    expect(await labelsFor(owner, record.id)).toEqual([]);
    const found = await listWith(owner, "?label=annotator/faces-detected&limit=1000");
    expect(found.some((r) => r.id === record.id)).toBe(false);
  });

  it("cannot retract another app's label", async () => {
    // Scoped by primary key, which contains the server-set app_id — so this
    // is a silent no-op rather than an error, and owner's label survives.
    const { record } = await createRecordWithBytes(owner, { fileName: "cross-retract.jpg" });
    await setLabels(owner, [{ recordId: record.id, key: "thumbnail" }]);

    await annotator.fetch("/data/labels/retract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ labels: [{ recordId: record.id, key: "thumbnail" }] }),
    });

    expect((await labelsFor(owner, record.id)).map((l) => l.label)).toEqual(["owner/thumbnail"]);
  });
});

describe("labels on create", () => {
  it("accepts labels in the same request as the record", async () => {
    const upload = await owner.fetch("/data/files?type=image/jpeg", {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: Buffer.from("create-with-labels"),
    });
    const { contentHash, sizeBytes } = (await upload.json()) as {
      contentHash: string;
      sizeBytes: number;
    };
    const res = await owner.fetch("/data/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "image/jpeg",
        contentType: "image/jpeg",
        contentHash,
        sizeBytes,
        fileName: "created-with-labels.jpg",
        labels: [{ key: "thumbnail" }],
      }),
    });
    expect(res.status).toBe(200);
    const { record } = (await res.json()) as { record: { id: string } };
    expect((await labelsFor(owner, record.id)).map((l) => l.label)).toEqual(["owner/thumbnail"]);
  });

  it("keeps the record when the labels are rejected, and says so", async () => {
    // The record and its labels share a request but NOT a transaction, so a
    // bad label cannot un-write the record. Reporting the failure while
    // admitting the record exists is the only honest answer — pretending the
    // whole call failed would have the caller retry the upload.
    const upload = await owner.fetch("/data/files?type=image/jpeg", {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: Buffer.from("create-with-bad-label"),
    });
    const { contentHash, sizeBytes } = (await upload.json()) as {
      contentHash: string;
      sizeBytes: number;
    };
    const res = await owner.fetch("/data/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "image/jpeg",
        contentType: "image/jpeg",
        contentHash,
        sizeBytes,
        fileName: "created-with-bad-label.jpg",
        labels: [{ key: "not-declared" }],
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: string;
      detail: string;
      record: { id: string };
      recordCreated: boolean;
    };
    expect(body.error).toBe("InvalidLabelWrite");
    expect(body.detail).toContain("not declared");
    expect(body.recordCreated).toBe(true);

    // The record really is there, and carries no labels — so the caller can
    // retry just the labels against POST /data/labels.
    const rows = await listWith(owner, "?include=labels&limit=1000");
    const created = rows.find((r) => r.id === body.record.id);
    expect(created, "the record was rolled back after all").toBeTruthy();
    expect(created!.labels).toEqual([]);
  });

  it("does not label a record a dedup hit returned — it is someone else's", async () => {
    // A byte-identical derived child of the same parent dedups to the existing
    // record. Re-labelling it from the second request would silently mutate a
    // record this call did not create.
    const { record: parent } = await createRecordWithBytes(owner, { fileName: "dedup-parent.jpg" });
    const bytes = Buffer.from("dedup-child-bytes");
    const upload = await owner.fetch("/data/files?type=image/jpeg", {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: bytes,
    });
    const { contentHash, sizeBytes } = (await upload.json()) as {
      contentHash: string;
      sizeBytes: number;
    };
    const create = (labels: Array<{ key: string }>) =>
      owner.fetch("/data/records", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "image/jpeg",
          contentType: "image/jpeg",
          contentHash,
          sizeBytes,
          fileName: "dedup-child.jpg",
          parentId: parent.id,
          labels,
        }),
      });

    const first = (await (await create([{ key: "thumbnail" }])).json()) as {
      record: { id: string };
    };
    const second = (await (await create([])).json()) as {
      record: { id: string };
      deduped?: boolean;
    };

    expect(second.deduped).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    // The first request's label survives the second request untouched.
    expect((await labelsFor(owner, first.record.id)).map((l) => l.label)).toEqual([
      "owner/thumbnail",
    ]);
  });
});

// The record-delete cascade has no test here on purpose: the local-data-server
// exposes no DELETE /data/records/:id. Deletion reaches labels through
// `sdk.data.delete` (covered in packages/sdk) and through the cloud handler's
// delete route (covered in its own tests).

describe("GET /data/label-keys", () => {
  it("enumerates every app's declared keys, not just the caller's", async () => {
    // Discoverability across apps is the reason keys are declared in a
    // manifest at all, so this must not be filtered by the caller's identity.
    const res = await silent.fetch("/data/label-keys");
    expect(res.status).toBe(200);
    const { labelKeys } = (await res.json()) as {
      labelKeys: Array<{ app_id: string; key: string; label: string; description: string }>;
    };
    const byLabel = new Map(labelKeys.map((k) => [k.label, k]));
    expect(byLabel.has("annotator/faces-detected")).toBe(true);
    expect(byLabel.has("owner/thumbnail")).toBe(true);
    expect(byLabel.get("annotator/face-count")!.description).toBe("How many faces");
  });

  it("filters to one app with ?app=", async () => {
    const res = await owner.fetch("/data/label-keys?app=annotator");
    const { labelKeys } = (await res.json()) as { labelKeys: Array<{ app_id: string }> };
    expect(labelKeys.length).toBeGreaterThan(0);
    expect(labelKeys.every((k) => k.app_id === "annotator")).toBe(true);
  });
});

// ---- helpers ---------------------------------------------------------------

interface WireLabel {
  app_id: string;
  key: string;
  /** Never null: a bare flag is the empty string. */
  value: string;
  label: string;
}

async function listWith(
  app: InstalledApp,
  query: string,
): Promise<Array<{ id: string; labels?: WireLabel[]; [k: string]: unknown }>> {
  const res = await app.fetch(`/data/records${query}`);
  if (!res.ok) throw new Error(`list failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { records: Array<{ id: string; labels?: WireLabel[] }> }).records;
}

async function labelsFor(app: InstalledApp, recordId: string): Promise<WireLabel[]> {
  const rows = await listWith(app, "?include=labels&limit=1000");
  return rows.find((r) => r.id === recordId)?.labels ?? [];
}
