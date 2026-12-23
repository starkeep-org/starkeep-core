/**
 * The order in which one local data server stores its record rows.
 *
 * "Every change since this value" (`query/changes.ts` in common-data-api)
 * remembers the newest change of each writer, so a row that lands below a
 * newer row of the same writer would never be reported. The sync's delta scans
 * rest on the same property. A trigger logs each stored row while many calls
 * write at once.
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import {
  builtinAppCreds,
  createRecordWithBytes,
  installApp,
  testAppManifest,
  type InstalledApp,
} from "../helpers.js";

let server: LocalDataServer;
let app: InstalledApp;
let drive: InstalledApp;
let db: DatabaseSync;

beforeAll(async () => {
  server = await startLocalDataServer();
  app = await installApp(server, testAppManifest());
  drive = await builtinAppCreds(server, "starkeep-drive");
  db = new DatabaseSync(join(server.starkeepDir, "data.db"), { timeout: 5_000 });
  db.exec(`
    CREATE TABLE stored_order (seq INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT, at TEXT);
    CREATE TRIGGER log_insert AFTER INSERT ON common_data_records
      BEGIN INSERT INTO stored_order (node_id, at) VALUES (NEW.node_id, NEW.updated_at); END;
    CREATE TRIGGER log_update AFTER UPDATE ON common_data_records
      BEGIN INSERT INTO stored_order (node_id, at) VALUES (NEW.node_id, NEW.updated_at); END;
  `);
}, 60_000);

afterAll(async () => {
  db?.close();
  await server?.stop();
});

const post = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

describe("the stored order of one writer's rows", () => {
  it(
    "follows the change times while uploads, metadata, deletions and restores run at once",
    { timeout: 120_000 },
    async () => {
      const lifeOf = async (n: number): Promise<void> => {
        // Different sizes, so the calls spend different times hashing and writing files.
        const bytes = Buffer.alloc(1 + (n % 7) * 300_000, `photo-${n}`);
        const { record } = await createRecordWithBytes(app, { bytes, fileName: `${n}.jpg` });
        const metadata = await app.fetch(
          `/data/records/${record.id}/metadata`,
          post({ typeId: "image", metadata: { width: 100 + n, height: 100 } }),
        );
        expect(metadata.status, await metadata.text()).toBe(200);
        if (n % 2 === 0) return;
        const deleted = await app.fetch(`/data/records/${record.id}`, { method: "DELETE" });
        expect(deleted.status, await deleted.text()).toBe(200);
        if (n % 4 === 1) return;
        const restored = await drive.fetch(`/data/records/${record.id}/restore`, post({}));
        expect(restored.status, await restored.text()).toBe(200);
      };
      for (let round = 0; round < 5; round++) {
        await Promise.all(Array.from({ length: 40 }, (_, i) => lifeOf(round * 40 + i)));
      }

      const rows = db.prepare("SELECT node_id, at FROM stored_order ORDER BY seq").all() as Array<{
        node_id: string;
        at: string;
      }>;
      // 200 uploads, 200 metadata writes, 100 deletions and 50 restores.
      expect(rows).toHaveLength(550);
      expect(new Set(rows.map((r) => r.node_id)).size).toBe(1);
      const landedLate = rows.filter((row, i) => i > 0 && row.at <= rows[i - 1]!.at);
      expect(landedLate).toEqual([]);
    },
  );
});
