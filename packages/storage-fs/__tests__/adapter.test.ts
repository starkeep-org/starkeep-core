import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsObjectStorageAdapter } from "../src/adapter.js";

describe("FsObjectStorageAdapter", () => {
  let adapter: FsObjectStorageAdapter;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "starkeep-fs-test-"));
    adapter = new FsObjectStorageAdapter({ basePath: tempDir });
    await adapter.init();
  });

  afterEach(async () => {
    await adapter.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  describe("lifecycle", () => {
    it("should report healthy after init", async () => {
      expect(await adapter.healthCheck()).toBe(true);
    });

    it("should report unhealthy for non-existent path", async () => {
      const bad = new FsObjectStorageAdapter({ basePath: "/tmp/nonexistent-xyz-abc" });
      expect(await bad.healthCheck()).toBe(false);
    });
  });

  describe("put / get", () => {
    it("should store and retrieve data", async () => {
      const data = Buffer.from("hello world");
      await adapter.put("test-file", data, { contentType: "text/plain" });

      const result = await adapter.get("test-file");
      expect(result).not.toBeNull();
      expect(result!.data.toString()).toBe("hello world");
      expect(result!.contentType).toBe("text/plain");
      expect(result!.size).toBe(11);
    });

    it("should return null for non-existent key", async () => {
      expect(await adapter.get("missing")).toBeNull();
    });

    it("should store metadata", async () => {
      await adapter.put("key", Buffer.from("data"), {
        contentType: "application/octet-stream",
        metadata: { "x-custom": "value" },
      });

      const result = await adapter.get("key");
      expect(result!.metadata).toEqual({ "x-custom": "value" });
    });

    it("should handle binary data", async () => {
      const data = Buffer.from([0x00, 0xff, 0x42, 0xde, 0xad]);
      await adapter.put("binary-file", data);

      const result = await adapter.get("binary-file");
      expect(result!.size).toBe(5);
      expect(Buffer.from(result!.data)).toEqual(data);
    });

    it("should overwrite existing data on re-put", async () => {
      await adapter.put("key", Buffer.from("original"));
      await adapter.put("key", Buffer.from("updated"));

      const result = await adapter.get("key");
      expect(result!.data.toString()).toBe("updated");
    });

    it("should create content-addressable directory structure", async () => {
      // Key "abcdef" should be stored under "ab/abcdef"
      await adapter.put("abcdef", Buffer.from("data"));
      const result = await adapter.get("abcdef");
      expect(result).not.toBeNull();
    });
  });

  describe("delete", () => {
    it("should remove a file", async () => {
      await adapter.put("key", Buffer.from("data"));
      await adapter.delete("key");
      expect(await adapter.get("key")).toBeNull();
    });

    it("should not throw when deleting non-existent key", async () => {
      await expect(adapter.delete("missing")).resolves.not.toThrow();
    });

    it("should also remove metadata file", async () => {
      await adapter.put("key", Buffer.from("data"), { contentType: "text/plain" });
      await adapter.delete("key");

      // Re-put without metadata and verify no stale metadata
      await adapter.put("key", Buffer.from("new-data"));
      const result = await adapter.get("key");
      expect(result!.contentType).toBeUndefined();
    });
  });

  describe("list", () => {
    it("should list all keys", async () => {
      await adapter.put("aa-file1", Buffer.from(""));
      await adapter.put("bb-file2", Buffer.from(""));
      await adapter.put("cc-file3", Buffer.from(""));

      const result = await adapter.list("");
      expect(result.keys).toContain("aa-file1");
      expect(result.keys).toContain("bb-file2");
      expect(result.keys).toContain("cc-file3");
      expect(result.hasMore).toBe(false);
    });

    it("should filter by prefix", async () => {
      await adapter.put("photo-1", Buffer.from(""));
      await adapter.put("photo-2", Buffer.from(""));
      await adapter.put("doc-1", Buffer.from(""));

      const result = await adapter.list("photo");
      expect(result.keys).toEqual(["photo-1", "photo-2"]);
    });

    it("should return sorted keys", async () => {
      await adapter.put("cc-file", Buffer.from(""));
      await adapter.put("aa-file", Buffer.from(""));
      await adapter.put("bb-file", Buffer.from(""));

      const result = await adapter.list("");
      const sorted = [...result.keys].sort();
      expect(result.keys).toEqual(sorted);
    });

    it("should support pagination", async () => {
      await adapter.put("aa-1", Buffer.from(""));
      await adapter.put("aa-2", Buffer.from(""));
      await adapter.put("aa-3", Buffer.from(""));

      const page1 = await adapter.list("aa", { limit: 2 });
      expect(page1.keys).toHaveLength(2);
      expect(page1.hasMore).toBe(true);

      const page2 = await adapter.list("aa", { limit: 2, cursor: page1.nextCursor! });
      expect(page2.keys).toHaveLength(1);
      expect(page2.hasMore).toBe(false);
    });
  });

  describe("stat", () => {
    it("returns null for an absent key", async () => {
      expect(await adapter.stat("nope")).toBeNull();
    });

    it("reports size and the sidecar's content type", async () => {
      await adapter.put("k", Buffer.from("12345"), { contentType: "text/plain" });
      expect(await adapter.stat("k")).toMatchObject({
        sizeBytes: 5,
        contentType: "text/plain",
      });
    });

    // A local filesystem verifies nothing at write time, so it has nothing
    // truthful to say here. Hashing the file at stat() time would be a lie
    // about provenance — it would report "the store confirmed these bytes"
    // when nothing did — and the durability predicate keys on exactly that
    // distinction before it deletes anything.
    it("reports an unknown checksum rather than synthesizing one", async () => {
      await adapter.put("k", Buffer.from("bytes"), {
        checksumSha256: "irrelevant-locally",
      });
      expect((await adapter.stat("k"))?.checksumSha256).toBeNull();
    });

    it("has no storage classes and is always instantly readable", async () => {
      await adapter.put("k", Buffer.from("bytes"));
      const facts = await adapter.stat("k");
      expect(facts?.storageClass).toBeNull();
      expect(facts?.availability).toEqual({ state: "instant" });
    });

    // Symlinked keys are how the watcher avoids duplicating watched files, so
    // the size that matters is the target's, not the link's.
    it("follows a symlink to report the target's size", async () => {
      await adapter.put("real", Buffer.from("0123456789"));
      const target = await adapter.resolvePath("real");
      await adapter.putSymlink("linked", target!);
      expect((await adapter.stat("linked"))?.sizeBytes).toBe(10);
    });
  });

  describe("putSymlink", () => {
    it("replaces a dangling link with one to the file it was asked for", async () => {
      const gone = join(tempDir, "gone.jpg");
      const here = join(tempDir, "here.jpg");
      await writeFile(gone, "bytes");
      await writeFile(here, "bytes");
      await adapter.putSymlink("shared", gone);
      await unlink(gone);

      await adapter.putSymlink("shared", here);
      expect((await adapter.get("shared"))!.data.toString()).toBe("bytes");
    });

    // Two watched files with identical bytes share one key, and the watcher ingests
    // in parallel, so both can find the link dangling and both repair it.
    it("survives two concurrent repairs of the same dangling link", async () => {
      for (let i = 0; i < 20; i++) {
        const gone = join(tempDir, `gone-${i}.jpg`);
        const a = join(tempDir, `a-${i}.jpg`);
        const b = join(tempDir, `b-${i}.jpg`);
        await Promise.all([gone, a, b].map((p) => writeFile(p, "bytes")));
        await adapter.putSymlink(`shared-${i}`, gone);
        await unlink(gone);

        await Promise.all([
          adapter.putSymlink(`shared-${i}`, a),
          adapter.putSymlink(`shared-${i}`, b),
        ]);
        expect((await adapter.get(`shared-${i}`))!.data.toString()).toBe("bytes");
      }
    });
  });

  // The watcher links a watched file into the store, so the key's path leads into
  // a folder of the person. An app may store the same content again at any time.
  describe("put over a link to a watched file", () => {
    let folder: string;
    let file: string;

    beforeEach(async () => {
      folder = join(tempDir, "watched");
      file = join(folder, "beach.jpg");
      await mkdir(folder);
      await writeFile(file, "earlier");
      await adapter.putSymlink("photo", file);
    });

    const putEarlier = () =>
      adapter.put("photo", Buffer.from("earlier"), { contentType: "image/jpeg" });

    async function expectOwnCopy(): Promise<void> {
      expect((await adapter.get("photo"))!.data.toString()).toBe("earlier");
      expect(await adapter.isAlias("photo")).toBe(false);
    }

    it("leaves an edited file alone and keeps the content as its own copy", async () => {
      await writeFile(file, "edited");
      await putEarlier();
      expect(await readFile(file, "utf8")).toBe("edited");
      await expectOwnCopy();
    });

    it("does not bring a deleted file back", async () => {
      await unlink(file);
      await putEarlier();
      expect(await readdir(folder)).toEqual([]);
      await expectOwnCopy();
    });

    it("leaves an unchanged file's time and inode as they are", async () => {
      await utimes(file, 1_000_000, 1_000_000);
      const before = await stat(file);
      await putEarlier();
      const after = await stat(file);
      expect([after.mtimeMs, after.ino]).toEqual([before.mtimeMs, before.ino]);
      await expectOwnCopy();
    });

    it("stores the content when the file is read-only", async () => {
      await chmod(file, 0o444);
      await putEarlier();
      expect((await stat(file)).mode & 0o777).toBe(0o444);
      await expectOwnCopy();
    });

    it("stores the content when the folder is away", async () => {
      await rename(folder, `${folder}-unplugged`);
      await putEarlier();
      expect(await readFile(join(`${folder}-unplugged`, "beach.jpg"), "utf8")).toBe("earlier");
      await expectOwnCopy();
    });

    it("leaves the link, the file and no partial file after an error halfway", async () => {
      await expect(adapter.put("photo", failingHalfway())).rejects.toThrow("disk full");
      expect(await adapter.resolvePath("photo")).toBe(file);
      expect(await readFile(file, "utf8")).toBe("earlier");
      expect(await readdir(join(tempDir, "ph"))).toEqual(["photo"]);
    });
  });

  describe("put at an ordinary key", () => {
    it("keeps the whole earlier object after an error halfway", async () => {
      await adapter.put("key", Buffer.from("the good bytes"), { contentType: "text/plain" });
      await expect(
        adapter.put("key", failingHalfway(), { contentType: "image/png" }),
      ).rejects.toThrow("disk full");
      expect(await adapter.get("key")).toMatchObject({
        data: Buffer.from("the good bytes"),
        contentType: "text/plain",
      });
      expect((await readdir(join(tempDir, "ke"))).sort()).toEqual(["key", "key.meta.json"]);
    });

    it("leaves no partial file when the bytes cannot take the key's place", async () => {
      await mkdir(join(tempDir, "ke", "key", "in-the-way"), { recursive: true });
      await expect(adapter.put("key", Buffer.from("bytes"))).rejects.toThrow();
      expect(await readdir(join(tempDir, "ke"))).toEqual(["key"]);
    });

    it("leaves one whole object when two writers store one key at once", async () => {
      const a = Buffer.alloc(4 * 1024 * 1024, "a");
      const b = Buffer.alloc(3 * 1024 * 1024, "b");
      await Promise.all([adapter.put("key", a), adapter.put("key", b)]);
      const { data } = (await adapter.get("key"))!;
      expect(data.equals(a) || data.equals(b)).toBe(true);
      expect(await readdir(join(tempDir, "ke"))).toEqual(["key"]);
    });

    it("keeps the key readable while a new write replaces the object", async () => {
      await adapter.put("key", Buffer.from("bytes"));
      let writing = true;
      const writes = (async () => {
        for (let i = 0; i < 200; i++) await adapter.put("key", Buffer.from("bytes"));
      })().finally(() => (writing = false));
      let missing = 0;
      while (writing) if (!(await adapter.has("key"))) missing++;
      await writes;
      expect(missing).toBe(0);
    });

    // A file name holds at most 255 bytes, and the sidecar takes ten of them.
    it("stores a key as long as the sidecar's name allows", async () => {
      const key = "k".repeat(245);
      await adapter.put(key, Buffer.from("bytes"), { contentType: "text/plain" });
      expect((await adapter.get(key))!.contentType).toBe("text/plain");
    });
  });

  describe("streaming", () => {
    const payload = Buffer.from("streamed contents, not buffered");
    const hex = createHash("sha256")
      .update(payload as unknown as Uint8Array)
      .digest("hex");

    function source(data: Buffer): ReadableStream<Uint8Array> {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          // Two chunks, so the write path is exercised as a stream rather than
          // as a single enqueue that happens to look like one.
          controller.enqueue(new Uint8Array(data.subarray(0, 4)));
          controller.enqueue(new Uint8Array(data.subarray(4)));
          controller.close();
        },
      });
    }

    async function drain(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
      const chunks: Buffer[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks);
    }

    it("round-trips a streamed write and read", async () => {
      await adapter.putStream("k", source(payload), { contentType: "text/plain" });
      const stream = await adapter.getStream("k");
      expect(stream).not.toBeNull();
      expect((await drain(stream!)).equals(payload)).toBe(true);
      expect((await adapter.stat("k"))?.contentType).toBe("text/plain");
    });

    it("returns null streaming a key that isn't there", async () => {
      expect(await adapter.getStream("nope")).toBeNull();
    });

    // Ranged reads exist for video seeking. Reading from zero and discarding
    // the prefix would satisfy every assertion about *content* while turning a
    // scrub to the ten-minute mark into a ten-minute read, so the point is that
    // the range reaches the filesystem rather than being applied afterwards.
    describe("ranged reads", () => {
      // Distinct bytes per position, so an off-by-one is visible rather than
      // hidden inside a run of identical characters.
      const ranged = Buffer.from("0123456789abcdef");

      beforeEach(async () => {
        await adapter.putStream("r", source(ranged));
      });

      it("reads an inclusive range at both ends", async () => {
        const stream = await adapter.getStream("r", { start: 2, end: 5 });
        // Four bytes, not three: `end` is inclusive, matching HTTP and S3 so
        // that no layer in between has to translate.
        expect((await drain(stream!)).toString()).toBe("2345");
      });

      it("reads to the end when no end is given", async () => {
        const stream = await adapter.getStream("r", { start: 10 });
        expect((await drain(stream!)).toString()).toBe("abcdef");
      });

      it("reads a single byte", async () => {
        const stream = await adapter.getStream("r", { start: 0, end: 0 });
        expect((await drain(stream!)).toString()).toBe("0");
      });
    });

    // Node before 24.22 throws such an error outside every promise, so only the
    // process can catch the error (nodejs/node#62773).
    it("a cancel right after a read ends the file stream quietly", async () => {
      await adapter.put("large", Buffer.alloc(1024 * 1024, 7));
      const uncaught = await uncaughtDuring(async () => {
        const reader = (await adapter.getStream("large"))!.getReader();
        await reader.read();
        // The file stream now reads ahead and holds a piece.
        await new Promise((resolve) => setTimeout(resolve, 50));
        const pending = reader.read();
        void reader.cancel();
        await pending;
      });
      expect(uncaught).toEqual([]);
    });

    it("a cancel at the end of a file ends the file stream quietly", async () => {
      const piece = 64 * 1024;
      const uncaught = await uncaughtDuring(async () => {
        for (const size of [0, 1000, piece, piece + 1]) {
          await adapter.put("small", Buffer.alloc(size, 7));
          for (let reads = 0; reads <= Math.ceil(size / piece) + 1; reads++) {
            for (const readAgain of [false, true]) {
              const reader = (await adapter.getStream("small"))!.getReader();
              for (let i = 0; i < reads; i++) await reader.read();
              await new Promise((resolve) => setTimeout(resolve, 5));
              const pending = readAgain ? reader.read() : undefined;
              await reader.cancel();
              await pending;
            }
          }
        }
      });
      expect(uncaught).toEqual([]);
    });

    it.skipIf(process.platform === "win32")("a cancel leaves no file open", async () => {
      await adapter.put("large", Buffer.alloc(1024 * 1024, 7));
      const openFiles = () => readdirSync("/dev/fd").length;
      const before = openFiles();
      for (let i = 0; i < 20; i++) {
        // An upload that gets no connection cancels before its first read.
        await (await adapter.getStream("large"))!.cancel();
        const reader = (await adapter.getStream("large"))!.getReader();
        await reader.read();
        await reader.cancel();
      }
      await expect.poll(openFiles).toBeLessThan(before + 10);
    });

    it("rejects the read of a file that vanished after the stream was handed out", async () => {
      await adapter.put("gone", Buffer.from("bytes"));
      const stream = (await adapter.getStream("gone"))!;
      await adapter.delete("gone");
      await expect(drain(stream)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("accepts a stream matching the expected digest", async () => {
      await adapter.putStream("k", source(payload), { expectedSha256Hex: hex });
      expect(await adapter.has("k")).toBe(true);
    });

    // The write goes to a temp name and is renamed into place, so a stream that
    // fails partway leaves nothing at the key. A half-written file there would
    // look exactly like a complete one to has() — which is how a corrupt object
    // becomes something the durability predicate would count as a replica.
    it("leaves nothing at the key when the digest disagrees", async () => {
      await expect(
        adapter.putStream("k", source(payload), { expectedSha256Hex: "f".repeat(64) }),
      ).rejects.toThrow(/aborted/);
      expect(await adapter.has("k")).toBe(false);
    });

    it("leaves no partial file behind either", async () => {
      await expect(
        adapter.putStream("k", source(payload), { expectedSha256Hex: "f".repeat(64) }),
      ).rejects.toThrow();
      const listed = await adapter.list("");
      expect(listed.keys.filter((k) => k.includes("partial"))).toEqual([]);
    });

    it("does not clobber an existing object when the replacement fails", async () => {
      await adapter.put("k", Buffer.from("the good bytes"));
      await expect(
        adapter.putStream("k", source(payload), { expectedSha256Hex: "f".repeat(64) }),
      ).rejects.toThrow();
      expect((await adapter.get("k"))!.data.toString()).toBe("the good bytes");
    });
  });
});

/** The errors that no promise and no `try` caught while `work` ran. */
async function uncaughtDuring(work: () => Promise<void>): Promise<unknown[]> {
  const uncaught: unknown[] = [];
  const record = (error: unknown) => void uncaught.push(error);
  // Vitest's own listeners would fail the run and not the test.
  const others = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", record);
  try {
    await work();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("uncaughtException", record);
    for (const listener of others) process.on("uncaughtException", listener);
  }
  return uncaught;
}

/** Content that breaks off after its first bytes, as a write does on a full disk. */
function failingHalfway(): Buffer {
  async function* content() {
    yield Buffer.from("half");
    throw new Error("disk full");
  }
  // `writeFile` takes such a source, and `put` hands its content to `writeFile`.
  return content() as unknown as Buffer;
}
