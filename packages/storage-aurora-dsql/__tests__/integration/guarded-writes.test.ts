/**
 * The cloud's guarded record write against real Postgres (PGlite): a write with
 * `replaces` lands only on the row its caller read. Two connections of Aurora
 * DSQL that write one row at once conflict at COMMIT instead, which PGlite's
 * single connection cannot show.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { createDataRecord, createHLCClock } from "@starkeep/protocol-primitives";
import { changeLiveRecord } from "@starkeep/storage-adapter";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { createCloudSchema } from "../pg-cloud-schema.js";

let pg: PGlite;
let db: AuroraDsqlDatabaseAdapter;
const clock = createHLCClock({ nodeId: "cloud" });

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await createCloudSchema(pg);
  db = new AuroraDsqlDatabaseAdapter(
    { hostname: "pglite", region: "local" },
    {
      createClient: async () =>
        guardNodeWatermarks({
          async query(text, values) {
            const result = await pg.query(text, values as unknown[] | undefined);
            return { rows: result.rows as Record<string, unknown>[] };
          },
          async end() {},
        }),
    },
    "member",
  );
  await db.init();
});
afterAll(async () => {
  await pg.close();
});

let n = 0;
async function stored() {
  const record = createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: String(++n).padStart(64, "0"),
      objectStorageKey: `common-data/image/aa/${n}`,
      mimeType: "image/jpeg",
      sizeBytes: 1,
    },
    clock,
  );
  await db.put(record);
  return record;
}

describe("putSnapshot with replaces, on Postgres", () => {
  it("lands on the row its caller read, and raises the author's coverage", async () => {
    const read = await stored();
    const next = { ...read, version: 2, updatedAt: clock.now() };
    expect(await db.putSnapshot(next, { replaces: read.updatedAt })).toBe(true);
    expect(await db.get(read.id)).toEqual(next);
    expect((await db.getNodeWatermarks())["cloud"]).toEqual(next.updatedAt);
  });

  it("keeps a deletion that landed since the caller's read", async () => {
    const read = await stored();
    const deletedAt = clock.now();
    await db.delete(read.id, deletedAt);
    const stale = { ...read, updatedAt: clock.now() };
    expect(await db.putSnapshot(stale, { replaces: read.updatedAt })).toBe(false);
    const { liveSince, version } = read;
    expect(await db.get(read.id)).toMatchObject({ deletedAt, liveSince, version });
    expect(await changeLiveRecord(db, read, clock, () => ({ fidelity: 1 }))).toBeNull();
  });

  it("keeps a row that landed since a caller found none", async () => {
    const read = await stored();
    const newer = { ...read, updatedAt: clock.now() };
    expect(await db.putSnapshot(newer, { replaces: null })).toBe(false);
    expect(await db.get(read.id)).toEqual(read);
  });
});
