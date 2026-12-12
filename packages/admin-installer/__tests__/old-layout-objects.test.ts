/** The S3 work of the move to the common data layout (STA-295, plan C5). */
import { describe, expect, it } from "vitest";
import {
  abortUploadsInProgress,
  cleanUpOldLayout,
  copyToCommonData,
  surveyOldLayout,
} from "../src/old-layout-objects";
import { FakeFilesBucket } from "./fake-files-bucket";

const GIB = 1024 ** 3;

describe("surveyOldLayout", () => {
  it("counts the files and their bytes over every page, and writes nothing", async () => {
    const bucket = new FakeFilesBucket();
    for (let i = 1; i <= 5; i++) bucket.put(`shared/u1/image/${i}`, { size: i });
    bucket.put("common-data/u1/image/9", { size: 100 });
    bucket.put("apps/photos/u1/cover", { size: 100 });
    expect(await surveyOldLayout(bucket.access)).toEqual({ files: 5, bytes: 15, archivedKeys: [] });
    expect(new Set(bucket.sent.map((c) => c.name))).toEqual(new Set(["ListObjectsV2"]));
  });

  it("names each file that needs a restore, and passes a restored one", async () => {
    const bucket = new FakeFilesBucket();
    bucket.put("shared/u1/video/b", { storageClass: "DEEP_ARCHIVE" });
    bucket.put("shared/u1/video/a", { storageClass: "GLACIER" });
    bucket.put("shared/u1/video/c", { storageClass: "GLACIER", restored: true });
    bucket.put("shared/u1/video/d", { storageClass: "GLACIER_IR" });
    expect((await surveyOldLayout(bucket.access)).archivedKeys).toEqual([
      "shared/u1/video/a",
      "shared/u1/video/b",
    ]);
  });

  it("asks for each tiered file's archive tier only when the bucket archives tiers", async () => {
    const bucket = new FakeFilesBucket();
    bucket.put("shared/u1/image/a", { storageClass: "INTELLIGENT_TIERING" });
    bucket.put("shared/u1/image/b", {
      storageClass: "INTELLIGENT_TIERING",
      archiveStatus: "ARCHIVE_ACCESS",
    });
    await surveyOldLayout(bucket.access);
    expect(bucket.commands("HeadObject")).toEqual([]);
    bucket.archivesTiers = true;
    expect((await surveyOldLayout(bucket.access)).archivedKeys).toEqual(["shared/u1/image/b"]);
  });
});

