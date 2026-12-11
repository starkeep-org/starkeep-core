/**
 * Grant enforcement through the HTTP surface: an app sees exactly its
 * declared types. (Plan §2 Tier-1 cases + §6 built-ins.)
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import {
  installApp,
  builtinAppCreds,
  testAppManifest,
  readOnlyAppManifest,
  createRecordWithBytes,
  listRecords,
  type InstalledApp,
} from "../helpers.js";

let server: LocalDataServer;
let imageApp: InstalledApp; // readwrite jpg/png + metadataWrite
let pdfReader: InstalledApp; // read-only pdf
let drive: InstalledApp;

beforeAll(async () => {
  server = await startLocalDataServer();
  imageApp = await installApp(server, testAppManifest());
  pdfReader = await installApp(server, readOnlyAppManifest());
  drive = await builtinAppCreds(server, "starkeep-drive");
}, 60_000);

afterAll(async () => {
  await server.stop();
});

describe("write grants", () => {
  it("read-only grant → 403 on record create of that type", async () => {
    const res = await pdfReader.fetch("/data/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "document/pdf",
        contentType: "application/pdf",
        contentHash: "a".repeat(64),
        sizeBytes: 1,
      }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; detail?: string };
    expect(body.error).toBe("AccessDenied");
    expect(body.detail).toContain("readwrite");
  });

  it("no grant at all → 403 on create (jpg from the pdf app)", async () => {
    const res = await pdfReader.fetch("/data/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "image/jpeg",
        contentType: "image/jpeg",
        contentHash: "b".repeat(64),
        sizeBytes: 1,
      }),
    });
    expect(res.status).toBe(403);
  });

  it("byte uploads are category-gated too", async () => {
    const res = await pdfReader.fetch("/data/files?type=document/pdf", {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: Buffer.from("pdf bytes"),
    });
    expect(res.status).toBe(403); // read grant ≠ category write
    const presign = await pdfReader.fetch("/files/presign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: `common-data/local/document/aa/${"a".repeat(64)}` }),
    });
    expect(presign.status).toBe(403);
  });
});

describe("read visibility", () => {
  it("ungranted types are invisible in /data/records and /data/types", async () => {
    const created = await createRecordWithBytes(imageApp, { fileName: "secret.jpg" });

    const visible = await listRecords(imageApp);
    expect(visible.some((r) => r.id === created.record.id)).toBe(true);

    const invisible = await listRecords(pdfReader);
    expect(invisible.some((r) => r.id === created.record.id)).toBe(false);

    const typesRes = await pdfReader.fetch("/data/types");
    const types = (await typesRes.json()) as {
      types: Array<{ record_type: string }>;
      total: number;
    };
    expect(types.types.some((t) => t.record_type === "image/jpeg")).toBe(false);
  });

  // The cloud answers the same pair. Before 2026-09-29 the local server read
  // the record, and served its bytes, to any installed app.
  it("an ungranted type answers 403 on the single-record read and on file-url", async () => {
    const created = await createRecordWithBytes(imageApp, { fileName: "secret-by-id.jpg" });
    const id = created.record.id;

    expect((await imageApp.fetch(`/data/records/${id}`)).status).toBe(200);
    expect((await imageApp.fetch(`/data/records/${id}/file-url`)).status).toBe(200);

    const read = await pdfReader.fetch(`/data/records/${id}`);
    expect(read.status).toBe(403);
    expect(await read.json()).toEqual({ error: "Forbidden" });
    const fileUrl = await pdfReader.fetch(`/data/records/${id}/file-url`);
    expect(fileUrl.status).toBe(403);
    expect(await fileUrl.json()).toEqual({ error: "Forbidden" });
  });

  it("a missing record still answers 404 to an app without the grant", async () => {
    const missing = "01NOSUCHRECORD000000000000";
    expect((await pdfReader.fetch(`/data/records/${missing}`)).status).toBe(404);
    expect((await pdfReader.fetch(`/data/records/${missing}/file-url`)).status).toBe(404);
  });

  it("category-widening: a jpg grant permits category file ops on png bytes (pinned-intentional)", async () => {
    // imageApp declares jpg AND png; use a one-extension app to pin widening.
    const jpgOnly = await installApp(server, {
      id: "jpg-only",
      name: "Jpg Only",
      version: "1.0.0",
      tier: "community",
      infraRequirements: {
        fileAccess: [
          { types: ["image/jpeg"], access: "readwrite", metadataWrite: false, rationale: "t" },
        ],
      },
    });
    // png is a different extension in the same category (image) — the
    // category-level byte upload is allowed by design.
    const res = await jpgOnly.fetch("/data/files?type=image/png", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: Buffer.from("png-bytes"),
    });
    expect(res.status).toBe(200);
    // …but the record-level write on type png stays denied (extension-exact).
    const record = await jpgOnly.fetch("/data/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "image/png",
        contentType: "image/png",
        contentHash: "c".repeat(64),
        sizeBytes: 1,
      }),
    });
    expect(record.status).toBe(403);
  });
});

describe("all-access identities", () => {
  it("starkeep-drive reads and writes every type with no grant rows", async () => {
    const created = await createRecordWithBytes(drive, { fileName: "drive.jpg" });
    expect(created.record.id).toBeDefined();
    // Drive sees records created by other apps.
    const fromImageApp = await createRecordWithBytes(imageApp, { fileName: "other.jpg" });
    const driveList = await listRecords(drive);
    expect(driveList.some((r) => r.id === fromImageApp.record.id)).toBe(true);
    expect((await drive.fetch(`/data/records/${fromImageApp.record.id}`)).status).toBe(200);
    expect((await drive.fetch(`/data/records/${fromImageApp.record.id}/file-url`)).status).toBe(
      200,
    );
  });
});

describe("metadata writes", () => {
  it("metadataWrite grant allows category metadata and validates columns", async () => {
    const { record } = await createRecordWithBytes(imageApp, { fileName: "meta.jpg" });
    const ok = await imageApp.fetch(`/data/records/${record.id}/metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ typeId: "image/jpeg", metadata: { width: 800, height: 600 } }),
    });
    expect(ok.status).toBe(200);

    const read = await imageApp.fetch(`/data/records/${record.id}/metadata/image`);
    const meta = (await read.json()) as { metadata: Record<string, unknown> };
    expect(meta.metadata).toMatchObject({ width: 800, height: 600 });

    const unknownColumn = await imageApp.fetch(`/data/records/${record.id}/metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ typeId: "image/jpeg", metadata: { not_a_column: 1 } }),
    });
    expect(unknownColumn.status).toBe(400);
  });

  // STA-159: the local data server refuses metadata writes from a readwrite
  // grant that leaves metadataWrite out.
  it.fails(
    "a readwrite grant writes metadata in its category without asking for metadataWrite (APP-LIFE-015)",
    async () => {
      const writer = await installApp(server, {
        id: "readwrite-no-metadata-flag",
        name: "Readwrite Images",
        version: "1.0.0",
        tier: "community",
        infraRequirements: {
          fileAccess: [{ types: ["image/jpeg"], access: "readwrite", rationale: "t" }],
        },
      });
      const { record } = await createRecordWithBytes(writer, { fileName: "readwrite-meta.jpg" });
      const res = await writer.fetch(`/data/records/${record.id}/metadata`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ typeId: "image/jpeg", metadata: { width: 640, height: 480 } }),
      });
      expect(await res.text()).not.toContain("AccessDenied");
      expect(res.status).toBe(200);
      const read = await writer.fetch(`/data/records/${record.id}/metadata/image`);
      const meta = (await read.json()) as { metadata: Record<string, unknown> };
      expect(meta.metadata).toMatchObject({ width: 640, height: 480 });
    },
  );

  it("no metadataWrite grant → 403", async () => {
    const { record } = await createRecordWithBytes(imageApp, { fileName: "meta2.jpg" });
    const res = await pdfReader.fetch(`/data/records/${record.id}/metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ typeId: "image/jpeg", metadata: { width: 1 } }),
    });
    expect(res.status).toBe(403);
  });

  it("`other`-category records have no metadata table (400 even for Drive)", async () => {
    // The record has to exist, on both verbs. The write route now derives the
    // category from the record's own type, so it resolves the record before it
    // can know there is no table — the same order the read route already used.
    const { record } = await createRecordWithBytes(drive, {
      fileName: "unmapped.zzz",
      type: "other/other",
      contentType: "application/octet-stream",
    });

    // Drive passes the grant check (all-access) and hits the no-table guard.
    const res = await drive.fetch(`/data/records/${record.id}/metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ typeId: "zzz-unmapped", metadata: { x: 1 } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("no metadata table");

    // Reading metadata for an `other`-category record yields null rather than
    // an error.
    const read = await drive.fetch(`/data/records/${record.id}/metadata/zzz-unmapped`);
    expect(read.status).toBe(200);
    expect(((await read.json()) as { metadata: unknown }).metadata).toBeNull();
  });

  it("a metadata write against a missing record is a 404", async () => {
    const res = await imageApp.fetch(`/data/records/someid/metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ typeId: "image/jpeg", metadata: { width: 1 } }),
    });
    expect(res.status).toBe(404);
  });

  // The body's typeId used to pick the category the grant was checked against
  // and the column names were validated against, while the table came from the
  // record. The two could disagree, and both consequences are covered here.
  describe("the record's type decides the table, not the body's typeId", () => {
    // An honest mismatch. Photos' viewer posted image metadata at a clip and
    // got `table common_data_record_video_metadata has no column named exif_present`
    // as a 500 out of the database. It is a 400 about the caller's own request.
    it("rejects an image-only column on a video record with a 400", async () => {
      const bothCategories = await installApp(server, {
        id: "image-and-video",
        name: "Image And Video",
        version: "1.0.0",
        tier: "community",
        infraRequirements: {
          fileAccess: [
            { types: ["image/jpeg"], access: "readwrite", metadataWrite: true, rationale: "t" },
            { types: ["video/mp4"], access: "readwrite", metadataWrite: true, rationale: "t" },
          ],
        },
      });
      const { record } = await createRecordWithBytes(bothCategories, {
        fileName: "clip.mp4",
        type: "video/mp4",
        contentType: "video/mp4",
      });

      const res = await bothCategories.fetch(`/data/records/${record.id}/metadata`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ typeId: "image", metadata: { exif_present: true } }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("exif_present");

      // A column both categories declare still writes, into the video table.
      const shared = await bothCategories.fetch(`/data/records/${record.id}/metadata`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ typeId: "image", metadata: { width: 1920, height: 1080 } }),
      });
      expect(shared.status).toBe(200);
      const read = await bothCategories.fetch(`/data/records/${record.id}/metadata/video`);
      expect((await read.json()).metadata).toMatchObject({ width: 1920, height: 1080 });
    });

    // The grant half, which is the one that mattered. `imageApp` holds
    // metadataWrite on image and nothing on video, and used to reach the video
    // table by naming its own category — writing every column the two share.
    it("refuses a category the app does not hold, however the body names it", async () => {
      const { record } = await createRecordWithBytes(drive, {
        fileName: "someone-elses.mp4",
        type: "video/mp4",
        contentType: "video/mp4",
      });
      const res = await imageApp.fetch(`/data/records/${record.id}/metadata`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ typeId: "image/jpeg", metadata: { width: 1, height: 2 } }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { detail: string }).detail).toContain("video");
    });
  });

  // The path's typeId addresses the metadata table and is caller-supplied, so
  // authorizing on the category it derives from let any grant in a category
  // read every record in that category. `jpgOnly` holds image/jpeg alone and
  // must not reach an image/png record's metadata.
  it("metadata reads are gated on the record's own type, not the path's", async () => {
    const jpgOnly = await installApp(server, {
      id: "jpg-only-metadata",
      name: "Jpg Only Metadata",
      version: "1.0.0",
      tier: "community",
      infraRequirements: {
        fileAccess: [
          { types: ["image/jpeg"], access: "readwrite", metadataWrite: true, rationale: "t" },
        ],
      },
    });
    const { record } = await createRecordWithBytes(imageApp, {
      fileName: "gated.png",
      type: "image/png",
      contentType: "image/png",
    });
    const res = await jpgOnly.fetch(`/data/records/${record.id}/metadata/image`);
    expect(res.status).toBe(403);

    // A record of its own granted type still reads.
    const mine = await createRecordWithBytes(jpgOnly, { fileName: "mine.jpg" });
    const okRes = await jpgOnly.fetch(`/data/records/${mine.record.id}/metadata/image`);
    expect(okRes.status).toBe(200);
  });

  it("ordinary apps cannot reach `other` at all (403 before the table guard)", async () => {
    const { record } = await createRecordWithBytes(drive, {
      fileName: "not-for-you.zzz",
      type: "other/other",
      contentType: "application/octet-stream",
    });
    const res = await imageApp.fetch(`/data/records/${record.id}/metadata`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ typeId: "zzz-unmapped", metadata: { x: 1 } }),
    });
    expect(res.status).toBe(403);
  });
});
