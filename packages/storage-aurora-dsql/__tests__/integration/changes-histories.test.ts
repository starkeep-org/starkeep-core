/**
 * Random histories against "every change since this value": after its last
 * answer, a reader that never reloads holds exactly what a fresh list holds.
 *
 * Real stores and the real sync engine run each history. Three devices keep
 * SQLite stores and sync late through one Postgres hub, whose exchanges fail
 * half way at times. Two copies of the cloud function stamp their own writes
 * first and store them later. Readers ask on the hub and on a device, between
 * any two rows that the hub stores, with short pages, while a copy stores a row
 * under them, and while their access changes.
 *
 * A history's number is its seed, and each run of it sends the same statements.
 * `-t "history 5 "` repeats the fifth one alone.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  buildAccessGrants,
  createDataRecord,
  createHLCClock,
  serializeHLC,
  type AccessGrants,
  type DataRecord,
  type HLCClock,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import {
  applyRecordDelete,
  applyRecordRestore,
  planChanges,
  planRecordDelete,
  planRecordQuery,
  planRecordRestore,
  readChanges,
} from "@starkeep/common-data-api";
import { MockObjectStorageAdapter, type DatabaseAdapter } from "@starkeep/storage-adapter";
import {
  createInProcessSyncTransport,
  createSqliteSyncStateStore,
  createSyncEngine,
  type SyncEngine,
} from "@starkeep/sync-engine";
import { SqliteDatabaseAdapter } from "../../../storage-sqlite/src/index.js";
import { nodeSqliteDriver } from "../../../storage-sqlite/src/node-entry.js";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { createCloudSchema } from "../pg-cloud-schema.js";
import { dropAllUserSchemas } from "../pglite-reset.js";

const TYPES = ["image/jpeg", "image/png", "document/pdf"];
const MINUTE = 60_000;

let pg: PGlite;
beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
});
afterAll(async () => {
  await pg.close();
});

/** Numbers in [0, 1) that a seed repeats (mulberry32). */
function randomFrom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Device {
  db: SqliteDatabaseAdapter;
  clock: HLCClock;
  engine: SyncEngine;
}

/** An open page: it read its list once and then only asks what changed. */
class Reader {
  private next: string | null = null;
  private access = "";
  private shown: Map<string, string> | null = null;
  constructor(
    private readonly db: DatabaseAdapter,
    private readonly grants: () => AccessGrants,
  ) {}

  /** One request. Answers whether the page is up to date with it. */
  async step(limit: number): Promise<boolean> {
    // A page that starts while its access changes there and back would mix two
    // lists. No value shows that, so such a page starts again.
    const access = [...this.grants().readableTypes].sort().join();
    if (this.next === null || (this.shown === null && access !== this.access)) {
      this.access = access;
      this.next = (await this.ask(null, limit)).next;
      return false;
    }
    if (this.shown === null) {
      this.shown = await this.list();
      return false;
    }
    let answer;
    try {
      answer = await this.ask(this.next, limit);
    } catch (err) {
      expect(err).toMatchObject({ statusCode: 400 });
      this.next = null;
      this.shown = null;
      return false;
    }
    for (const r of answer.records) this.shown.set(r.id, serializeHLC(r.updatedAt));
    for (const id of answer.deleted) this.shown.delete(id);
    this.next = answer.next;
    return !answer.hasMore;
  }

  private ask(since: string | null, limit: number) {
    return readChanges(this.db, planChanges(this.grants(), JSON.stringify({ since, limit })));
  }

  async list(): Promise<Map<string, string>> {
    const plan = planRecordQuery(this.grants(), () => undefined, { defaultLimit: 500 });
    if (plan.empty) return new Map();
    const { records } = await this.db.query(plan.query!);
    return new Map(records.map((r) => [r.id, serializeHLC(r.updatedAt)]));
  }

  async finish(): Promise<void> {
    for (let i = 0; !(await this.step(7)); i++) expect(i).toBeLessThan(200);
    const fresh = await this.list();
    expect([...this.shown!].sort()).toEqual([...fresh].sort());
  }
}