describe("copyToCommonData", () => {
  it("copies each file with its storage class and tags, and keeps the original", async () => {
    const bucket = new FakeFilesBucket();
    bucket.put("shared/u1/image/a", {
      storageClass: "INTELLIGENT_TIERING",
      tags: { "starkeep:intent": "archive" },
    });
    bucket.put("shared/u1/other/b c+ü", { size: 7 });
    expect(await copyToCommonData(bucket.access)).toMatchObject({ copied: 2, bytes: 17 });
    expect(bucket.objects.get("common-data/u1/image/a")).toMatchObject({
      storageClass: "INTELLIGENT_TIERING",
      tags: { "starkeep:intent": "archive" },
      checksum: "sum:a",
    });
    expect(bucket.keys("common-data/")).toContain("common-data/u1/other/b c+ü");
    expect(bucket.keys("shared/")).toHaveLength(2);
  });

  it("gives a restored archive file a copy that stays readable", async () => {
    const bucket = new FakeFilesBucket();
    bucket.put("shared/u1/video/a", { storageClass: "GLACIER", restored: true });
    bucket.put("shared/u1/video/b", { storageClass: "DEEP_ARCHIVE", restored: true });
    await copyToCommonData(bucket.access);
    for (const name of ["a", "b"]) {
      expect(bucket.objects.get(`common-data/u1/video/${name}`)?.storageClass).toBe(
        "INTELLIGENT_TIERING",
      );
    }
  });

  it("copies only what lacks its copy, so a second run finishes a stopped one", async () => {
    const bucket = new FakeFilesBucket();
    for (const k of ["a", "b", "c"]) bucket.put(`shared/u1/image/${k}`);
    bucket.before = (name, input) => {
      if (name === "CopyObject" && input.Key.endsWith("/b")) throw new Error("connection lost");
    };
    await expect(copyToCommonData(bucket.access)).rejects.toThrow("connection lost");
    bucket.before = () => {};
    const before = bucket.keys("common-data/").length;
    expect((await copyToCommonData(bucket.access)).copied).toBe(3 - before);
    expect(await copyToCommonData(bucket.access)).toMatchObject({ copied: 0, bytes: 0 });
  });

  it("copies a file again when its copy has another size", async () => {
    const bucket = new FakeFilesBucket();
    bucket.put("shared/u1/image/a", { size: 10 });
    bucket.put("common-data/u1/image/a", { size: 3 });
    expect((await copyToCommonData(bucket.access)).copied).toBe(1);
    expect(bucket.objects.get("common-data/u1/image/a")?.size).toBe(10);
  });

  it("runs 16 copies at a time and reports each one", async () => {
    const bucket = new FakeFilesBucket();
    for (let i = 0; i < 40; i++) bucket.put(`shared/u1/image/${i}`);
    const progress: string[] = [];
    await copyToCommonData(bucket.access, {
      onProgress: (done, total) => progress.push(`${done}/${total}`),
    });
    expect(bucket.mostCopiesInFlight).toBe(16);
    expect(progress).toHaveLength(40);
    expect(progress.at(-1)).toBe("40/40");
  });

  it("copies no file from before the move whose copy is gone, unless a record names it", async () => {
    const bucket = new FakeFilesBucket();
    const moveEnded = new Date("2026-12-11T12:00:00Z");
    bucket.put("shared/u1/image/deleted", { lastModified: new Date("2026-12-11T11:00:00Z") });
    bucket.put("shared/u1/image/late", { lastModified: new Date("2026-12-11T12:30:00Z") });
    expect(await copyToCommonData(bucket.access, { arrivedSince: moveEnded })).toMatchObject({
      copied: 1,
      withoutCopy: ["shared/u1/image/deleted"],
    });
    expect(bucket.keys("common-data/")).toEqual(["common-data/u1/image/late"]);
  });

  it("copies an original of any age again when its copy has another size", async () => {
    const bucket = new FakeFilesBucket();
    bucket.put("shared/u1/image/short", { size: 10 });
    bucket.put("common-data/u1/image/short", { size: 3 });
    const arrivedSince = new Date("2026-12-11T12:00:00Z");
    expect(await copyToCommonData(bucket.access, { arrivedSince })).toMatchObject({
      copied: 1,
      withoutCopy: [],
    });
    expect(bucket.objects.get("common-data/u1/image/short")?.size).toBe(10);
  });

  it("copies an older original without a copy when a record still names it", async () => {
    const bucket = new FakeFilesBucket();
    bucket.put("shared/u1/image/lost");
    bucket.put("shared/u1/image/deleted");
    const asked: string[][] = [];
    const outcome = await copyToCommonData(bucket.access, {
      arrivedSince: new Date("2026-12-11T12:00:00Z"),
      keysInUse: async (keys) => {
        asked.push([...keys]);
        return new Set(["common-data/u1/image/lost"]);
      },
    });
    expect(asked).toEqual([["common-data/u1/image/deleted", "common-data/u1/image/lost"]]);
    expect(outcome).toMatchObject({ copied: 1, withoutCopy: ["shared/u1/image/deleted"] });
    expect(bucket.keys("common-data/")).toEqual(["common-data/u1/image/lost"]);
  });

  it("copies a file above 5 GiB in 16 MiB parts, with its type, class, tags and part checksums", async () => {
    const bucket = new FakeFilesBucket();
    const size = 5 * GIB + 1;
    bucket.put("shared/u1/video/v", {
      size,
      storageClass: "STANDARD_IA",
      contentType: "video/mp4",
      tags: { "starkeep:intent": "archive" },
    });
    await copyToCommonData(bucket.access);
    expect(bucket.commands("CopyObject")).toEqual([]);
    const ranges = bucket.commands("UploadPartCopy");
    expect(ranges).toHaveLength(321);
    expect(ranges.find((p) => p.PartNumber === 1)?.CopySourceRange).toBe("bytes=0-16777215");
    expect(ranges.find((p) => p.PartNumber === 321)?.CopySourceRange).toBe(
      `bytes=${5 * GIB}-${5 * GIB}`,
    );
    const parts = bucket.commands("CompleteMultipartUpload")[0]!.MultipartUpload.Parts;
    expect(parts.map((p) => p.PartNumber)).toEqual(Array.from({ length: 321 }, (_, i) => i + 1));
    expect(parts[320]!.ChecksumSHA256).toBe("part-321");
    expect(bucket.objects.get("common-data/u1/video/v")).toMatchObject({
      storageClass: "STANDARD_IA",
      contentType: "video/mp4",
      tags: { "starkeep:intent": "archive" },
    });
    // The copy has the original's size, so a second run passes it.
    expect((await copyToCommonData(bucket.access)).copied).toBe(0);
  });
});

