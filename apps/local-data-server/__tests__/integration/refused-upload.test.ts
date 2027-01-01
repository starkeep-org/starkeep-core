/**
 * An upload that the storage refuses while the file still streams, through the
 * computer's own object store, upload adapter and `fetch`.
 *
 * `desktopSyncFetch` matters here: without its `redirect: "error"`, `fetch`
 * copies the body, and the refusal never reaches the file's stream.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsObjectStorageAdapter } from "@starkeep/storage-fs";
import { HttpObjectStorageAdapter } from "@starkeep/sync-engine";
import { desktopSyncFetch } from "../../sync-supervisor.js";
import { uncaughtDuring } from "../helpers.js";

const MIB = 1024 * 1024;
const REFUSAL = "<Error><Code>ExpiredToken</Code></Error>";

describe("an upload that the storage refuses halfway", () => {
  let dir: string;
  let files: FsObjectStorageAdapter;
  let storage: Server;
  let remote: HttpObjectStorageAdapter;
  /** What the storage holds: the size of each object by its key. */
  const stored = new Map<string, number>();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "refused-upload-"));
    files = new FsObjectStorageAdapter({ basePath: dir });
    await files.init();
    storage = createServer((req, res) => {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (piece) => (body += piece));
        req.on("end", () => {
          const { key } = JSON.parse(body) as { key: string };
          res.end(JSON.stringify({ url: `${base()}/bucket/${key}` }));
        });
        return;
      }
      const key = req.url!.slice("/bucket/".length);
      let received = 0;
      req.on("data", (piece: Buffer) => {
        received += piece.length;
        if (!key.startsWith("refused") || received < MIB || res.headersSent) return;
        // The upload now waits for the network, with a piece of the file in hand.
        req.pause();
        setTimeout(() => {
          res.writeHead(400, { Connection: "close" });
          res.end(REFUSAL, () => req.destroy());
        }, 100);
      });
      req.on("error", () => {});
      req.on("end", () => {
        stored.set(key, received);
        res.end();
      });
    });
    await new Promise<void>((resolve) => storage.listen(0, "127.0.0.1", resolve));
    remote = new HttpObjectStorageAdapter({ baseUrl: base(), fetch: desktopSyncFetch });
  });

  afterAll(async () => {
    storage.closeAllConnections();
    await new Promise((resolve) => storage.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const base = () => `http://127.0.0.1:${(storage.address() as AddressInfo).port}`;

  async function upload(key: string, bytes: Buffer): Promise<void> {
    await files.put(key, bytes);
    await remote.putStream(key, (await files.getStream(key))!, {
      sizeBytes: bytes.length,
      expectedSha256Hex: createHash("sha256").update(bytes).digest("hex"),
    });
  }

  it("fails alone: the process stays up and the next file arrives", async () => {
    const uncaught = await uncaughtDuring(async () => {
      for (let i = 0; i < 3; i++) {
        await expect(upload(`refused-${i}`, Buffer.alloc(32 * MIB, i))).rejects.toThrow(
          /failed: 400 .*ExpiredToken/,
        );
      }
      await upload("next", Buffer.alloc(2 * MIB, 9));
    });
    expect(uncaught).toEqual([]);
    expect([...stored]).toEqual([["next", 2 * MIB]]);
  });
});
