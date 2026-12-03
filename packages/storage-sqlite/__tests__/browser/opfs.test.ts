/**
 * Persistent storage through the `opfs-sahpool` VFS, in dedicated workers.
 *
 * Runs only in the browser test project. Each test uses its own OPFS
 * directory and deletes it afterwards, because WebKit's profile persists
 * between runs.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { OpfsCommand, OpfsReply } from "./opfs-worker.js";

const workers: Worker[] = [];

function spawn(): Worker {
  const worker = new Worker(new URL("./opfs-worker.ts", import.meta.url), { type: "module" });
  workers.push(worker);
  return worker;
}

function ask(worker: Worker, msg: OpfsCommand, timeoutMs = 20_000): Promise<OpfsReply> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`worker timed out on ${JSON.stringify(msg)}`)),
      timeoutMs,
    );
    worker.onmessage = (event: MessageEvent<OpfsReply>) => {
      clearTimeout(timer);
      resolve(event.data);
    };
    worker.onerror = (event) => {
      clearTimeout(timer);
      reject(new Error(`worker error: ${event.message}`));
    };
    worker.postMessage(msg);
  });
}

/** Runs one command in a fresh worker and ends the worker. */
async function once(msg: OpfsCommand): Promise<OpfsReply> {
  const worker = spawn();
  try {
    return await ask(worker, msg);
  } finally {
    worker.terminate();
  }
}

/**
 * Runs one command in fresh workers until one succeeds. A terminated worker
 * releases its access handles asynchronously, so the first attempts after a
 * holder ends may still be refused.
 */
async function onceAfterRelease(msg: OpfsCommand, attempts = 40): Promise<OpfsReply> {
  let reply: OpfsReply = { ok: false, error: "no attempt ran" };
  for (let i = 0; i < attempts; i += 1) {
    reply = await once(msg);
    if (reply.ok) return reply;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return reply;
}

const directories: string[] = [];

function freshDirectory(name = `/storage-sqlite-test-${crypto.randomUUID()}`): string {
  directories.push(name);
  return name;
}

afterEach(async () => {
  for (const worker of workers.splice(0)) worker.terminate();
  for (const directory of directories.splice(0)) {
    const removed = await onceAfterRelease({ cmd: "remove", directory });
    expect(removed.ok, removed.ok ? "" : removed.error).toBe(true);
  }
});

describe("an OPFS replica in a dedicated worker", () => {
  it("keeps its records when a new worker reopens it", async () => {
    const dir = freshDirectory();
    const wrote = await once({ cmd: "write", directory: dir, rows: 200 });
    expect(wrote.ok, wrote.ok ? "" : wrote.error).toBe(true);
    expect(wrote.ok && wrote.count).toBe(200);

    const read = await once({ cmd: "count", directory: dir });
    expect(read.ok, read.ok ? "" : read.error).toBe(true);
    expect(read.ok && read.count).toBe(200);
    expect(read.ok && read.files).toContain("/replica.sqlite3");
  });

  it("refuses a second worker while the first holds the pool, and keeps the holder's records", async () => {
    const dir = freshDirectory();
    const holder = spawn();
    const held = await ask(holder, { cmd: "hold", directory: dir, rows: 20 });
    expect(held.ok, held.ok ? "" : held.error).toBe(true);

    // The engines refuse with different errors, so leader election must not
    // rely on either one: Chromium and Firefox throw
    // `NoModificationAllowedError`, and WebKit throws `InvalidStateError`.
    const refused = await once({ cmd: "open-pool", directory: dir });
    expect(refused.ok).toBe(false);
    expect(["NoModificationAllowedError", "InvalidStateError"]).toContain(
      refused.ok ? "" : refused.errorName,
    );

    // The refused opener left the holder's files as they were.
    holder.terminate();
    const after = await onceAfterRelease({ cmd: "count", directory: dir });
    expect(after.ok, after.ok ? "" : after.error).toBe(true);
    expect(after.ok && after.count).toBe(20);
  });

  it("lets a new worker take the pool after the holder ends", async () => {
    const dir = freshDirectory();
    const holder = spawn();
    const held = await ask(holder, { cmd: "hold", directory: dir, rows: 5 });
    expect(held.ok, held.ok ? "" : held.error).toBe(true);
    holder.terminate();

    const takeover = await onceAfterRelease({ cmd: "write", directory: dir, rows: 5 });
    expect(takeover.ok, takeover.ok ? "" : takeover.error).toBe(true);
    expect(takeover.ok && takeover.count).toBe(10);
  });

  it("lets a refused worker take the pool once the holder ends, without a new worker", async () => {
    const dir = freshDirectory();
    const holder = spawn();
    const held = await ask(holder, { cmd: "hold", directory: dir, rows: 5 });
    expect(held.ok, held.ok ? "" : held.error).toBe(true);

    const follower = spawn();
    const refused = await ask(follower, { cmd: "open-pool", directory: dir });
    expect(refused.ok).toBe(false);
    holder.terminate();

    // The holder releases its access handles asynchronously, so the follower
    // retries in its own context until the pool opens.
    let reply: OpfsReply = refused;
    for (let i = 0; i < 40 && !reply.ok; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      reply = await ask(follower, { cmd: "count", directory: dir });
    }
    expect(reply.ok, reply.ok ? "" : reply.error).toBe(true);
    expect(reply.ok && reply.count).toBe(5);
  });

  it("keeps two directories apart in one worker when their names differ only in punctuation", async () => {
    const id = crypto.randomUUID();
    const first = freshDirectory(`/storage-sqlite-test-a-${id}`);
    const second = freshDirectory(`/storage-sqlite-test-a_${id}`);
    const worker = spawn();

    const wrote = await ask(worker, { cmd: "write", directory: first, rows: 3 });
    expect(wrote.ok, wrote.ok ? "" : wrote.error).toBe(true);

    const other = await ask(worker, { cmd: "open-pool", directory: second });
    expect(other.ok, other.ok ? "" : other.error).toBe(true);
    expect(other.ok && other.files).toEqual([]);
  });
});
