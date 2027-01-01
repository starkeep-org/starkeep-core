import {
  mkdir,
  readFile,
  writeFile,
  unlink,
  readdir,
  stat,
  lstat,
  symlink,
  readlink,
  access,
  rename,
} from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ReadableStream as NodeReadableStream } from "node:stream/web";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import type { ObjectStorageAdapter } from "@starkeep/storage-adapter";
import { verifyingStream } from "@starkeep/storage-adapter";
import type {
  ByteRange,
  PutOptions,
  PutStreamOptions,
  GetResult,
  ListOptions,
  ListResult,
  ObjectFacts,
} from "@starkeep/storage-adapter";

export interface FsObjectStorageAdapterOptions {
  basePath: string;
}

/**
 * A file's bytes, piece by piece. The file opens at the first read: a stream
 * that is cancelled earlier would leave an open file open, because only a
 * started iterator closes its file (`createAsyncIterator` in Node's
 * `internal/streams/readable`).
 */
async function* readPieces(filePath: string, range?: ByteRange): AsyncGenerator<Uint8Array> {
  // `start` and `end` are both inclusive, as in ByteRange.
  yield* createReadStream(filePath, range ? { start: range.start, end: range.end } : undefined);
}

export class FsObjectStorageAdapter implements ObjectStorageAdapter {
  private readonly basePath: string;

  constructor(options: FsObjectStorageAdapterOptions) {
    this.basePath = options.basePath;
  }

  async init(): Promise<void> {
    await mkdir(this.basePath, { recursive: true });
  }

  async close(): Promise<void> {
    // No-op for filesystem
  }

  async healthCheck(): Promise<boolean> {
    try {
      await stat(this.basePath);
      return true;
    } catch {
      return false;
    }
  }

  private keyToPath(key: string): string {
    if (key.includes("/")) {
      return join(this.basePath, key);
    }
    return join(this.basePath, key.slice(0, 2), key);
  }

  async put(key: string, data: Buffer | Uint8Array, options?: PutOptions): Promise<void> {
    await this.replaceObject(key, options, (tempPath) => writeFile(tempPath, data));
  }

  /**
   * Write an object under a temporary name and rename it into place.
   *
   * The key may be a link into a folder of the person ({@link putSymlink}), and
   * a write to the key's own path follows the link into the person's file. A
   * rename replaces the link and never touches the file.
   *
   * A write can also fail partway, and a half-written file at the key would look
   * exactly like a complete one to `has()`, which is how a corrupt object becomes
   * a "replica". rename() within a directory is atomic.
   *
   * The sidecar follows the bytes. A reader in between, or a stop, finds whole
   * bytes without a content type, or with the earlier object's. The other order
   * could give the content type to an object that never arrived.
   */
  private async replaceObject(
    key: string,
    options: PutOptions | undefined,
    write: (tempPath: string) => Promise<void>,
  ): Promise<void> {
    const filePath = this.keyToPath(key);
    await mkdir(dirname(filePath), { recursive: true });

    // The name leaves the key out, because an app may choose a key that comes
    // close to the longest name a file can have.
    const tempPath = join(dirname(filePath), `.partial-${randomUUID()}`);
    try {
      await write(tempPath);
      await rename(tempPath, filePath);
    } catch (err) {
      await unlink(tempPath).catch(() => {});
      throw err;
    }

    if (options?.contentType || options?.metadata) {
      await writeFile(
        `${filePath}.meta.json`,
        JSON.stringify({ contentType: options.contentType, metadata: options.metadata }),
      );
    }
  }

