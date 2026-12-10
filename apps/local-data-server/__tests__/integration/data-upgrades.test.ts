/**
 * The local data server's migrations at start (STA-295, plan D14): the lines
 * it logs, the stores it refuses before any change, the state file admin-web
 * reads, and the copies it removes once it listens.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalDataServer } from "@starkeep/testkit";
import { PRE_LEDGER_SCHEMA } from "../../../../packages/storage-sqlite/__tests__/fixtures/pre-ledger-schema.js";
import { readDataServerState } from "../../../../packages/operator/src/data-server-state.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sta295-lds-"));
  dirs.push(dir);
  return dir;
}

/** A `data.db` written by `setUp`, in a Starkeep folder of its own. */
async function dirWithStore(setUp: (db: DatabaseSync) => void): Promise<string> {
  const dir = await freshDir();
  const db = new DatabaseSync(join(dir, "data.db"));
  setUp(db);
  db.close();
  return dir;
}

/** A store as the build at this commit leaves it, with one more ledger row. */
async function storeWithLedgerRow(id: string, kind: "additive" | "breaking"): Promise<string> {
  const dir = await freshDir();
  const server = await startLocalDataServer({ starkeepDir: dir, signIn: false });
  await server.stopKeepData();
  const db = new DatabaseSync(join(dir, "data.db"));
  db.prepare(
    "INSERT INTO platform_schema_migrations (id, kind, started_at, finished_at, build) VALUES (?, ?, 't', 't', 'later')",
  ).run(id, kind);
  db.close();
  return dir;
}

const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("a first start", () => {
  it("creates the store at the newest upgrade and reports the sync version (MIGRATE-002, SYNC-081)", async () => {
    const server = await startLocalDataServer({ starkeepDir: await freshDir(), signIn: false });
    try {
      expect(server.logs()).toContain("data.db: created at 0001_baseline.");
      const health = (await (await fetch(`${server.url}/health`)).json()) as Record<
        string,
        unknown
      >;
      expect(health).toMatchObject({
        status: "ok",
        protocolVersion: "1.2.0",
        syncProtocolVersion: 1,
      });
      // The data's lines wait for the terminal that started the server (MIGRATE-029).
      expect(readDataServerState(server.starkeepDir)).toEqual({
        state: "ready",
        lines: ["data.db: created at 0001_baseline."],
      });
    } finally {
      await server.stopKeepData();
    }
  });
});

describe("a store from before the ledger", () => {
  it("is stamped at the baseline with its rows kept (MIGRATE-001)", async () => {
    const dir = await dirWithStore((db) => {
      db.exec(PRE_LEDGER_SCHEMA);
      db.exec(`INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash,
                 object_storage_key, size_bytes, original_filename, origin_app_id)
               VALUES ('r1', 'image', '2026-11-01', '2026-11-01', 'n1', 'h1',
                 'shared/u1/h1', 10, 'a.jpg', 'photos')`);
    });
    const server = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    await server.stopKeepData();
    expect(server.logs()).toContain("data.db: recorded at 0001_baseline.");
    const db = new DatabaseSync(join(dir, "data.db"), { readOnly: true });
    expect(db.prepare("SELECT id, object_storage_key FROM shared_records").all()).toEqual([
      { id: "r1", object_storage_key: "shared/u1/h1" },
    ]);
    expect(db.prepare("SELECT id FROM platform_schema_migrations").all()).toEqual([
      { id: "0001_baseline" },
    ]);
    db.close();
  });
});

describe("a store the server refuses", () => {
  it("leaves the message for the card and the store unchanged when the layout is unknown (MIGRATE-005)", async () => {
    const dir = await dirWithStore((db) => db.exec("CREATE TABLE notes (id TEXT PRIMARY KEY)"));
    const before = fileHash(join(dir, "data.db"));
    await expect(
      startLocalDataServer({ starkeepDir: dir, signIn: false, startTimeoutMs: 30_000 }),
    ).rejects.toThrow(/before becoming healthy/);
    expect(readDataServerState(dir)).toEqual({
      state: "failed",
      message: "data.db matches no known Starkeep layout. Nothing was changed.",
    });
    expect(fileHash(join(dir, "data.db"))).toBe(before);
  });

  it("refuses a store ahead by an upgrade that changed stored data (MIGRATE-012)", async () => {
    const dir = await storeWithLedgerRow("0002_keys", "breaking");
    const before = fileHash(join(dir, "data.db"));
    await expect(
      startLocalDataServer({ starkeepDir: dir, signIn: false, startTimeoutMs: 30_000 }),
    ).rejects.toThrow(/before becoming healthy/);
    expect(readDataServerState(dir)).toEqual({
      state: "failed",
      message:
        "data.db holds upgrade 0002_keys, which this build does not know. Run `starkeep update --platform`.",
    });
    expect(fileHash(join(dir, "data.db"))).toBe(before);
  });

  it("tries again at the next start once the cause is gone, and clears the failure the card shows (MIGRATE-014)", async () => {
    const dir = await storeWithLedgerRow("0002_keys", "breaking");
    await expect(
      startLocalDataServer({ starkeepDir: dir, signIn: false, startTimeoutMs: 30_000 }),
    ).rejects.toThrow(/before becoming healthy/);
    expect(readDataServerState(dir)?.state).toBe("failed");
    // The operator removes the cause, as freeing disk space does.
    const db = new DatabaseSync(join(dir, "data.db"));
    db.prepare("DELETE FROM platform_schema_migrations WHERE id = ?").run("0002_keys");
    db.close();
    const server = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    try {
      expect((await fetch(`${server.url}/health`)).status).toBe(200);
      expect(readDataServerState(dir)).toEqual({
        state: "ready",
        lines: ["data.db: current, 0001_baseline."],
      });
      expect(server.logs()).toContain("data.db: current, 0001_baseline.");
    } finally {
      await server.stopKeepData();
    }
  });

  it("starts on a store ahead by an upgrade that only added (MIGRATE-013)", async () => {
    const dir = await storeWithLedgerRow("0002_note", "additive");
    const before = new DatabaseSync(join(dir, "data.db"));
    before.exec(`INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash,
                   object_storage_key, size_bytes, original_filename, origin_app_id)
                 VALUES ('r1', 'image', '2026-11-01', '2026-11-01', 'n1', 'h1',
                   'shared/u1/h1', 10, 'a.jpg', 'photos')`);
    before.close();
    const server = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    try {
      expect((await fetch(`${server.url}/health`)).status).toBe(200);
      expect(readDataServerState(dir)?.state).toBe("ready");
    } finally {
      await server.stopKeepData();
    }
    const after = new DatabaseSync(join(dir, "data.db"), { readOnly: true });
    expect(after.prepare("SELECT id, object_storage_key FROM shared_records").all()).toEqual([
      { id: "r1", object_storage_key: "shared/u1/h1" },
    ]);
    after.close();
  });
});

describe("the copy before an upgrade", () => {
  it("goes away once the server listens again (MIGRATE-009)", async () => {
    const dir = await freshDir();
    const first = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    await first.stopKeepData();
    writeFileSync(join(dir, "data.db.before-0002_keys"), "copy");
    const second = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    try {
      expect(existsSync(join(dir, "data.db.before-0002_keys"))).toBe(false);
      expect(second.logs()).toContain("Removed data.db.before-0002_keys.");
    } finally {
      await second.stopKeepData();
    }
  });
});
