/**
 * The local data server's migrations at start (STA-295, plan D14): the lines
 * it logs, the stores it refuses before any change, the state file admin-web
 * reads, and the copies it removes once it listens.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_CLOUD_USER_ID, startFakeCloud, startLocalDataServer } from "@starkeep/testkit";
import { builtinAppCreds, eventually } from "../helpers.js";
import { PROTOCOL_VERSION, serializeHLC } from "@starkeep/protocol-primitives";
import { LOCAL_MIGRATIONS, migrateLocalStore } from "@starkeep/storage-sqlite";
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

/** The upgrade that a store of this build stands at. */
const NEWEST = LOCAL_MIGRATIONS.at(-1)!.id;

const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("a first start", () => {
  it("creates the store at the newest upgrade and reports the sync version (MIGRATE-002, SYNC-081)", async () => {
    const server = await startLocalDataServer({ starkeepDir: await freshDir(), signIn: false });
    try {
      expect(server.logs()).toContain(`data.db: created at ${NEWEST}.`);
      const health = (await (await fetch(`${server.url}/health`)).json()) as Record<
        string,
        unknown
      >;
      expect(health).toMatchObject({
        status: "ok",
        protocolVersion: PROTOCOL_VERSION,
        syncProtocolVersion: 2,
      });
      // The data's lines wait for the terminal that started the server (MIGRATE-029).
      expect(readDataServerState(server.starkeepDir)).toEqual({
        state: "ready",
        lines: [`data.db: created at ${NEWEST}.`],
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
    expect(db.prepare("SELECT id, object_storage_key FROM common_data_records").all()).toEqual([
      { id: "r1", object_storage_key: "common-data/u1/h1" },
    ]);
    expect(db.prepare("SELECT id FROM platform_schema_migrations ORDER BY id").all()).toEqual(
      LOCAL_MIGRATIONS.map(({ id }) => ({ id })),
    );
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
    const dir = await storeWithLedgerRow("0003_keys", "breaking");
    const before = fileHash(join(dir, "data.db"));
    await expect(
      startLocalDataServer({ starkeepDir: dir, signIn: false, startTimeoutMs: 30_000 }),
    ).rejects.toThrow(/before becoming healthy/);
    expect(readDataServerState(dir)).toEqual({
      state: "failed",
      message:
        "data.db holds upgrade 0003_keys, which this build does not know. Run `starkeep update --platform`.",
    });
    expect(fileHash(join(dir, "data.db"))).toBe(before);
  });

  it("tries again at the next start once the cause is gone, and clears the failure the card shows (MIGRATE-014)", async () => {
    const dir = await storeWithLedgerRow("0003_keys", "breaking");
    await expect(
      startLocalDataServer({ starkeepDir: dir, signIn: false, startTimeoutMs: 30_000 }),
    ).rejects.toThrow(/before becoming healthy/);
    expect(readDataServerState(dir)?.state).toBe("failed");
    // The operator removes the cause, as freeing disk space does.
    const db = new DatabaseSync(join(dir, "data.db"));
    db.prepare("DELETE FROM platform_schema_migrations WHERE id = ?").run("0003_keys");
    db.close();
    const server = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    try {
      expect((await fetch(`${server.url}/health`)).status).toBe(200);
      expect(readDataServerState(dir)).toEqual({
        state: "ready",
        lines: [`data.db: current, ${NEWEST}.`],
      });
      expect(server.logs()).toContain(`data.db: current, ${NEWEST}.`);
    } finally {
      await server.stopKeepData();
    }
  });

  it("starts on a store ahead by an upgrade that only added (MIGRATE-013)", async () => {
    const dir = await storeWithLedgerRow("0003_note", "additive");
    const before = new DatabaseSync(join(dir, "data.db"));
    before.exec(`INSERT INTO common_data_records (id, type, created_at, updated_at, node_id, content_hash,
                   object_storage_key, size_bytes, original_filename, origin_app_id)
                 VALUES ('r1', 'image', '2026-11-01', '2026-11-01', 'n1', 'h1',
                   'common-data/u1/h1', 10, 'a.jpg', 'photos')`);
    before.close();
    const server = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    try {
      expect((await fetch(`${server.url}/health`)).status).toBe(200);
      expect(readDataServerState(dir)?.state).toBe("ready");
    } finally {
      await server.stopKeepData();
    }
    const after = new DatabaseSync(join(dir, "data.db"), { readOnly: true });
    expect(after.prepare("SELECT id, object_storage_key FROM common_data_records").all()).toEqual([
      { id: "r1", object_storage_key: "common-data/u1/h1" },
    ]);
    after.close();
  });
});

describe("the move to the common data layout", () => {
  it("moves the stored files to objects/common-data and keeps the copy until the next start (MIGRATE-024)", async () => {
    const bytes = "a photo";
    const hash = createHash("sha256").update(bytes).digest("hex");
    const shard = `local/image/${hash.slice(0, 2)}`;
    const stamp = serializeHLC({ wallTime: 1_700_000_000_000, counter: 0, nodeId: "n1" });
    const dir = await dirWithStore((db) => {
      migrateLocalStore(db as never, { migrations: LOCAL_MIGRATIONS.slice(0, 1) });
      db.exec(`INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash,
                 object_storage_key, size_bytes, original_filename, origin_app_id)
               VALUES ('r1', 'image/jpeg', '${stamp}', '${stamp}', 'n1', '${hash}',
                 'shared/${shard}/${hash}', ${bytes.length}, 'a.jpg', 'photos')`);
    });
    mkdirSync(join(dir, "objects", "shared", shard), { recursive: true });
    writeFileSync(join(dir, "objects", "shared", shard, hash), bytes);

    const server = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    const drive = await builtinAppCreds(server, "starkeep-drive");
    const link = await drive.fetch("/data/records/r1/file-url");
    expect(link.status).toBe(200);
    const { url } = (await link.json()) as { url: string };
    expect(await (await fetch(url)).text()).toBe(bytes);
    await server.stopKeepData();
    expect(server.logs()).toContain(`data.db: upgraded 0001_baseline → ${NEWEST}.`);
    expect(readdirSync(join(dir, "objects"))).toEqual(["common-data"]);
    const db = new DatabaseSync(join(dir, "data.db"), { readOnly: true });
    const { key } = db
      .prepare("SELECT object_storage_key AS key FROM common_data_records WHERE id = 'r1'")
      .get() as { key: string };
    db.close();
    expect(readFileSync(join(dir, "objects", key), "utf8")).toBe(bytes);

    const copy = new DatabaseSync(join(dir, "data.db.before-0002_common_data"), { readOnly: true });
    expect(copy.prepare("SELECT id, object_storage_key AS key FROM shared_records").all()).toEqual([
      { id: "r1", key: `shared/${shard}/${hash}` },
    ]);
    copy.close();

    const second = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    await second.stopKeepData();
    expect(existsSync(join(dir, "data.db.before-0002_common_data"))).toBe(false);
  });
});

describe("a device that updates after the cloud moved", () => {
  // A data server plays the phone: Photos on a phone opens the same store, with
  // the same migrations and the same sync engine.
  it("sends the photos it took under the old layout, and another computer opens them (SYNC-088)", async () => {
    const photos = ["first photo", "second photo"].map((bytes, i) => {
      const hash = createHash("sha256").update(bytes).digest("hex");
      return { id: `taken-${i}`, bytes, hash, shard: `image/${hash.slice(0, 2)}` };
    });
    const stamp = serializeHLC({ wallTime: 1_700_000_000_000, counter: 0, nodeId: "phone" });
    const dir = await dirWithStore((db) => {
      migrateLocalStore(db as never, { migrations: LOCAL_MIGRATIONS.slice(0, 1) });
      for (const { id, bytes, hash, shard } of photos) {
        db.exec(`INSERT INTO shared_records (id, type, created_at, updated_at, node_id, content_hash,
                   object_storage_key, mime_type, size_bytes, original_filename, origin_app_id)
                 VALUES ('${id}', 'image/jpeg', '${stamp}', '${stamp}', 'phone', '${hash}',
                   'shared/${FAKE_CLOUD_USER_ID}/${shard}/${hash}', 'image/jpeg', ${bytes.length},
                   '${id}.jpg', 'starkeep-drive')`);
      }
    });
    for (const { bytes, hash, shard } of photos) {
      const folder = join(dir, "objects", "shared", FAKE_CLOUD_USER_ID, shard);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, hash), bytes);
    }

    const cloud = await startFakeCloud();
    const config = { apiGatewayUrl: cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50 };
    const phone = await startLocalDataServer({ starkeepDir: dir, config });
    const computer = await startLocalDataServer({ starkeepDir: await freshDir(), config });
    try {
      expect(phone.logs()).toContain(`data.db: upgraded 0001_baseline → ${NEWEST}.`);
      const fromPhone = await builtinAppCreds(phone, "starkeep-drive");
      const onComputer = await builtinAppCreds(computer, "starkeep-drive");
      await eventually(async () => {
        await fromPhone.fetch("/sync/now", { method: "POST" });
        for (const { hash, shard } of photos) {
          const key = `common-data/${FAKE_CLOUD_USER_ID}/${shard}/${hash}`;
          expect(await cloud.hasBlob(key), key).toBe(true);
        }
      });
      await eventually(async () => {
        await onComputer.fetch("/sync/now", { method: "POST" });
        for (const { id, bytes } of photos) {
          const link = await onComputer.fetch(`/data/records/${id}/file-url`);
          expect(link.status).toBe(200);
          const { url } = (await link.json()) as { url: string };
          expect(await (await fetch(url)).text()).toBe(bytes);
        }
      });
      expect(cloud.blobPutLog.filter((key) => key.startsWith("shared/"))).toEqual([]);
    } finally {
      await phone.stopKeepData();
      await computer.stopKeepData();
      await cloud.close();
    }
  }, 60_000);
});

describe("the copy before an upgrade", () => {
  it("goes away once the server listens again (MIGRATE-009)", async () => {
    const dir = await freshDir();
    const first = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    await first.stopKeepData();
    writeFileSync(join(dir, "data.db.before-0003_keys"), "copy");
    const second = await startLocalDataServer({ starkeepDir: dir, signIn: false });
    try {
      expect(existsSync(join(dir, "data.db.before-0003_keys"))).toBe(false);
      expect(second.logs()).toContain("Removed data.db.before-0003_keys.");
    } finally {
      await second.stopKeepData();
    }
  });
});