  async putSymlink(key: string, targetPath: string, _options?: PutOptions): Promise<void> {
    const linkPath = this.keyToPath(key);
    await mkdir(dirname(linkPath), { recursive: true });
    try {
      await symlink(targetPath, linkPath);
      return;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    // Something is already at the key. A content-addressed key guarantees the
    // same *content*, so a readable entry is the right one and nothing is to be
    // done. It guarantees nothing about a *link's target*: two watched paths
    // holding identical bytes share one key and one link, so deleting the first
    // path leaves the second path's record pointing at a link that dangles. The
    // caller that asked for a link to a file it can see is the one chance to
    // repair that, and swallowing EEXIST here is what used to make the repair
    // impossible — `ensureLocalObject` reported success over a dangling link.
    try {
      await access(linkPath);
      return;
    } catch {
      // Dangling, or otherwise unreadable. Replace it.
    }
    await unlink(linkPath).catch(() => {});
    try {
      await symlink(targetPath, linkPath);
    } catch (err: unknown) {
      // A concurrent repair of the same key got there between the unlink and this
      // link — two watched files with identical bytes ingest in parallel. Its link
      // is as good as ours once it resolves, for the reason above.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      await access(linkPath);
    }
  }

  /**
   * Whether the key is a symlink into a folder outside the object store — bytes
   * this store answers for without holding.
   *
   * The watcher links a watched file into the store rather than copying it, so
   * the bytes belong to the person's folder and removing the key frees nothing.
   * This is the laptop's answer to `ResidencyManagerOptions.borrowsBytes`, and
   * it is what keeps "Free up space" from spending a removal on zero bytes and
   * losing the link.
   */
  async isAlias(key: string): Promise<boolean> {
    try {
      return (await lstat(this.keyToPath(key))).isSymbolicLink();
    } catch {
      return false;
    }
  }

  async getStream(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array> | null> {
    const filePath = this.keyToPath(key);
    try {
      await access(filePath);
    } catch {
      return null;
    }
    // Not `Readable.toWeb`: in Node before 24.22 a cancel right after a read
    // throws where nothing can catch the error, and that ends the process
    // (`newReadableStreamFromStreamReadable` in `internal/webstreams/adapters`,
    // nodejs/node#62773). `fetch` cancels so when a server refuses an upload.
    return NodeReadableStream.from(readPieces(filePath, range)) as ReadableStream<Uint8Array>;
  }

  async putStream(
    key: string,
    body: ReadableStream<Uint8Array>,
    options?: PutStreamOptions,
  ): Promise<void> {
    // A stream can fail partway deliberately, when the checksum doesn't match.
    const verified = options?.expectedSha256Hex
      ? verifyingStream(body, { key, expectedSha256Hex: options.expectedSha256Hex })
      : body;
    await this.replaceObject(key, options, (tempPath) =>
      pipeline(
        Readable.fromWeb(verified as Parameters<typeof Readable.fromWeb>[0]),
        createWriteStream(tempPath),
      ),
    );
  }

  async get(key: string): Promise<GetResult | null> {
    const filePath = this.keyToPath(key);
    try {
      const data = await readFile(filePath);
      let contentType: string | undefined;
      let metadata: Record<string, string> | undefined;
      try {
        const metaRaw = await readFile(`${filePath}.meta.json`, "utf8");
        const meta = JSON.parse(metaRaw) as {
          contentType?: string;
          metadata?: Record<string, string>;
        };
        contentType = meta.contentType;
        metadata = meta.metadata;
      } catch {
        // No sidecar — older put() call or symlinked file. Leave contentType undefined.
      }
      return { data, contentType, metadata, size: data.length };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async has(key: string): Promise<boolean> {
    try {
      await access(this.keyToPath(key));
      return true;
    } catch {
      return false;
    }
  }

  async stat(key: string): Promise<ObjectFacts | null> {
    const filePath = this.keyToPath(key);
    let fileStat;
    try {
      // stat(), not lstat(): a key may be a symlink into a watched folder, and
      // the size that matters is the target's.
      fileStat = await stat(filePath);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }

    let contentType: string | undefined;
    let metadata: Record<string, string> | undefined;
    try {
      const meta = JSON.parse(await readFile(`${filePath}.meta.json`, "utf8")) as {
        contentType?: string;
        metadata?: Record<string, string>;
      };
      contentType = meta.contentType;
      metadata = meta.metadata;
    } catch {
      // No sidecar — symlinked or written before sidecars. Not an error.
    }

    return {
      sizeBytes: fileStat.size,
      // A local filesystem verifies nothing at write time. Reporting null here
      // is the honest answer and callers must read it as "unknown" — hashing
      // the file to synthesize a value would be a lie about *provenance*: it
      // would say the store confirmed these bytes when nothing did.
      checksumSha256: null,
      storageClass: null,
      // Bytes on a local disk are readable or absent; there is no third state.
      availability: { state: "instant" },
      ...(contentType ? { contentType } : {}),
      ...(metadata ? { metadata } : {}),
    };
  }

  async setTags(key: string, tags: Record<string, string>): Promise<void> {
    // A local filesystem has no lifecycle rules, so tags here are inert — but
    // they are stored rather than ignored so a local node can answer the same
    // questions a cloud node can, and so a test can assert what was written
    // without a cloud.
    const filePath = this.keyToPath(key);
    let existing: { contentType?: string; metadata?: Record<string, string> } = {};
    try {
      existing = JSON.parse(await readFile(`${filePath}.meta.json`, "utf8")) as typeof existing;
    } catch {
      // No sidecar yet.
    }
    await writeFile(`${filePath}.meta.json`, JSON.stringify({ ...existing, tags }));
  }

  async restoreObject(
    key: string,
    _options: { tier: string; days: number },
  ): Promise<"started" | "already-in-progress"> {
    // A local filesystem has no archive tier, so nothing is ever unreadable and
    // there is nothing to restore. Reporting "started" rather than throwing is
    // the honest answer to "make this readable": it already is.
    void key;
    return "started";
  }

  async delete(key: string): Promise<void> {
    const filePath = this.keyToPath(key);
    try {
      await unlink(filePath);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      await unlink(`${filePath}.meta.json`);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async resolvePath(key: string): Promise<string | null> {
    const linkPath = this.keyToPath(key);
    try {
      return await readlink(linkPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EINVAL") return linkPath; // regular file, not a symlink
      if (code === "ENOENT") return null;
      throw err;
    }
  }

  async list(prefix: string, options?: ListOptions): Promise<ListResult> {
    const allKeys: string[] = [];

    try {
      const dirs = await readdir(this.basePath);
      for (const dir of dirs) {
        if (dir.startsWith(".")) continue;
        try {
          const dirPath = join(this.basePath, dir);
          const dirStat = await stat(dirPath);
          if (!dirStat.isDirectory()) continue;
          const files = await readdir(dirPath);
          for (const file of files) {
            if (file.endsWith(".meta.json")) continue;
            if (file.startsWith(prefix) || prefix === "") {
              allKeys.push(file);
            }
          }
        } catch {
          // Skip unreadable dirs
        }
      }
    } catch {
      return { keys: [], nextCursor: null, hasMore: false };
    }

    allKeys.sort();

    const limit = options?.limit ?? allKeys.length;
    const cursorIndex = options?.cursor ? allKeys.indexOf(options.cursor) + 1 : 0;
    const keys = allKeys.slice(cursorIndex, cursorIndex + limit);
    const hasMore = cursorIndex + limit < allKeys.length;

    return {
      keys,
      nextCursor: hasMore ? keys[keys.length - 1] : null,
      hasMore,
    };
  }
}