async function runHistory(seed: number): Promise<void> {
  const random = randomFrom(seed);
  const below = (n: number) => Math.floor(random() * n);
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  let time = 1_000 * MINUTE;

  let afterStore = async (): Promise<void> => {};
  let duringAsk: (() => Promise<void> | undefined) | null = null;
  let failures = 0;
  let asking = false;
  const hub = new AuroraDsqlDatabaseAdapter(
    { hostname: "pglite", region: "local" },
    {
      createClient: async () =>
        guardNodeWatermarks({
          async query(text, values) {
            const begins = /^\s*begin\b/i.test(text);
            if (begins && failures > 0 && --failures === 0)
              throw new Error("the exchange broke off");
            if (duringAsk && random() < 0.5 && /^select .*"common_data"\."records"/i.test(text)) {
              const store = duringAsk;
              duringAsk = null;
              await store();
            }
            const result = await pg.query(text, values as unknown[] | undefined);
            if (/^\s*commit\b/i.test(text)) await afterStore();
            return { rows: result.rows as Record<string, unknown>[] };
          },
          async end() {},
        }),
    },
    "member",
  );
  await hub.init();

  const copies = ["cloud-a", "cloud-b"].map((nodeId) => ({
    clock: createHLCClock({ nodeId, wallClockFunction: () => time }),
    held: [] as Array<() => Promise<void>>,
  }));
  // A copy serves one request at a time, so a copy that still has to store a
  // write of its own takes no exchange. An exchange stamps rows too.
  const spare = createHLCClock({ nodeId: "cloud-c", wallClockFunction: () => time });
  const files = new MockObjectStorageAdapter();
  await files.init();

  const devices: Device[] = [];
  for (const [n, skew] of [0, -90, 45].entries()) {
    const db = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
    await db.init();
    const clock = createHLCClock({
      nodeId: `device-${n}`,
      wallClockFunction: () => time + skew * MINUTE,
    });
    const engine = createSyncEngine({
      localDatabaseAdapter: db,
      localObjectStorage: files,
      remoteObjectStorage: files,
      clock,
      syncState: createSqliteSyncStateStore({ db: db.getRawDatabase() }),
      residency: { decide: () => ({ decision: "elide", reason: "above-ceiling" }) },
      maxItems: 1 + below(6),
      transport: {
        exchange: (request) => {
          const copy = copies[below(2)]!;
          return createInProcessSyncTransport({
            databaseAdapter: hub,
            clock: copy.held.length > 0 ? spare : copy.clock,
            objectStorage: files,
          }).exchange(request);
        },
      } as Parameters<typeof createSyncEngine>[0]["transport"],
    });
    devices.push({ db, clock, engine });
  }

  let photos = 0;
  const newRecord = (clock: HLCClock): DataRecord => {
    const hash = `${seed}-${photos++}`;
    return createDataRecord(
      {
        type: TYPES[below(TYPES.length)]!,
        originAppId: "photos",
        contentHash: hash,
        objectStorageKey: hash,
        sizeBytes: 1,
        originalFilename: hash,
      },
      clock,
    );
  };
  const pick = async (db: DatabaseAdapter): Promise<DataRecord | undefined> => {
    const { records } = await db.query({ limit: 500, where: [] });
    return records[below(records.length)];
  };
  const change = async (db: DatabaseAdapter, clock: HLCClock): Promise<void> => {
    const record = random() < 0.4 ? undefined : await pick(db);
    if (!record) return db.put(newRecord(clock));
    if (record.deletedAt) {
      const plan = await planRecordRestore(db, record);
      if (plan.ok) await applyRecordRestore(db, plan, clock);
    } else if (random() < 0.5) {
      const plan = await planRecordDelete(db, record);
      if (plan.ok) await applyRecordDelete(db, plan, clock);
    } else {
      await db.put({ ...record, updatedAt: clock.now(), version: record.version + 1 });
    }
  };

  const readable = [new Set(TYPES), new Set(TYPES.slice(0, 2)), new Set(TYPES.slice(0, 1))];
  const grantsOf = (types: Set<string>) =>
    buildAccessGrants(
      [...types].map((typeId) => ({ typeId, access: "read" as const, metadataWrite: false })),
      { allAccess: false },
    );
  const readers = [hub, hub, devices[0]!.db].map(
    (db, i) => new Reader(db, () => grantsOf(readable[i]!)),
  );
  afterStore = async () => {
    if (asking || random() > 0.3) return;
    asking = true;
    await readers[below(2)]!.step(1 + below(4));
    asking = false;
  };

  const sync = async ({ engine }: Device, breakAt: number): Promise<void> => {
    failures = breakAt;
    await engine.sync().catch((err: Error) => expect(err.message).toContain("broke off"));
    failures = 0;
  };

  for (let i = 0; i < 120; i++) {
    time += below(3) * MINUTE;
    const roll = random();
    const device = devices[below(3)]!;
    const copy = copies[below(2)]!;
    if (roll < 0.35) await change(device.db, device.clock);
    else if (roll < 0.5) {
      // A copy stamps now and stores later, its own writes in order.
      const record = newRecord(copy.clock);
      copy.held.push(() => hub.put(record));
    } else if (roll < 0.6) await copy.held.shift()?.();
    else if (roll < 0.75) await sync(device, random() < 0.3 ? 1 + below(5) : 0);
    else if (roll < 0.78) {
      const types = readable[below(3)]!;
      const type = TYPES[below(3)]!;
      if (!types.delete(type)) types.add(type);
    } else {
      duringAsk = () => copy.held.shift()?.();
      await readers[below(3)]!.step(1 + below(4));
      duringAsk = null;
    }
  }

  afterStore = async () => {};
  for (const { held } of copies) for (const store of held) await store();
  for (let i = 0; i < 40; i++) for (const device of devices) await sync(device, 0);
  for (const reader of readers) await reader.finish();
  for (const { db } of devices) await db.close();
}

describe("random histories of late devices, function copies and readers", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "history %i leaves every reader with the list that a fresh read answers",
    runHistory,
  );
});