describe("abortUploadsInProgress", () => {
  it("ends every upload under shared/ and no other, and answers how many", async () => {
    const bucket = new FakeFilesBucket();
    for (const id of ["u1", "u2", "u3"]) {
      bucket.uploads.set(id, { key: `shared/m/video/${id}`, input: {} });
    }
    bucket.uploads.set("u4", { key: "apps/photos/m/x", input: {} });
    expect(await abortUploadsInProgress(bucket.access)).toBe(3);
    expect([...bucket.uploads.keys()]).toEqual(["u4"]);
    expect(await abortUploadsInProgress(bucket.access)).toBe(0);
  });

  it("aborts an upload again whose part arrived during the first abort, and counts it once", async () => {
    const bucket = new FakeFilesBucket();
    bucket.uploads.set("u1", { key: "shared/m/video/v", input: {} });
    let aborts = 0;
    bucket.before = (name) => {
      if (name === "AbortMultipartUpload") aborts += 1;
      // The part that was arriving keeps the upload listed after one abort.
      if (name === "ListMultipartUploads" && aborts === 1) {
        bucket.uploads.set("u1", { key: "shared/m/video/v", input: {} });
      }
    };
    expect(await abortUploadsInProgress(bucket.access)).toBe(1);
    expect(aborts).toBe(2);
    expect(bucket.uploads.size).toBe(0);
  });

  it("passes an upload that ended on its own", async () => {
    const bucket = new FakeFilesBucket();
    bucket.uploads.set("u1", { key: "shared/m/video/v", input: {} });
    bucket.before = (name) => {
      if (name !== "AbortMultipartUpload") return;
      bucket.uploads.delete("u1");
      throw Object.assign(new Error("gone"), { name: "NoSuchUpload" });
    };
    expect(await abortUploadsInProgress(bucket.access)).toBe(0);
  });
});

describe("cleanUpOldLayout", () => {
  it("deletes everything under shared/ and nothing else", async () => {
    const bucket = new FakeFilesBucket();
    for (let i = 0; i < 5; i++) bucket.put(`shared/u1/image/${i}`);
    for (let i = 0; i < 5; i++) bucket.put(`common-data/u1/image/${i}`);
    expect(await cleanUpOldLayout(bucket.access)).toEqual({
      deleted: 5,
      copied: 0,
      withoutCopy: 0,
    });
    expect(bucket.keys("shared/")).toEqual([]);
    expect(bucket.keys("common-data/")).toHaveLength(5);
  });

  it("copies a file that arrived after the move before it deletes the original (SYNC-089)", async () => {
    const bucket = new FakeFilesBucket();
    const arrivedSince = new Date("2026-12-11T12:00:00Z");
    const late = { lastModified: new Date("2026-12-11T13:00:00Z") };
    bucket.put("shared/u1/image/late", late);
    // Another one lands while the cleanup deletes the first.
    let landed = false;
    bucket.before = (name) => {
      if (name !== "DeleteObjects" || landed) return;
      landed = true;
      bucket.put("shared/u1/image/later", late);
    };
    expect(await cleanUpOldLayout(bucket.access, { arrivedSince })).toEqual({
      deleted: 2,
      copied: 2,
      withoutCopy: 0,
    });
    expect(bucket.keys()).toEqual(["common-data/u1/image/late", "common-data/u1/image/later"]);
  });

  it("counts the originals it deletes without a copy", async () => {
    const bucket = new FakeFilesBucket();
    for (const name of ["a", "b", "c"]) bucket.put(`shared/u1/image/${name}`);
    bucket.put("common-data/u1/image/a");
    const arrivedSince = new Date("2026-12-11T12:00:00Z");
    expect(await cleanUpOldLayout(bucket.access, { arrivedSince })).toEqual({
      deleted: 3,
      copied: 0,
      withoutCopy: 2,
    });
  });

  it("fails on a file S3 refuses to delete", async () => {
    const bucket = new FakeFilesBucket();
    bucket.put("shared/u1/image/a");
    bucket.undeletable.add("shared/u1/image/a");
    await expect(cleanUpOldLayout(bucket.access)).rejects.toThrow(
      "S3 did not delete shared/u1/image/a: InternalError",
    );
  });
});
