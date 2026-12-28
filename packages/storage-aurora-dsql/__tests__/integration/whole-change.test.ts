/**
 * A change that a device pushes reaches the cloud whole, or not at all. A change
 * that a computer makes itself leaves the computer whole, or not at all.
 *
 * Two devices with SQLite sync over a cloud on Postgres (PGlite). While the
 * cloud stores the push of the first device, the second device syncs, or the
 * cloud stops, ahead of each transaction in turn. Afterwards all three hold the
 * same rows.
 *
 * PGlite is one connection, so an interruption lies between two transactions
 * and never inside one. The client plays the limits of Aurora DSQL for one
 * transaction: 3,000 rows and 10 MB.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  generateId,
  serializeHLC,
  type DataRecord,
  type HLCClock,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { MockObjectStorageAdapter, type DatabaseAdapter } from "@starkeep/storage-adapter";
import { createInProcessSyncTransport, createSyncEngine } from "@starkeep/sync-engine";
import {
  adapterRecordStore,
  answerCommonRecordRoute,
  applyRecordDelete,
  applyRecordRestore,
  planRecordDelete,
  planRecordRestore,
  replaceAndClearLabels,
} from "../../../common-data-api/src/index.js";
import { createStarkeepSdk } from "../../../sdk/src/index.js";
import { SqliteDatabaseAdapter } from "../../../storage-sqlite/src/index.js";
import { nodeSqliteDriver } from "../../../storage-sqlite/src/node-entry.js";
import { createMemorySyncStateStore } from "../../../sync-engine/__tests__/sync-test-harness/memory-sync-state.js";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { createCloudSchema } from "../pg-cloud-schema.js";
import { dropAllUserSchemas } from "../pglite-reset.js";
import { MAX_ROWS, commitRefusal, tooManyRows } from "../transaction-limits.js";

const pg = new PGlite();
afterAll(() => pg.close());

/**
 * The limits of Aurora DSQL for one row: 1 MiB for a text, 2 MiB for all columns,
 * and 1 KiB for the columns of an index. Records and labels have their free
 * texts in an index, and metadata has none there.
 */
function refuseLongValues(text: string, values: readonly unknown[]) {
  const sizes = values.map((v) => (typeof v === "string" ? Buffer.byteLength(v) : 0));
  const longest = sizes.reduce((a, b) => Math.max(a, b), 0);
  // One insert can hold the metadata of several photos.
  const width =
    sizes.length /
    (/^insert .* values (.*?) on conflict/.exec(text)?.[1]!.split("), (").length ?? 1);
  const tooWide = sizes.some(
    (_, i) =>
      i % width === 0 && sizes.slice(i, i + width).reduce((a, b) => a + b, 0) > 2 * 1024 ** 2,
  );
  let limit: string | null = null;
  if (!text.includes("_metadata")) limit = longest > 1024 ? "key size too large" : null;
  else if (longest > 1024 ** 2) {
    limit = "datatype limit greater than 1048576 bytes not supported for text";
  } else if (tooWide) limit = "maximum row size exceeded";
  if (limit) throw Object.assign(new Error(limit), { code: "54000" });
}

let now: number;
const clockOf = (nodeId: string) =>
  createHLCClock({ nodeId, wallClockFunction: () => (now += 10) });

class Stopped extends Error {}

/** As long as a real one, because it counts in every row. */
const MEMBER = "5b0c41f2-98a7-4f0e-a3f1-6f4f0d2c7b19";

/** What the cloud did for one request. */
interface Watch {
  /** Runs ahead of each write transaction, and of each write outside of one. */
  before: () => Promise<void>;
  statements: string[];
  /** The rows that each write transaction changed, its marks included. */
  rows: number[];
  /** How many of the transactions the database refused for their size. */
  tooLarge: number;
}
const watch = (before: Watch["before"] = async () => {}): Watch => ({
  before,
  statements: [],
  rows: [],
  tooLarge: 0,
});

async function cloudStore(seen: Watch) {
  let inside = false;
  const db = new AuroraDsqlDatabaseAdapter(
    { hostname: "pglite", region: "local" },
    {
      createClient: async () =>
        guardNodeWatermarks({
          async query(text, values) {
            const writes = /^\s*(insert|update|delete)/i.test(text);
            if (writes) refuseLongValues(text, values ?? []);
            if (text === "BEGIN" || (writes && !inside)) {
              await seen.before();
              seen.rows.push(0);
            }
            if (/^COMMIT/.test(text)) {
              const refusal = await commitRefusal(pg);
              if (refusal) {
                seen.tooLarge += 1;
                throw refusal;
              }
            }
            if (text === "BEGIN") inside = true;
            if (/^(COMMIT|ROLLBACK)/.test(text)) inside = false;
            seen.statements.push(text);
            const result = await pg.query<Record<string, unknown>>(text, values as unknown[], {
              parsers: PG_RAW_PARSERS,
            });
            if (writes) {
              const changed = result.rows.length || (result.affectedRows ?? 0);
              const total = (seen.rows.pop() ?? 0) + changed;
              seen.rows.push(total);
              if (total > MAX_ROWS) throw tooManyRows();
            }
            return { rows: result.rows };
          },
          async end() {},
        }),
    },
    MEMBER,
  );
  await db.init();
  return db;
}

type Side = { db: DatabaseAdapter; clock: HLCClock };

async function device(nodeId: string, cloudClock: HLCClock) {
  const db = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
  await db.init();
  const clock = clockOf(nodeId);
  const files = new MockObjectStorageAdapter();
  const cloud = { seen: watch(), keep: (_record: DataRecord) => false, applied: 0 };
  const engine = createSyncEngine({
    localDatabaseAdapter: db,
    localObjectStorage: new MockObjectStorageAdapter(),
    remoteObjectStorage: files,
    transport: {
      async exchange(request) {
        const responder = createInProcessSyncTransport({
          databaseAdapter: await cloudStore(cloud.seen),
          clock: cloudClock,
          objectStorage: files,
          syncCommonRecords: true,
          keepLiveOnTombstone: async (current) => cloud.keep(current),
          onApplied: async ({ records, labels }) => {
            cloud.applied += records.length + labels.length;
          },
        });
        return JSON.parse(JSON.stringify(await responder.exchange(request)));
      },
    },
    clock,
    syncState: createMemorySyncStateStore(),
    syncCommonRecords: true,
    residency: { decide: async () => ({ decision: "decline", reason: "none" }) } as never,
  });
  return { db, clock, cloud, engine };
}

async function world() {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  const cloudClock = clockOf("cloud");
  return {
    laptop: await device("laptop-5b0c41f2-98a7-4f0e-a3f1-6f4f0d2c7b19", cloudClock),
    phone: await device("phone-c2d7e8a0-1f63-4b52-8f0a-94be3a7715d6", cloudClock),
  };
}
type World = Awaited<ReturnType<typeof world>>;

async function settle({ laptop, phone }: World) {
  for (let i = 0; i < 3; i += 1) {
    await laptop.engine.sync().catch(() => {});
    await phone.engine.sync();
  }
}

/** What a member sees: live photos with their width, and their live labels. */
async function visible(db: DatabaseAdapter): Promise<string[]> {
  const records = (await db.querySince({}, 20_000)).rows;
  const labels = (await db.queryLabelsSince({}, 20_000)).rows;
  const sizes = await db.getMetadataByIds(
    "image",
    records.map((r) => r.id),
  );
  const name = new Map(records.map((r) => [r.id, r.originalFilename]));
  return [
    ...records
      .filter((r) => !r.deletedAt)
      .map((r) => `${r.originalFilename} width=${String(sizes.get(r.id)?.["width"] ?? "none")}`),
    ...labels.filter((l) => !l.deletedAt).map((l) => `${name.get(l.recordId)} ${l.key}=${l.value}`),
  ].sort();
}

/** Everybody shows `expected`, the cloud included. */
async function allShow(w: World, expected: string[], message = "") {
  expect(await visible(await cloudStore(watch())), `cloud ${message}`).toEqual(expected);
  expect(await visible(w.laptop.db), `laptop ${message}`).toEqual(expected);
  expect(await visible(w.phone.db), `phone ${message}`).toEqual(expected);
}

const photo = (clock: HLCClock, name: string, extra: object = {}): DataRecord =>
  createDataRecord(
    {
      type: "image/jpeg",
      originAppId: "photos",
      contentHash: `sha256:${name}`,
      objectStorageKey: "",
      mimeType: "image/jpeg",
      sizeBytes: 0,
      originalFilename: name,
      ...extra,
    },
    clock,
  );
const label = (recordId: StarkeepId, key: string, value: string, hlc: HLCTimestamp) => ({
  recordId,
  appId: "photos",
  key,
  value,
  recordType: "image/jpeg",
  hlc,
});

async function addPhoto({ db, clock }: Side, name: string, albums: string[] = []) {
  const record = photo(clock, name);
  await db.put(record);
  await db.putMetadata(record.type, { recordId: record.id, width: 640 });
  if (albums.length > 0) await addAlbums({ db, clock }, record.id, albums);
  return record.id;
}
/** Labels of one step: they share one time. */
async function addAlbums({ db, clock }: Side, id: StarkeepId, albums: string[]) {
  const hlc = clock.now();
  await db.upsertLabels(albums.map((value) => label(id, "album", value, hlc)));
}
async function deletePhoto({ db, clock }: Side, id: StarkeepId) {
  const plan = await planRecordDelete(db, (await db.get(id))!);
  if (!plan.ok) throw new Error("no deletion");
  await applyRecordDelete(db, plan, clock);
}
async function restorePhoto({ db, clock }: Side, id: StarkeepId) {
  const plan = await planRecordRestore(db, (await db.get(id))!);
  if (!plan.ok) throw new Error("no restore");
  await applyRecordRestore(db, plan, clock);
}

/** One change of a member, and the statements that its push may cost the cloud. */
interface Change {
  name: string;
  setup: (side: Side) => Promise<StarkeepId>;
  change: (side: Side, id: StarkeepId) => Promise<unknown>;
  shows: string[];
  statements: number;
}
const CHANGES: Change[] = [
  {
    name: "one label",
    setup: (s) => addPhoto(s, "p"),
    change: (s, id) => addAlbums(s, id, ["a"]),
    shows: ["p album=a", "p width=640"],
    statements: 8,
  },
  {
    name: "three labels in one step",
    setup: (s) => addPhoto(s, "p"),
    change: (s, id) => addAlbums(s, id, ["a", "b", "c"]),
    shows: ["p album=a", "p album=b", "p album=c", "p width=640"],
    statements: 8,
  },
  {
    name: "a new photo with its width",
    setup: (s) => addPhoto(s, "first"),
    change: (s) => addPhoto(s, "p"),
    shows: ["first width=640", "p width=640"],
    // This cloud keeps no bytes watermark between requests, so the walk over the
    // files starts at the first photo, and a second statement reads the new one.
    statements: 12,
  },
  {
    name: "the deletion of a photo with two labels",
    setup: (s) => addPhoto(s, "p", ["a", "b"]),
    change: deletePhoto,
    shows: [],
    statements: 14,
  },
  {
    name: "the restore of a photo with two labels",
    setup: async (s) => {
      const id = await addPhoto(s, "p", ["a", "b"]);
      await deletePhoto(s, id);
      return id;
    },
    change: restorePhoto,
    shows: ["p album=a", "p album=b", "p width=640"],
    statements: 15,
  },
  {
    name: "a request that replaces one label and clears another",
    setup: async (s) => {
      const id = await addPhoto(s, "p", ["a"]);
      await s.db.upsertLabels([label(id, "mark", "x", s.clock.now())]);
      return id;
    },
    change: async ({ db, clock }, id) => {
      const { value: _, ...album } = label(id, "album", "", clock.now());
      await db.replaceLabelValues([{ ...album, values: ["b"] }]);
      await db.retractLabels([{ ...album, key: "mark" }]);
    },
    shows: ["p album=b", "p width=640"],
    statements: 8,
  },
];

const INTERRUPTIONS = {
  "the phone syncs": async (w: World) => void (await w.phone.engine.sync()),
  "the cloud stops": async () => {
    throw new Stopped();
  },
};

/** Push once, with `action` ahead of the `k`-th write transaction. False when there is none. */
async function pushInterrupted(
  w: World,
  k: number,
  action: (w: World) => Promise<void>,
  from = w.laptop,
) {
  let seen = 0;
  let stopped = false;
  from.cloud.seen = watch(async () => {
    if (stopped) throw new Stopped();
    if ((seen += 1) !== k) return;
    await action(w).catch((error: unknown) => {
      stopped = true;
      throw error;
    });
  });
  await from.engine.exchange().catch((error: unknown) => {
    if (!(error instanceof Stopped)) throw error;
  });
  from.cloud.seen = watch();
  return seen >= k;
}

beforeEach(() => {
  now = 1_700_000_000_000;
});

/** Push the change once for each write transaction, with `action` ahead of it. */
async function survives(name: string, action: (w: World) => Promise<void>) {
  const { setup, change, shows } = CHANGES.find((c) => c.name === name)!;
  for (let k = 1; ; k += 1) {
    const w = await world();
    const id = await setup(w.laptop);
    await settle(w);
    await change(w.laptop, id);
    if (!(await pushInterrupted(w, k, action))) {
      expect(k, "write transactions were interrupted").toBeGreaterThan(1);
      return;
    }
    await settle(w);
    await allShow(w, shows, `after transaction ${k}`);
  }
}

describe("a change that a device pushes", () => {
  it("[SYNC-670] brings every label of one step to a phone that syncs while they arrive", async () => {
    await survives("three labels in one step", INTERRUPTIONS["the phone syncs"]);
  });

  it("[SYNC-671] keeps every label of one step when the cloud stops while it stores them", async () => {
    await survives("three labels in one step", INTERRUPTIONS["the cloud stops"]);
  });

  for (const [what, action] of Object.entries(INTERRUPTIONS)) {
    it.each(CHANGES)(`reaches the phone whole when ${what} in between: $name`, async ({ name }) => {
      await survives(name, action);
    });
  }

  it.each(CHANGES)("costs the cloud few statements: $name", async (c) => {
    const w = await world();
    const id = await c.setup(w.laptop);
    await settle(w);
    await c.change(w.laptop, id);
    const seen = (w.laptop.cloud.seen = watch());
    await w.laptop.engine.exchange();
    expect(seen.statements).toHaveLength(c.statements);
  });

  it("costs the cloud no write and three reads when nothing changed", async () => {
    const w = await world();
    await addPhoto(w.laptop, "p", ["a"]);
    await settle(w);
    const seen = (w.laptop.cloud.seen = watch());
    await w.laptop.engine.exchange();
    expect(seen.statements).toHaveLength(3);
    expect(seen.rows).toEqual([]);
  });
});

// The cloud answers a deletion or a second stand-in with a row of its own time,
// in the same step as the labels that came with it.
describe("a change that the cloud decides differently", () => {
  for (const [what, action] of Object.entries(INTERRUPTIONS)) {
    it(`keeps a stand-in whose deletion it refuses, when ${what} in between`, async () => {
      for (let k = 1; ; k += 1) {
        const w = await world();
        const parentId = await addPhoto(w.laptop, "p");
        const standIn = photo(w.laptop.clock, "small", {
          parentId,
          standInRole: "canonical",
          fidelity: 100,
        });
        await w.laptop.db.put(standIn);
        await addAlbums(w.laptop, standIn.id, ["a"]);
        await settle(w);
        w.laptop.cloud.keep = (record) => record.id === standIn.id;
        const hlc = w.laptop.clock.now();
        await w.laptop.db.delete(standIn.id, hlc);
        await w.laptop.db.tombstoneLabelsForRecord(standIn.id, hlc);
        if (!(await pushInterrupted(w, k, action))) break;
        await settle(w);
        await allShow(w, ["p width=640", "small width=none"], `after transaction ${k}`);
      }
    }, 60_000);

    it(`keeps one of two stand-ins for one slot, when ${what} in between`, async () => {
      for (let k = 1; ; k += 1) {
        const w = await world();
        const parentId = await addPhoto(w.laptop, "p");
        await settle(w);
        const standIn = { parentId, standInRole: "canonical", fidelity: 100 };
        await w.phone.db.put(photo(w.phone.clock, "first", standIn));
        await w.phone.engine.sync();
        await w.laptop.db.put(photo(w.laptop.clock, "second", standIn));
        if (!(await pushInterrupted(w, k, action))) break;
        await settle(w);
        await allShow(w, ["first width=none", "p width=640"], `after transaction ${k}`);
      }
    }, 60_000);
  }
});

// The cloud reads the slot before it stores the stand-in. The unique index then
// refuses the second one, which is a race and no refused value.
it("decides anew when the other device takes the stand-in's slot in between", async () => {
  const w = await world();
  const parentId = await addPhoto(w.laptop, "p");
  await settle(w);
  const standIn = { parentId, standInRole: "canonical", fidelity: 100 };
  await w.phone.db.put(photo(w.phone.clock, "first", standIn));
  const second = photo(w.laptop.clock, "second", standIn);
  await w.laptop.db.put(second);
  await addAlbums(w.laptop, second.id, ["a"]);
  // `pushInterrupted` rethrows every error of the push but a stop.
  expect(await pushInterrupted(w, 1, INTERRUPTIONS["the phone syncs"])).toBe(true);
  await settle(w);
  const live = ["first width=none", "p width=640", "second album=a"];
  await allShow(w, live);
});

describe("a change with more rows than one transaction takes", () => {
  const LABELS = 7_000;
  const PARTS = 3;

  /** Four photos, and `count` labels on them under one time. */
  async function manyLabels(count = LABELS, valueOf = (i: number) => `v${i}`, key = "album") {
    const w = await world();
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 4; i += 1) ids.push(await addPhoto(w.laptop, `p${i}`));
    await settle(w);
    const hlc = w.laptop.clock.now();
    const labels = Array.from({ length: count }, (_, i) =>
      label(ids[i % 4]!, key, valueOf(i), hlc),
    );
    // In the chunks of one call of the SDK.
    for (let i = 0; i < count; i += 3_000) {
      await w.laptop.db.upsertLabels(labels.slice(i, i + 3_000));
    }
    return w;
  }
  const labelsIn = async (db: DatabaseAdapter) =>
    (await db.queryLabelsSince({}, 20_000)).rows.length;
  async function allHaveEveryLabel(w: World) {
    expect(await labelsIn(await cloudStore(watch()))).toBe(LABELS);
    expect(await labelsIn(w.laptop.db)).toBe(LABELS);
    expect(await labelsIn(w.phone.db)).toBe(LABELS);
  }

  it("is stored in parts that Aurora DSQL accepts", async () => {
    const w = await manyLabels();
    const seen = (w.laptop.cloud.seen = watch());
    await w.laptop.engine.exchange();
    expect(seen.rows).toHaveLength(PARTS);
    expect(Math.max(...seen.rows)).toBeLessThanOrEqual(MAX_ROWS);
    expect(w.laptop.cloud.applied).toBeGreaterThanOrEqual(LABELS);
    await settle(w);
    await allHaveEveryLabel(w);
  }, 120_000);

  it("[SYNC-676] brings a device that syncs ahead of any part all labels or none", async () => {
    for (let part = 1; part <= PARTS; part += 1) {
      const w = await manyLabels();
      let during = -1;
      await pushInterrupted(w, part, async () => {
        await w.phone.engine.sync();
        during = await labelsIn(w.phone.db);
      });
      expect(during, `ahead of part ${part}`).toBe(0);
      await settle(w);
      await allHaveEveryLabel(w);
    }
  }, 120_000);

  it.each([1, 2, 3])(
    "is complete after a stop ahead of part %i and a repeated push",
    async (part) => {
      const w = await manyLabels();
      await pushInterrupted(w, part, INTERRUPTIONS["the cloud stops"]);
      expect(await labelsIn(await cloudStore(watch()))).toBeLessThan(LABELS);
      await settle(w);
      await allHaveEveryLabel(w);
    },
    120_000,
  );

  // The cloud's own row lands in a part whose marks wait, so the last part has to
  // raise the cloud's mark as well.
  it("sends the cloud's own row to every device after the last part", async () => {
    const w = await world();
    const parentId = await addPhoto(w.laptop, "p");
    const standIn = photo(w.laptop.clock, "small", {
      parentId,
      standInRole: "canonical",
      fidelity: 100,
    });
    await w.laptop.db.put(standIn);
    await addAlbums(
      w.laptop,
      standIn.id,
      Array.from({ length: 2_600 }, (_, i) => `v${i}`),
    );
    await settle(w);
    w.laptop.cloud.keep = (record) => record.id === standIn.id;
    const hlc = w.laptop.clock.now();
    await w.laptop.db.delete(standIn.id, hlc);
    await w.laptop.db.tombstoneLabelsForRecord(standIn.id, hlc);
    expect(await pushInterrupted(w, 2, INTERRUPTIONS["the cloud stops"])).toBe(true);
    await settle(w);
    await allShow(w, ["p width=640", "small width=none"]);
  }, 60_000);

  // The repeated push no longer writes the record, so the change fits one
  // transaction, which has to raise the mark of the record as well.
  it("deletes a photo with 2,499 labels everywhere after a stop between the parts", async () => {
    const w = await world();
    const id = await addPhoto(
      w.laptop,
      "p",
      Array.from({ length: 2_499 }, (_, i) => `v${i}`),
    );
    await settle(w);
    await deletePhoto(w.laptop, id);
    expect(await pushInterrupted(w, 2, INTERRUPTIONS["the cloud stops"])).toBe(true);
    await settle(w);
    await allShow(w, []);
  }, 60_000);

  // The phone's labels win over the rows of the last part, so the repeated push
  // stores no label, or no label is left in it, and the marks still have to rise.
  it("sends the first part to every device when newer labels replace the rest after a stop", async () => {
    const w = await manyLabels(2_600);
    expect(await pushInterrupted(w, 2, INTERRUPTIONS["the cloud stops"])).toBe(true);
    const rows = async (db: DatabaseAdapter) => (await db.queryLabelsSince({}, 20_000)).rows;
    // Read directly, because the store lists no row above its marks.
    const landed = await pg.query<{ value: string }>("select value from common_data.record_labels");
    const stored = new Set(landed.rows.map((l) => l.value));
    const rest = (await rows(w.laptop.db)).filter((l) => !stored.has(l.value));
    expect(rest).toHaveLength(100);
    const hlc = w.phone.clock.now();
    await w.phone.db.upsertLabels(rest.map((l) => label(l.recordId, l.key, l.value, hlc)));
    await w.phone.engine.sync();
    await settle(w);
    expect(await labelsIn(await cloudStore(watch()))).toBe(2_600);
    expect(await labelsIn(w.phone.db)).toBe(2_600);
  }, 60_000);

  // The repeated push sends the record without a label of its time, and the cloud
  // holds that record already. The labels of the later step come right after it.
  it("restores a photo everywhere when the member changes all its labels after a stop", async () => {
    const w = await world();
    // Metadata would make the repeated push write a row.
    const record = photo(w.laptop.clock, "p");
    const { id } = record;
    await w.laptop.db.put(record);
    await addAlbums(
      w.laptop,
      id,
      Array.from({ length: 2_500 }, (_, i) => `v${i}`),
    );
    await deletePhoto(w.laptop, id);
    await settle(w);
    await restorePhoto(w.laptop, id);
    expect(await pushInterrupted(w, 2, INTERRUPTIONS["the cloud stops"])).toBe(true);
    const { value: _, ...album } = label(id, "album", "", w.laptop.clock.now());
    await w.laptop.db.replaceLabelValues([{ ...album, values: ["new"] }]);
    await settle(w);
    await allShow(w, ["p album=new", "p width=none"]);
  }, 60_000);

  // The laptop's push finds the phone's record in the cloud, below its mark. A
  // raise to that time would claim the phone's labels, which are still missing.
  it("sends all of the phone's deletion after a stop, although the laptop deleted the photo before", async () => {
    const w = await world();
    const id = await addPhoto(w.laptop, "p");
    await settle(w);
    await addAlbums(
      w.phone,
      id,
      Array.from({ length: 2_600 }, (_, i) => `v${i}`),
    );
    await w.phone.engine.exchange();
    await deletePhoto(w.laptop, id);
    await deletePhoto(w.phone, id);
    expect(await pushInterrupted(w, 2, INTERRUPTIONS["the cloud stops"], w.phone)).toBe(true);
    await w.laptop.engine.exchange();
    await settle(w);
    await allShow(w, []);
  }, 60_000);

  // The rows fit one transaction by their number and not by their bytes.
  describe("or with more bytes", () => {
    const COUNT = 2_500;
    const KEY = "k".repeat(64);
    const longest = (i: number) => String(i).padStart(128, "x");
    const everywhere = async (w: World, count: number) => {
      for (const db of [await cloudStore(watch()), w.laptop.db, w.phone.db]) {
        expect(await labelsIn(db)).toBe(count);
      }
    };

    it("[SYNC-723] is stored in two parts, and the later change arrives too", async () => {
      const w = await manyLabels(COUNT, longest, KEY);
      const later = await addPhoto(w.laptop, "later", ["x"]);
      const seen = (w.laptop.cloud.seen = watch());
      w.laptop.cloud.applied = 0;
      await w.laptop.engine.exchange();
      expect(seen.tooLarge).toBe(1);
      // The refused transaction and the last one also write the mark.
      expect(seen.rows).toEqual([COUNT + 1, COUNT / 2, COUNT / 2 + 1]);
      expect(w.laptop.cloud.applied).toBe(COUNT);
      await settle(w);
      await everywhere(w, COUNT + 1);
      expect(await w.phone.db.get(later)).not.toBeNull();
    }, 60_000);

    it("sends the phone all labels or none, and is complete after a stop", async () => {
      for (const stops of [false, true]) {
        for (const k of [1, 2, 3]) {
          const w = await manyLabels(COUNT, longest, KEY);
          let during = -1;
          const interrupted = await pushInterrupted(w, k, async () => {
            await w.phone.engine.sync();
            during = await labelsIn(w.phone.db);
            if (stops) throw new Stopped();
          });
          expect(interrupted).toBe(true);
          expect(during, `phone ahead of transaction ${k}`).toBe(0);
          // The part before the stop needs no write again, so the rest fits.
          const seen = (w.laptop.cloud.seen = watch());
          await w.laptop.engine.exchange();
          if (stops) expect(seen.tooLarge).toBe(k === 3 ? 0 : 1);
          await settle(w);
          await everywhere(w, COUNT);
        }
      }
    }, 120_000);

    it("meets the limit once, however many parts follow", async () => {
      const w = await manyLabels(LABELS, longest, KEY);
      const seen = (w.laptop.cloud.seen = watch());
      await w.laptop.engine.exchange();
      expect(seen.tooLarge).toBe(1);
      expect(seen.rows).toHaveLength(1 + Math.ceil(LABELS / 1_250));
      await settle(w);
      await everywhere(w, LABELS);
    }, 120_000);

    // A deletion changes rows that the cloud holds already.
    it("deletes and restores a photo with its labels everywhere", async () => {
      const w = await world();
      const id = await addPhoto(w.laptop, "p");
      const hlc = w.laptop.clock.now();
      const labels = Array.from({ length: 2_400 }, (_, i) => label(id, KEY, longest(i), hlc));
      await w.laptop.db.upsertLabels(labels);
      await settle(w);
      for (const change of [deletePhoto, restorePhoto]) {
        await change(w.laptop, id);
        const seen = (w.laptop.cloud.seen = watch());
        await w.laptop.engine.exchange();
        expect(seen.tooLarge).toBe(1);
        await settle(w);
        const live = change === restorePhoto ? 2_401 : 0;
        for (const db of [await cloudStore(watch()), w.laptop.db, w.phone.db]) {
          expect(await visible(db)).toHaveLength(live);
        }
      }
    }, 60_000);

    it("counts large metadata of a photo together with its labels", async () => {
      const w = await world();
      const record = photo(w.laptop.clock, "p");
      const camera_make = "c".repeat(300_000);
      await w.laptop.db.put(record);
      await w.laptop.db.putMetadata(record.type, { recordId: record.id, camera_make, width: 640 });
      await w.laptop.db.upsertLabels(
        Array.from({ length: 1_200 }, (_, i) =>
          label(record.id, KEY, longest(i), record.updatedAt),
        ),
      );
      const seen = (w.laptop.cloud.seen = watch());
      await w.laptop.engine.exchange();
      expect(seen.tooLarge).toBe(1);
      await settle(w);
      for (const db of [await cloudStore(watch()), w.phone.db]) {
        expect(await visible(db)).toHaveLength(1_201);
        expect(await db.getMetadata(record.type, record.id)).toMatchObject({ camera_make });
      }
    }, 60_000);

    it("leaves out a refused label as well, and stores the later changes", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const w = await manyLabels(COUNT, (i) => (i === 0 ? "v\u0000" : longest(i)), KEY);
      await addPhoto(w.laptop, "later", ["x"]);
      const seen = (w.laptop.cloud.seen = watch());
      await expect(w.laptop.engine.exchange()).rejects.toThrow(/invalid byte sequence/);
      expect(seen.tooLarge).toBe(1);
      await settle(w);
      for (const db of [await cloudStore(watch()), w.phone.db]) {
        expect(await labelsIn(db)).toBe(COUNT);
      }
      vi.restoreAllMocks();
    }, 60_000);
  });

  // Aurora DSQL refuses a zero byte in a text. The cloud's function ends after 30
  // seconds, so the push must not look for the refused labels one by one.
  describe("with labels that the database always refuses", () => {
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      return () => vi.restoreAllMocks();
    });

    it("stores the 2,499 others of 2,500 in two tries, and the later changes", async () => {
      const w = await manyLabels(2_500, (i) => (i === 0 ? "v\u0000" : `v${i}`));
      const later = await addPhoto(w.laptop, "later", ["x"]);
      const seen = (w.laptop.cloud.seen = watch());
      await expect(w.laptop.engine.exchange()).rejects.toThrow(/invalid byte sequence/);
      expect(seen.rows).toHaveLength(2);
      w.laptop.cloud.seen = watch();
      await settle(w);
      for (const db of [await cloudStore(watch()), w.phone.db]) {
        expect(await labelsIn(db)).toBe(2_500);
        expect(await db.get(later)).not.toBeNull();
      }
    }, 60_000);

    it("ends after two tries when all 2,500 are refused", async () => {
      const w = await manyLabels(2_500, (i) => `v${i}\u0000`);
      const seen = (w.laptop.cloud.seen = watch());
      await expect(w.laptop.engine.exchange()).rejects.toThrow(/invalid byte sequence/);
      expect(seen.rows).toEqual([0, 0]);
    });

    // Such a change raises no mark, so the later changes pass in its own round.
    it("stores the later changes of the round when all 900 are refused", async () => {
      const w = await manyLabels(900, (i) => `v${i}\u0000`);
      const later = await addPhoto(w.laptop, "later", ["x"]);
      await settle(w);
      for (const db of [await cloudStore(watch()), w.phone.db]) {
        expect(await labelsIn(db)).toBe(1);
        expect(await db.get(later)).not.toBeNull();
      }
    });

    // The first try stores two parts, and the second try finds their labels stored.
    it("announces every stored label when the refused one is in the last part", async () => {
      const w = await manyLabels(LABELS, (i) => (i === LABELS - 1 ? "v\u0000" : `v${i}`));
      w.laptop.cloud.applied = 0;
      await expect(w.laptop.engine.exchange()).rejects.toThrow(/invalid byte sequence/);
      expect(w.laptop.cloud.applied).toBe(LABELS - 1);
    }, 60_000);

    // The second try fits one transaction and finds every label stored.
    it("sends the 2,500 others of 2,501 to every device", async () => {
      const w = await manyLabels(2_501, (i) => (i === 2_500 ? "v\u0000" : `v${i}`));
      await settle(w);
      expect(await labelsIn(await cloudStore(watch()))).toBe(2_500);
      expect(await labelsIn(w.phone.db)).toBe(2_500);
    }, 60_000);

    it("announces the record of a change as well when a later part holds the refused label", async () => {
      const w = await world();
      const id = await addPhoto(
        w.laptop,
        "p",
        Array.from({ length: 2_600 }, (_, i) => (i === 0 ? "v\u0000" : `v${i}`)),
      );
      await settle(w);
      await deletePhoto(w.laptop, id);
      w.laptop.cloud.applied = 0;
      await expect(w.laptop.engine.exchange()).rejects.toThrow(/invalid byte sequence/);
      expect(w.laptop.cloud.applied).toBe(1 + 2_599);
      await settle(w);
      await allShow(w, []);
    }, 60_000);

    it("holds back every part until the last one, and a repeat ends with the same rows", async () => {
      // The refused label is in the last part, so the first try stores two.
      const valueOf = (i: number) => (i === LABELS - 1 ? "v\u0000" : `v${i}`);
      for (let k = 1; ; k += 1) {
        const w = await manyLabels(LABELS, valueOf);
        let during = 0;
        const interrupted = await pushInterrupted(w, k, async () => {
          await w.phone.engine.sync();
          during = await labelsIn(w.phone.db);
          throw new Stopped();
        }).catch(() => false);
        if (!interrupted) {
          expect(k).toBe(7);
          break;
        }
        expect(during, `phone ahead of transaction ${k}`).toBe(0);
        await settle(w);
        expect(await labelsIn(await cloudStore(watch()))).toBe(LABELS - 1);
        expect(await labelsIn(w.phone.db)).toBe(LABELS - 1);
      }
    }, 170_000);
  });
});

/** One request to the cloud, and what it cost. */
async function push(
  request: { labels?: RecordLabel[]; records?: DataRecord[] },
  before?: Watch["before"],
) {
  let begun = 0;
  const seen = watch(async () => {
    begun += 1;
    await before?.();
  });
  const applied: RecordLabel[] = [];
  const appliedRecords: DataRecord[] = [];
  const responder = createInProcessSyncTransport({
    databaseAdapter: await cloudStore(seen),
    clock: clockOf("cloud"),
    objectStorage: new MockObjectStorageAdapter(),
    syncCommonRecords: true,
    onApplied: async ({ records, labels }) => {
      appliedRecords.push(...records);
      applied.push(...labels);
    },
  });
  const error = await responder.exchange({ watermarks: {}, limit: 1, ...request }).then(
    () => null,
    (e: Error) => e,
  );
  return { begun, seen, applied, appliedRecords, error };
}

const failure = (code: string, message = "refused") => Object.assign(new Error(message), { code });

// Each label has a time of its own, so each is a change of its own. The cloud's
// function ends after 30 seconds, and a transaction takes it about 20 ms.
describe("a page of changes that hold labels only", () => {
  const PAGE = 1_000;
  const PHOTO = "photo" as StarkeepId;

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await dropAllUserSchemas(pg);
    await createCloudSchema(pg);
    return () => vi.restoreAllMocks();
  });

  const labelAt = (at: HLCTimestamp, value: string, recordType = "image/jpeg"): RecordLabel => ({
    recordId: PHOTO,
    appId: "photos",
    key: "album",
    value,
    recordType,
    createdAt: at,
    updatedAt: at,
    nodeId: at.nodeId,
    deletedAt: null,
  });
  /** `count` labels, one step each. */
  const pageOf = (count: number, clock = clockOf("laptop"), valueOf = (i: number) => `v${i}`) =>
    Array.from({ length: count }, (_, i) => labelAt(clock.now(), valueOf(i)));

  /** The cloud's labels by value, read past the marks. */
  async function held(): Promise<Map<string, string>> {
    const { rows } = await pg.query<{ value: string; updated_at: string }>(
      "select value, updated_at from common_data.record_labels",
    );
    return new Map(rows.map((l) => [l.value, l.updated_at]));
  }
  const heldAfter = (labels: RecordLabel[]) =>
    new Map(labels.map((l) => [l.value, serializeHLC(l.updatedAt)]));
  /** The time of each writer's mark. */
  async function marks(): Promise<Record<string, string>> {
    const { rows } = await pg.query<{ node_id: string; updated_at: string }>(
      "select node_id, updated_at from common_data.node_watermarks_labels",
    );
    return Object.fromEntries(rows.map((m) => [m.node_id, m.updated_at]));
  }
  const timeOf = (label: RecordLabel) => serializeHLC(label.updatedAt);

  it("[SYNC-720] takes one transaction, also when the cloud holds the page", async () => {
    const labels = pageOf(PAGE);
    const first = await push({ labels });
    // One row for each label, and the mark.
    expect(first.seen.rows).toEqual([PAGE + 1]);
    expect(first.seen.statements.length).toBeLessThan(12);
    expect(first.applied).toHaveLength(PAGE);
    expect(await marks()).toEqual({ laptop: timeOf(labels.at(-1)!) });

    const again = await push({ labels });
    expect(again.seen.rows).toEqual([0]);
    expect(again.seen.statements.length).toBeLessThan(12);
    expect(again.applied).toEqual([]);
    expect(await held()).toEqual(heldAfter(labels));
  });

  it("raises the mark over labels that the cloud holds already", async () => {
    const labels = pageOf(20);
    await push({ labels });
    await pg.query("update common_data.node_watermarks_labels set updated_at = $1", [
      timeOf(labels[4]!),
    ]);
    expect((await push({ labels })).seen.rows).toEqual([1]);
    expect(await marks()).toEqual({ laptop: timeOf(labels.at(-1)!) });
  });

  it("[SYNC-721] reaches every device after a stop ahead of any transaction", async () => {
    for (let k = 1; ; k += 1) {
      const w = await world();
      const id = await addPhoto(w.laptop, "p");
      await settle(w);
      const steps = async (names: string[]) => {
        for (const name of names) await addAlbums(w.laptop, id, [name]);
      };
      await steps(["a", "b", "c"]);
      await addPhoto(w.laptop, "q");
      await steps(["d", "e"]);
      if (!(await pushInterrupted(w, k, INTERRUPTIONS["the cloud stops"]))) {
        // The labels and the photo between them share one transaction.
        expect(k).toBe(2);
        break;
      }
      await w.phone.engine.sync();
      const labelled = ["p album=a", "p album=b", "p album=c", "p width=640"];
      expect(await visible(w.phone.db), "phone after the stop").toEqual(["p width=640"]);
      await settle(w);
      await allShow(
        w,
        ["p album=d", "p album=e", "q width=640", ...labelled].sort(),
        `after a stop ahead of ${k}`,
      );
    }
  });

  it("[SYNC-677] lacks only the labels that the database refuses, wherever they stand", async () => {
    const tenPlaces = Array.from({ length: 10 }, (_, i) => i * 100 + 99);
    for (const refused of [[0], [500], [PAGE - 1], tenPlaces]) {
      await dropAllUserSchemas(pg);
      await createCloudSchema(pg);
      const labels = pageOf(PAGE, undefined, (i) =>
        refused.includes(i) ? `v${i}\u0000` : `v${i}`,
      );
      const { begun, error, applied } = await push({ labels });
      expect(begun).toBe(2);
      expect(error?.message).toMatch(/invalid byte sequence/);
      const stored = labels.filter((_, i) => !refused.includes(i));
      expect(await held()).toEqual(heldAfter(stored));
      expect(applied).toHaveLength(stored.length);
      expect(await marks()).toEqual({ laptop: timeOf(stored.at(-1)!) });
    }
  });

  it("lacks only a label that is too long for its index, and names the same error", async () => {
    const tooLong = "x".repeat(2_000);
    for (const at of [0, 500, PAGE - 1]) {
      await dropAllUserSchemas(pg);
      await createCloudSchema(pg);
      const labels = pageOf(PAGE, undefined, (i) => (i === at ? tooLong : `v${i}`));
      const alone = await push({ labels: [labels[at]!] });
      expect(alone.error?.message).toBe("key size too large");
      expect((await held()).size).toBe(0);

      const { begun, error, applied } = await push({ labels });
      expect(begun).toBe(2);
      expect(error).toEqual(alone.error);
      const stored = labels.filter((_, i) => i !== at);
      expect(await held()).toEqual(heldAfter(stored));
      expect(applied).toHaveLength(PAGE - 1);
      expect(await marks()).toEqual({ laptop: timeOf(stored.at(-1)!) });
    }
  });

  it("keeps the changes of two writers in one push apart", async () => {
    const laptop = clockOf("laptop");
    const phone = clockOf("phone");
    const labels = Array.from({ length: 10 }, (_, i) =>
      labelAt((i % 2 === 0 ? laptop : phone).now(), `v${i}`),
    );
    let begun = 0;
    const { seen, error } = await push({ labels }, async () => {
      // The second writer's transaction fails, and the first one's is stored.
      if ((begun += 1) === 2) throw failure("08006", "connection lost");
    });
    expect(error?.message).toBe("connection lost");
    expect(seen.rows).toHaveLength(1);
    expect(await marks()).toEqual({ laptop: timeOf(labels[8]!) });
    expect((await push({ labels })).seen.rows).toHaveLength(2);
    expect(await marks()).toEqual({ laptop: timeOf(labels[8]!), phone: timeOf(labels[9]!) });
    expect(await held()).toEqual(heldAfter(labels));
  });

  it("stores the rest of a change that started in the page before", async () => {
    const clock = clockOf("laptop");
    const at = clock.now();
    const start = labelAt(at, "start");
    const rest = [labelAt(at, "rest"), ...pageOf(5, clock)];
    await push({ labels: [start] });
    expect((await push({ labels: rest })).seen.rows).toHaveLength(1);
    expect(await held()).toEqual(heldAfter([start, ...rest]));
    expect(await marks()).toEqual({ laptop: timeOf(rest.at(-1)!) });
  });

  it("keeps the later time of a label that the page holds twice", async () => {
    const clock = clockOf("laptop");
    const older = labelAt(clock.now(), "twice");
    const between = pageOf(3, clock);
    const newer = { ...labelAt(clock.now(), "twice"), deletedAt: clock.now() };
    const last = labelAt(clock.now(), "last");
    // The request names the newer one first.
    const { begun, error } = await push({ labels: [newer, last, older, ...between] });
    expect([begun, error]).toEqual([1, null]);
    expect(await held()).toEqual(heldAfter([...between, newer, last]));
    expect(await marks()).toEqual({ laptop: timeOf(last) });
  });

  it("fits one transaction also when each label raises the mark of another type", async () => {
    const clock = clockOf("laptop");
    const labels = Array.from({ length: 3_000 }, (_, i) =>
      labelAt(clock.now(), `v${i}`, `type/${i}`),
    );
    const { seen, error } = await push({ labels });
    expect(error).toBeNull();
    expect(seen.rows).toEqual([2_500, 2_500, 1_000]);
    expect((await held()).size).toBe(3_000);
  });

  describe("whose shared transaction fails", () => {
    /** Fails each transaction that names one of the `busy` labels among more than `alone` ones. */
    const failing = (busy: string[], code: string, alone = 1, message = "refused") => {
      let tries = 0;
      const original = AuroraDsqlDatabaseAdapter.prototype.batch;
      vi.spyOn(AuroraDsqlDatabaseAdapter.prototype, "batch").mockImplementation(async function (
        this: AuroraDsqlDatabaseAdapter,
        operations,
        options,
      ) {
        tries += 1;
        const labels = operations.flatMap((o) => (o.type === "putLabels" ? o.labels : []));
        if (labels.length > alone && labels.some((l) => busy.includes(l.value))) {
          throw failure(code, message);
        }
        return original.call(this, operations, options);
      });
      return () => tries;
    };

    // `batch` gives up on a conflict after 775 ms of waits, so the failed
    // transactions decide how long the push takes.
    it.each([
      [1, 1 + 31 + 1 + 32],
      [10, 1 + 22 + 10 + 320],
    ])("ends when %i labels conflict in each longer transaction", async (count, expected) => {
      const busy = Array.from({ length: count }, (_, i) => `v${i * 100 + 50}`);
      const labels = pageOf(PAGE);
      const tries = failing(busy, "OC000");
      const { error, applied } = await push({ labels });
      expect(error).toBeNull();
      expect(tries()).toBe(expected);
      // The failed transactions stored nothing, so each label is named once.
      expect(applied.map((l) => l.value)).toEqual(labels.map((l) => l.value));
      expect(await held()).toEqual(heldAfter(labels));
      expect(await marks()).toEqual({ laptop: timeOf(labels.at(-1)!) });
    });

    it.each([
      ["OC000", "change conflicts with another transaction"],
      ["40001", "change conflicts with another transaction"],
      ["54000", "transaction row limit exceeded"],
      ["54000", "transaction size limit 10mb exceeded"],
    ])(
      "stores every change before one that always fails with %s, %s, and none after it",
      async (code, message) => {
        const labels = pageOf(PAGE);
        const tries = failing(["v500"], code, 0, message);
        expect((await push({ labels })).error?.message).toBe(message);
        expect(tries()).toBe(1 + 16 + 21);
        expect(await held()).toEqual(heldAfter(labels.slice(0, 500)));
        expect(await marks()).toEqual({ laptop: timeOf(labels[499]!) });
      },
    );

    // No rule limits the length of an app's ID, so 1,000 labels can fill 10 MB.
    describe("because of its bytes", () => {
      const inLongApp = (labels: RecordLabel[]) =>
        labels.map((l) => ({ ...l, appId: "a".repeat(900) }));
      /** `count` labels of one step, too many bytes for one transaction. */
      const largeStep = (at: HLCTimestamp, count = 1_200) =>
        inLongApp(Array.from({ length: count }, (_, i) => labelAt(at, `large${i}`)));
      /** Fails when a mark covers the step while the cloud holds only a part of it. */
      const neverHalf = (step: RecordLabel[]) => async () => {
        const mark = (await marks())["laptop"] ?? "";
        if (mark < timeOf(step[0]!)) return;
        const values = await held();
        expect(step.filter((l) => !values.has(l.value))).toEqual([]);
      };

      it("goes in groups of 32 after the refusal at the commit", async () => {
        const labels = inLongApp(pageOf(PAGE));
        const { begun, seen, error, applied } = await push({ labels });
        expect(error).toBeNull();
        expect([seen.tooLarge, begun]).toEqual([1, 1 + 32]);
        expect(applied).toHaveLength(PAGE);
        expect(await held()).toEqual(heldAfter(labels));
        expect(await marks()).toEqual({ laptop: timeOf(labels.at(-1)!) });
      });

      it("stores a step that is too large itself in parts, among 1,000 others", async () => {
        const clock = clockOf("laptop");
        const before = pageOf(500, clock);
        const step = largeStep(clock.now());
        const after = pageOf(500, clock, (i) => `after${i}`);
        const labels = [...before, ...step, ...after];
        const { begun, seen, error, applied } = await push({ labels }, neverHalf(step));
        expect(error).toBeNull();
        // The step joins the 50 labels after it, then 31 of them, and then goes
        // alone, in two halves.
        expect(seen.tooLarge).toBe(3);
        expect(begun).toBe(1 + 1 + (1 + (1 + 2) + 31 + 1) + 1);
        expect(applied).toHaveLength(labels.length);
        expect(await held()).toEqual(heldAfter(labels));
        expect(await marks()).toEqual({ laptop: timeOf(after.at(-1)!) });
      });

      // Without its refused labels, the group holds the labels of one time only.
      it("stores a too large step in parts when the database refuses all labels ahead of it", async () => {
        const clock = clockOf("laptop");
        const refused = pageOf(3, clock, (i) => `v${i}\u0000`);
        const step = largeStep(clock.now());
        const { begun, seen, error } = await push(
          { labels: [...refused, ...step] },
          neverHalf(step),
        );
        expect(error?.message).toMatch(/invalid byte sequence/);
        expect([seen.tooLarge, begun]).toEqual([1, 1 + 1 + 2]);
        expect(await held()).toEqual(heldAfter(step));
        expect(await marks()).toEqual({ laptop: timeOf(step[0]!) });
      });
    });

    it.each([
      ["08006", "connection lost"],
      ["57014", "statement timeout"],
      ["42501", "permission denied"],
      // Limits of one value or one row, on labels of ordinary length.
      ["54000", "key size too large"],
      ["54000", "maximum row size exceeded"],
      ["54000", "maximum column size exceeded"],
      ["54000", "datatype limit greater than 1048576 bytes not supported for text"],
      ["", "unknown"],
    ])(
      "fails at once with %j, %s, which a smaller transaction does not cure",
      async (code, message) => {
        const tries = failing(["v500"], code, 1, message);
        expect((await push({ labels: pageOf(PAGE) })).error?.message).toBe(message);
        expect(tries()).toBe(1);
        expect((await held()).size).toBe(0);
      },
    );
  });

  // Aurora DSQL lets the first commit win. The other device's request commits
  // while this one is in its transaction, which then fails and starts again.
  it("[SYNC-722] ends beside a device that writes the same labels meanwhile", async () => {
    // After six conflicts the page goes in runs of 32.
    for (const [conflicts, transactions] of [
      [1, 2],
      [6, 6 + 32],
    ] as const) {
      await dropAllUserSchemas(pg);
      await createCloudSchema(pg);
      await push({ labels: pageOf(PAGE) });
      const newer = pageOf(PAGE);
      const phone = clockOf("phone");
      let written = 0;
      let others: RecordLabel[] = [];
      const laptop = await push({ labels: newer }, async () => {
        if (written === conflicts) return;
        written += 1;
        others = pageOf(100, phone);
        const other = await push({ labels: others });
        expect([other.begun, other.error]).toEqual([1, null]);
        throw failure("OC000", "change conflicts with another transaction");
      });
      expect(laptop.error).toBeNull();
      expect(laptop.begun).toBe(transactions);
      expect(await held()).toEqual(heldAfter([...newer, ...others]));
      expect(await marks()).toEqual({
        laptop: timeOf(newer.at(-1)!),
        phone: timeOf(others.at(-1)!),
      });
    }
  });
});

// The cloud stores up to 250 neighbouring photos of one writer in one transaction.
// A photo and its metadata still arrive together, whichever way the page goes.
describe("a page of photos with their metadata", () => {
  const PAGE = 1_000;
  type Sent = DataRecord & { metadata?: Record<string, unknown> };

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await dropAllUserSchemas(pg);
    await createCloudSchema(pg);
    return () => vi.restoreAllMocks();
  });

  const sent = (clock: HLCClock, name: string, extra: object = {}, metadata: object = {}): Sent => {
    const record = photo(clock, name, extra);
    return { ...record, metadata: { recordId: record.id, width: 640, ...metadata } };
  };
  const pageOf = (
    count: number,
    clock = clockOf("laptop"),
    metadataOf: (i: number) => object = () => ({}),
  ) => Array.from({ length: count }, (_, i) => sent(clock, `p${i}`, {}, metadataOf(i)));
  /** The same photos after a later change of each. */
  const changed = (records: Sent[], clock: HLCClock, name: string): Sent[] =>
    records.map((r) => ({
      ...r,
      originalFilename: name,
      updatedAt: clock.now(),
      version: r.version + 1,
    }));

  interface Row {
    id: string;
    name: string;
    at: string;
    width: number | null;
    deleted: boolean;
  }
  async function held(): Promise<Row[]> {
    const { rows } = await pg.query<Row>(
      `select r.id, r.original_filename as name, r.updated_at as at, m.width,
              r.deleted_at is not null as deleted
         from common_data.records r
         left join common_data.record_image_metadata m on m.record_id = r.id
        order by r.updated_at`,
    );
    return rows;
  }
  const rowOf = (r: Sent, width: number | null = 640): Row => ({
    id: r.id,
    name: r.originalFilename!,
    at: serializeHLC(r.updatedAt),
    width,
    deleted: r.deletedAt !== null,
  });
  /** The time of each writer's mark, the highest over the types. */
  async function marks(): Promise<Record<string, string>> {
    const { rows } = await pg.query<{ node_id: string; at: string }>(
      "select node_id, max(updated_at) as at from common_data.node_watermarks_records group by node_id",
    );
    return Object.fromEntries(rows.map((m) => [m.node_id, m.at]));
  }
  const timeOf = (r: Sent) => serializeHLC(r.updatedAt);
  /** Fails when a mark covers a photo that the cloud lacks, or lacks the metadata of. */
  async function coversOnlyWhole(records: Sent[], refused: Sent[] = []) {
    const mark = await marks();
    const rows = new Map((await held()).map((r) => [r.id, r]));
    const below = records.filter((r) => timeOf(r) <= (mark[r.updatedAt.nodeId] ?? ""));
    const broken = below.filter((r) => {
      const row = rows.get(r.id);
      return !row || (row.width === null && !refused.includes(r));
    });
    expect(broken.map((r) => r.originalFilename)).toEqual([]);
    return below.length;
  }

  it("[SYNC-724] takes four transactions for 1,000 new photos", async () => {
    const records = pageOf(PAGE);
    const { begun, seen, error, appliedRecords } = await push({ records });
    expect(error).toBeNull();
    expect(begun).toBe(4);
    expect(seen.statements.length).toBeLessThan(40);
    expect(await held()).toEqual(records.map((r) => rowOf(r)));
    expect(await marks()).toEqual({ laptop: timeOf(records.at(-1)!) });
    expect(appliedRecords.map((r) => r.id)).toEqual(records.map((r) => r.id));
  });

  it("[SYNC-725] takes four transactions for 1,000 photos that the cloud holds, and changes none", async () => {
    const records = pageOf(PAGE);
    await push({ records });
    const before = await held();
    const { begun, seen, error, appliedRecords } = await push({ records });
    expect(error).toBeNull();
    expect(begun).toBe(4);
    expect(seen.statements.length).toBeLessThan(40);
    expect(await held()).toEqual(before);
    expect(appliedRecords).toEqual([]);
  });

  // Each changed photo keeps a statement of its own, which compares it with the
  // cloud's copy. Their metadata shares one for each group.
  it("writes the metadata of 1,000 changed photos in one statement for each group", async () => {
    const clock = clockOf("laptop");
    const records = pageOf(PAGE, clock);
    await push({ records });
    const later = changed(records, clock, "later").map((r) => ({
      ...r,
      metadata: { recordId: r.id, width: 800 },
    }));
    const { begun, seen, error } = await push({ records: later });
    expect([begun, error]).toEqual([4, null]);
    expect(seen.statements.filter((text) => /^insert.*_metadata"/.test(text))).toHaveLength(4);
    expect(await held()).toEqual(later.map((r) => rowOf(r, 800)));
  });

  it("raises the mark of every type over photos that the cloud holds already", async () => {
    const clock = clockOf("laptop");
    const types = ["image/jpeg", "image/png"];
    const records = Array.from({ length: 20 }, (_, i) =>
      sent(clock, `p${i}`, { type: types[i % 2], mimeType: types[i % 2] }),
    );
    await push({ records });
    const read = async () =>
      (
        await pg.query(
          "select type, updated_at from common_data.node_watermarks_records order by type",
        )
      ).rows;
    const high = await read();
    expect(high).toHaveLength(2);
    await pg.query("update common_data.node_watermarks_records set updated_at = $1", [
      timeOf(records[4]!),
    ]);
    expect((await push({ records })).begun).toBe(1);
    expect(await read()).toEqual(high);
  });

  it("adds the columns that the cloud lacks to photos it holds", async () => {
    const records = pageOf(40);
    await push({ records });
    const more = records.map((r) => ({ ...r, metadata: { recordId: r.id, height: 480 } }));
    expect((await push({ records: more })).begun).toBe(1);
    const { rows } = await pg.query(
      "select distinct width, height from common_data.record_image_metadata",
    );
    expect(rows).toEqual([{ width: 640, height: 480 }]);
  });

  it("keeps the columns of each photo when the photos name different ones", async () => {
    const metadataOf = (i: number) =>
      [{ width: i, iso: 100 }, { width: i, camera_make: `make${i}` }, { width: i }][i % 3]!;
    const records = pageOf(30, undefined, metadataOf);
    const { begun, seen } = await push({ records });
    expect(begun).toBe(1);
    expect(seen.statements.filter((text) => /^insert.*_metadata"/.test(text))).toHaveLength(3);
    const { rows } = await pg.query<Record<string, unknown>>(
      "select record_id, width, iso, camera_make from common_data.record_image_metadata",
    );
    const byId = new Map(rows.map((r) => [r["record_id"], r]));
    records.forEach((r, i) => {
      const { iso = null, camera_make = null } = metadataOf(i) as Record<string, unknown>;
      expect(byId.get(r.id)).toEqual({ record_id: r.id, width: i, iso, camera_make });
    });
  });

  it("[SYNC-726] reaches every device whole, whatever comes ahead of any transaction", async () => {
    for (const [what, action] of Object.entries(INTERRUPTIONS)) {
      for (let k = 1; ; k += 1) {
        const w = await world();
        const old = await addPhoto(w.laptop, "old");
        await settle(w);
        const names = Array.from({ length: 6 }, (_, i) => `p${i}`);
        for (const name of names.slice(0, 3)) await addPhoto(w.laptop, name, ["a", "b"]);
        // A deletion ends the shared transaction.
        await deletePhoto(w.laptop, old);
        for (const name of names.slice(3)) await addPhoto(w.laptop, name, ["a"]);
        const when = `${what}, ahead of ${k}`;
        const interrupted = await pushInterrupted(w, k, action);
        await w.phone.engine.sync();
        const shown = await visible(w.phone.db);
        expect(
          shown.filter((line) => line.endsWith("width=none")),
          when,
        ).toEqual([]);
        if (!interrupted) {
          expect(k).toBe(4);
          break;
        }
        await settle(w);
        await allShow(
          w,
          names
            .flatMap((name, i) => [
              `${name} width=640`,
              `${name} album=a`,
              ...(i < 3 ? [`${name} album=b`] : []),
            ])
            .sort(),
          when,
        );
      }
    }
  }, 60_000);

  // One refused value divides the page down to single photos, so this passes
  // every size that a group can have.
  it("covers no missing photo with a mark after a stop ahead of any transaction", async () => {
    let whole = 0;
    for (let k = 1; whole < 300; k += 1) {
      await dropAllUserSchemas(pg);
      await createCloudSchema(pg);
      const records = pageOf(300, undefined, (i) => (i === 40 ? { iso: 12.5 } : {}));
      let begun = 0;
      await push({ records }, async () => {
        await coversOnlyWhole(records, [records[40]!]);
        if ((begun += 1) >= k) throw new Stopped();
      });
      whole = await coversOnlyWhole(records, [records[40]!]);
      await push({ records });
      expect(await held(), `after a stop ahead of ${k}`).toEqual(
        records.map((r, i) => rowOf(r, i === 40 ? null : 640)),
      );
    }
  }, 120_000);

  it("[SYNC-727] lacks only the metadata that the database refuses", async () => {
    for (const metadata of [{ camera_make: "a\u0000b" }, { iso: 12.5 }]) {
      await dropAllUserSchemas(pg);
      await createCloudSchema(pg);
      const records = pageOf(PAGE, undefined, (i) => (i === 500 ? metadata : {}));
      const { begun, error, appliedRecords } = await push({ records });
      expect(error).not.toBeNull();
      // The third group fails, then one of its eight parts, and then one photo of 32.
      expect(begun).toBe(3 + (1 + 7) + (32 + 1) + 1);
      expect(await held()).toEqual(records.map((r, i) => rowOf(r, i === 500 ? null : 640)));
      expect(await marks()).toEqual({ laptop: timeOf(records.at(-1)!) });
      expect(appliedRecords).toHaveLength(PAGE);
    }
  });

  it.each([0, 124, 249])(
    "leaves out only a metadata text above 1 MiB, of photo %i among 250",
    async (place) => {
      const long = { camera_make: "x".repeat(1024 ** 2 + 1) };
      const records = pageOf(250, undefined, (i) => (i === place ? long : { camera_make: "x" }));
      const { begun, error, appliedRecords } = await push({ records });
      expect(error).toMatchObject({
        code: "54000",
        message: "datatype limit greater than 1048576 bytes not supported for text",
      });
      // The group, its eight parts, the photos of one part, and one without its metadata.
      expect(begun).toBe(1 + 8 + (place === 249 ? 250 % 32 : 32) + 1);
      expect(await held()).toEqual(records.map((r, i) => rowOf(r, i === place ? null : 640)));
      expect(await marks()).toEqual({ laptop: timeOf(records.at(-1)!) });
      expect(appliedRecords).toHaveLength(250);
    },
  );

  it("reports the error that the first refused photo gets alone", async () => {
    const records = pageOf(250, undefined, (i) => ({
      iso: i === 10 ? 12.5 : 100,
      camera_make: i === 200 ? "x".repeat(1024 ** 2 + 1) : "x",
    }));
    const { error } = await push({ records });
    const refused = [records[10], records[200]];
    expect(await held()).toEqual(records.map((r) => rowOf(r, refused.includes(r) ? null : 640)));
    await dropAllUserSchemas(pg);
    await createCloudSchema(pg);
    const alone = await push({ records: [records[10]!] });
    expect(error?.message).toMatch(/invalid input syntax/);
    expect(error?.message).toBe(alone.error?.message);
  });

  it("[SYNC-728] keeps one preview for each photo when two computers made them", async () => {
    const w = await world();
    const parents: StarkeepId[] = [];
    for (let i = 0; i < 40; i += 1) parents.push(await addPhoto(w.laptop, `p${i}`));
    await settle(w);
    for (const [side, name] of [
      [w.phone, "first"],
      [w.laptop, "second"],
    ] as const) {
      for (const parentId of parents) {
        await side.db.put(
          photo(side.clock, name, { parentId, standInRole: "canonical", fidelity: 100 }),
        );
      }
    }
    await w.phone.engine.sync();
    const seen = (w.laptop.cloud.seen = watch());
    await w.laptop.engine.exchange();
    expect(seen.rows).toHaveLength(1);
    // The deleted metadata of each lost preview comes behind all previews.
    expect(
      seen.statements.filter((text) => /^insert into "common_data"."records"/.test(text)),
    ).toHaveLength(1);
    await settle(w);
    const shown = [
      ...parents.map((_, i) => `p${i} width=640`),
      ...parents.map(() => "first width=none"),
    ];
    await allShow(w, shown.sort());
  });

  it("stores one of two previews for one slot that arrive next to each other", async () => {
    const clock = clockOf("laptop");
    const parent = sent(clock, "p");
    const standIn = { parentId: parent.id, standInRole: "canonical", fidelity: 100 };
    const records = [
      parent,
      sent(clock, "first", standIn),
      sent(clock, "second", standIn),
      sent(clock, "later"),
    ];
    const { error } = await push({ records });
    expect(error).toBeNull();
    const live = (await held()).filter((r) => !r.deleted).map((r) => r.name);
    expect(live).toEqual(["p", "first", "later"]);
    expect((await held()).filter((r) => r.deleted).map((r) => r.name)).toEqual(["second"]);
  });

  it("takes a preview for the slot that a deletion ahead of it frees", async () => {
    const clock = clockOf("laptop");
    const parent = sent(clock, "p");
    const standIn = { parentId: parent.id, standInRole: "canonical", fidelity: 100 };
    const old = sent(clock, "old", standIn);
    await push({ records: [parent, old] });
    const at = clock.now();
    const deleted = { ...old, deletedAt: at, updatedAt: at, version: old.version + 1 };
    const records = [sent(clock, "q"), deleted, sent(clock, "new", standIn)];
    records[1] = { ...deleted, metadata: undefined };
    expect((await push({ records })).error).toBeNull();
    expect((await held()).filter((r) => !r.deleted).map((r) => r.name)).toEqual(["p", "q", "new"]);
  });

  // The other writer's change lands between the read and the write of the page.
  it("keeps a photo that another device changed meanwhile, and stores the others", async () => {
    const laptop = clockOf("laptop");
    const records = pageOf(100, laptop);
    await push({ records });
    const mine = changed(records, laptop, "laptop");
    const [theirs] = changed([records[50]!], clockOf("phone"), "phone");
    let once = false;
    const { begun, error, appliedRecords } = await push({ records: mine }, async () => {
      if (once) return;
      once = true;
      expect((await push({ records: [theirs!] })).error).toBeNull();
    });
    expect(error).toBeNull();
    // The whole page fails once, and its four parts read again.
    expect(begun).toBe(1 + 4);
    const names = (await held()).map((r) => r.name);
    expect(names.filter((n) => n === "laptop")).toHaveLength(99);
    expect((await held()).find((r) => r.id === theirs!.id)).toEqual(rowOf(theirs!));
    expect(appliedRecords).toHaveLength(99);
    expect(await marks()).toEqual({ laptop: timeOf(mine.at(-1)!), phone: timeOf(theirs!) });
  });

  // A photo's ID comes from its file, so two devices can add the same photo.
  it("keeps the later version of a photo that another device adds meanwhile", async () => {
    const records = pageOf(100);
    const [theirs] = changed([records[50]!], clockOf("phone"), "phone");
    let once = false;
    const { begun, error } = await push({ records }, async () => {
      if (once) return;
      once = true;
      expect((await push({ records: [theirs!] })).error).toBeNull();
    });
    expect([begun, error]).toEqual([1 + 4, null]);
    const others = records.filter((r) => r.id !== theirs!.id);
    expect(await held()).toEqual([...others, theirs!].map((r) => rowOf(r)));
  });

  it("stores every photo when the transaction conflicts for longer than the store repeats it", async () => {
    const records = pageOf(100);
    let conflicts = 0;
    const { begun, error } = await push({ records }, async () => {
      if ((conflicts += 1) <= 6)
        throw failure("OC000", "change conflicts with another transaction");
    });
    expect(error).toBeNull();
    expect(begun).toBe(6 + 4);
    expect(await held()).toEqual(records.map((r) => rowOf(r)));
  });

  // A repeat of each photo would run into the time limit of the cloud's function.
  it.each([
    ["08006", "connection lost"],
    ["", "Connection terminated unexpectedly"],
    ["ETIMEDOUT", "read ETIMEDOUT"],
    ["57014", "canceling statement due to statement timeout"],
    ["57P01", "terminating connection due to administrator command"],
    ["53300", "too many connections"],
  ])("fails at once with %j, %s, behind the photos already stored", async (code, message) => {
    const records = pageOf(PAGE);
    const original = AuroraDsqlDatabaseAdapter.prototype.batch;
    let tries = 0;
    vi.spyOn(AuroraDsqlDatabaseAdapter.prototype, "batch").mockImplementation(async function (
      this: AuroraDsqlDatabaseAdapter,
      operations,
      options,
    ) {
      if ((tries += 1) > 1) throw failure(code, message);
      return original.call(this, operations, options);
    });
    expect((await push({ records })).error?.message).toBe(message);
    expect(tries).toBe(2);
    expect(await held()).toEqual(records.slice(0, 250).map((r) => rowOf(r)));
    expect(await marks()).toEqual({ laptop: timeOf(records[249]!) });
  });

  // The cloud lacks the grant or the table for one kind of file, for example, or a
  // column that the photo leaves empty needs a value.
  it.each([
    ["42501", "permission denied"],
    ["23502", "null value in column violates not-null constraint"],
  ])(
    "stores the photos ahead of one that the database refuses with %s, %s",
    async (code, message) => {
      const records = pageOf(100);
      const original = AuroraDsqlDatabaseAdapter.prototype.batch;
      vi.spyOn(AuroraDsqlDatabaseAdapter.prototype, "batch").mockImplementation(async function (
        this: AuroraDsqlDatabaseAdapter,
        operations,
        options,
      ) {
        if (operations.some((o) => o.type === "putSnapshot" && o.record.id === records[60]!.id)) {
          throw failure(code, message);
        }
        return original.call(this, operations, options);
      });
      expect((await push({ records })).error?.message).toBe(message);
      expect(await held()).toEqual(records.slice(0, 60).map((r) => rowOf(r)));
      expect(await marks()).toEqual({ laptop: timeOf(records[59]!) });
    },
  );

  // A photo's ID comes from its file, and older versions used other IDs. The index
  // of names and contents refuses the second record at every push.
  it("stores the photos ahead of a copy of the same file under another ID", async () => {
    const clock = clockOf("laptop");
    const records = pageOf(50, clock);
    const id = generateId();
    const copy = { ...sent(clock, "p10"), id, metadata: { recordId: id, width: 640 } };
    const { error } = await push({ records: [...records, copy, sent(clock, "later")] });
    expect(error?.message).toMatch(/unique constraint/);
    expect(await held()).toEqual(records.map((r) => rowOf(r)));
    expect(await marks()).toEqual({ laptop: timeOf(records.at(-1)!) });
  });

  it("goes in smaller groups when large metadata fills the transaction", async () => {
    const records = pageOf(100, undefined, () => ({ camera_make: "m".repeat(12_000) }));
    const { begun, seen, error } = await push({ records });
    expect(error).toBeNull();
    expect([seen.tooLarge, begun]).toEqual([1, 1 + 4]);
    expect(await held()).toEqual(records.map((r) => rowOf(r)));
  });

  it("keeps the later version of a photo that the page holds twice", async () => {
    const clock = clockOf("laptop");
    const records = pageOf(5, clock);
    const [later] = changed([records[2]!], clock, "later");
    const last = sent(clock, "last");
    const { begun, error } = await push({ records: [...records, later!, last] });
    // The later version starts a new group, so no group fails.
    expect([begun, error]).toEqual([2, null]);
    const stored = [records[0]!, records[1]!, records[3]!, records[4]!, later!, last];
    expect(await held()).toEqual(stored.map((r) => rowOf(r)));
  });

  it("keeps the photos of two writers in one push apart", async () => {
    const [laptop, phone] = [pageOf(10), pageOf(10, clockOf("phone"))];
    const theirs = phone.map((r, i) => ({ ...r, originalFilename: `phone${i}` }));
    let begun = 0;
    const { error } = await push({ records: [...laptop, ...theirs] }, async () => {
      if ((begun += 1) >= 2) throw failure("08006", "connection lost");
    });
    expect(error?.message).toBe("connection lost");
    expect(begun).toBe(1 + 1);
    expect(await marks()).toEqual({ laptop: timeOf(laptop.at(-1)!) });
    expect(await held()).toEqual(laptop.map((r) => rowOf(r)));
  });

  it("restores photos together with their metadata", async () => {
    const w = await world();
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await addPhoto(w.laptop, `p${i}`));
    await settle(w);
    for (const id of ids) await deletePhoto(w.laptop, id);
    await settle(w);
    for (const id of ids) await restorePhoto(w.laptop, id);
    const seen = (w.laptop.cloud.seen = watch());
    await w.laptop.engine.exchange();
    expect(seen.rows).toHaveLength(1);
    // Each photo has two statements of its own, and the metadata shares one.
    expect(seen.statements.filter((text) => /^insert.*_metadata"/.test(text))).toHaveLength(1);
    await settle(w);
    await allShow(
      w,
      ids.map((_, i) => `p${i} width=640`),
    );
  });

  // The cloud's function ends after 30 seconds, here after a number of statements.
  // A repair starts over at each sync, so its page has to fit.
  it("[SYNC-729] brings back a lost photo behind 300 that the cloud holds, in one sync", async () => {
    const w = await world();
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 300; i += 1) ids.push(await addPhoto(w.laptop, `p${i}`));
    await settle(w);
    await pg.query("delete from common_data.records where id = $1", [ids[290]]);
    await w.laptop.engine.verify();
    const seen = (w.laptop.cloud.seen = watch());
    await w.laptop.engine.sync();
    expect((await held()).map((r) => r.id)).toContain(ids[290]);
    expect(seen.statements.length).toBeLessThan(60);
  }, 60_000);
});

// Every push of the change fails alike, and the later changes must still arrive.
describe("a change with a value that the database always refuses", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    return () => vi.restoreAllMocks();
  });

  it.each([
    ["a zero byte in a text", { camera_make: "a\u0000b" }],
    ["a fraction in a whole number", { iso: 12.5 }],
    ["a text above 1 MiB", { camera_make: "c".repeat(1024 ** 2 + 1) }],
    [
      "a row above 2 MiB",
      Object.fromEntries(
        ["camera_make", "camera_model", "lens_model"].map((c) => [c, "c".repeat(1024 ** 2)]),
      ),
    ],
  ])("stores a photo without its metadata, and the later one: %s", async (_, metadata) => {
    const w = await world();
    const bad = photo(w.laptop.clock, "bad");
    await w.laptop.db.put(bad);
    await w.laptop.db.putMetadata(bad.type, { recordId: bad.id, width: 640, ...metadata });
    await addPhoto(w.laptop, "later");
    await settle(w);
    const cloud = await visible(await cloudStore(watch()));
    expect(cloud).toEqual(["bad width=none", "later width=640"]);
    expect(await visible(w.phone.db)).toEqual(cloud);
  });

  it.each([
    [
      ["a", "b\u0000", "c"],
      ["p album=a", "p album=c", "p album=later", "p width=640"],
    ],
    [["b\u0000"], ["p album=later", "p width=640"]],
  ])(
    "[SYNC-677] stores the other labels of the step, and the later one: %j",
    async (albums, shows) => {
      const w = await world();
      const id = await addPhoto(w.laptop, "p");
      await settle(w);
      await addAlbums(w.laptop, id, albums);
      await addAlbums(w.laptop, id, ["later"]);
      await expect(w.laptop.engine.sync()).rejects.toThrow(/invalid byte sequence/);
      await w.phone.engine.sync();
      expect(await visible(await cloudStore(watch()))).toEqual(shows);
      expect(await visible(w.phone.db)).toEqual(shows);
    },
  );

  // The routes and the SDK take a key of 64 characters and a value of 128 bytes at most.
  it("stores the other labels of the step without two that are too long for an index", async () => {
    const w = await world();
    const id = await addPhoto(w.laptop, "p");
    await settle(w);
    const hlc = w.laptop.clock.now();
    const long = [
      label(id, "album", "b".repeat(2_000), hlc),
      label(id, "k".repeat(2_000), "", hlc),
    ];
    const others = ["a", "c"].map((value) => label(id, "album", value, hlc));
    await w.laptop.db.upsertLabels([...long, ...others]);
    await addAlbums(w.laptop, id, ["later"]);
    await expect(w.laptop.engine.sync()).rejects.toThrow("key size too large");
    await w.phone.engine.sync();
    const shows = ["p album=a", "p album=c", "p album=later", "p width=640"];
    expect(await visible(await cloudStore(watch()))).toEqual(shows);
    expect(await visible(w.phone.db)).toEqual(shows);
  });

  it.each([
    ["a zero byte in its name", "bad\u0000"],
    ["a name too long for an index", "b".repeat(1_100)],
  ])("stores nothing of a photo with %s, nor of a later change", async (_, name) => {
    const w = await world();
    const bad = photo(w.laptop.clock, name);
    await w.laptop.db.put(bad);
    await addPhoto(w.laptop, "later");
    await settle(w);
    expect(await visible(await cloudStore(watch()))).toEqual([]);
  });
});

describe("a request to the cloud that replaces and clears more labels than one transaction takes", () => {
  it.each([
    { limit: "3,000 rows", count: 1_600, length: 1 },
    { limit: "10 MB", count: 1_300, length: 128 },
  ])(
    "brings both halves to a phone that syncs in between: $limit",
    async ({ count, length }) => {
      const values = (name: string) =>
        Array.from({ length: count }, (_, i) => `${name}${i}`.padEnd(length, "-"));
      for (let k = 1; k <= 3; k += 1) {
        const w = await world();
        const id = await addPhoto(w.laptop, "p");
        const hlc = w.laptop.clock.now();
        await w.laptop.db.upsertLabels(values("x").map((value) => label(id, "mark", value, hlc)));
        await settle(w);
        let seen = 0;
        const cloud = await cloudStore(
          watch(async () => {
            if ((seen += 1) === k) await w.phone.engine.sync();
          }),
        );
        const of = { recordId: id, appId: "photos", recordType: "image/jpeg" };
        const replace = { ...of, key: "album", values: values("a") };
        const clear = { ...of, key: "mark" };
        // As long as a real name, because it counts in every row.
        const clock = clockOf(`cloud-2026/12/26/[$LATEST]${"2".repeat(32)}`);
        await replaceAndClearLabels(cloud, [replace], [clear], clock);
        expect(seen, "the whole request, then each half").toBe(3);
        await settle(w);
        const shown = values("a").map((value) => `p album=${value}`);
        await allShow(w, [...shown, "p width=640"].sort(), `after transaction ${k}`);
      }
    },
    60_000,
  );
});

/**
 * `db`, with `before` ahead of each of its writes. The computer's own sync runs
 * whenever the event loop lets it, so also between two writes of one request.
 */
function watchedStore(db: DatabaseAdapter, before: () => Promise<void>): DatabaseAdapter {
  const writes = /^(put|delete|batch|tombstone|restore|upsert|retract|replace)/;
  return new Proxy(db, {
    get(target, name) {
      const method = Reflect.get(target, name) as unknown;
      if (typeof method !== "function") return method;
      if (!writes.test(String(name))) return method.bind(target) as unknown;
      return async (...args: unknown[]) => {
        await before();
        return (method as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

describe("a change that a computer makes itself", () => {
  const sdkOf = ({ db, clock }: Side) =>
    createStarkeepSdk({
      userId: () => "member",
      databaseAdapter: db,
      objectStorageAdapter: new MockObjectStorageAdapter(),
      nodeId: "laptop",
      clock,
    });
  const oneBlob = { contentHash: "sha256:new", objectStorageKey: "", sizeBytes: 0 };
  const jpeg = { type: "image/jpeg", originAppId: "photos" };

  const OWN: Omit<Change, "statements">[] = [
    {
      name: "a deletion",
      setup: (s) => addPhoto(s, "p", ["a", "b"]),
      change: deletePhoto,
      shows: [],
    },
    {
      name: "a restore",
      setup: async (s) => {
        const id = await addPhoto(s, "p", ["a", "b"]);
        await deletePhoto(s, id);
        return id;
      },
      change: restorePhoto,
      shows: ["p album=a", "p album=b", "p width=640"],
    },
    {
      name: "a new photo with its width",
      setup: (s) => addPhoto(s, "first"),
      change: async (s) =>
        (await sdkOf(s)).data.putWithExistingBlob(
          { ...jpeg, originalFilename: "p", metadata: { width: 640 } },
          oneBlob,
        ),
      shows: ["first width=640", "p width=640"],
    },
    {
      name: "a width that an app adds to a photo",
      setup: async ({ db, clock }) => {
        const record = photo(clock, "p");
        await db.put(record);
        return record.id;
      },
      change: async (s, recordId) =>
        (await sdkOf(s)).data.putMetadata("image/jpeg", { recordId, width: 640 }),
      shows: ["p width=640"],
    },
    {
      name: "a request that replaces one label and clears another",
      setup: async (s) => {
        const id = await addPhoto(s, "p", ["a"]);
        await s.db.upsertLabels([label(id, "mark", "x", s.clock.now())]);
        return id;
      },
      change: async ({ db, clock }, id) => {
        const of = { recordId: id, appId: "photos", recordType: "image/jpeg" };
        const replace = { ...of, key: "album", values: ["b"] };
        await replaceAndClearLabels(db, [replace], [{ ...of, key: "mark" }], clock);
      },
      shows: ["p album=b", "p width=640"],
    },
  ];

  /** Make the change once for each write of the computer, with `action` ahead of it. */
  async function leavesWhole(name: string, stops: boolean) {
    const { setup, change, shows } = OWN.find((c) => c.name === name)!;
    for (let k = 1; ; k += 1) {
      const w = await world();
      const id = await setup(w.laptop);
      await settle(w);
      const before = await visible(w.laptop.db);
      let seen = 0;
      const db = watchedStore(w.laptop.db, async () => {
        if ((seen += 1) !== k) return;
        if (stops) throw new Stopped();
        await w.laptop.engine.sync();
      });
      await change({ db, clock: w.laptop.clock }, id).catch((error: unknown) => {
        if (!(error instanceof Stopped)) throw error;
      });
      if (seen < k) {
        expect(k, "writes were interrupted").toBeGreaterThan(1);
        return;
      }
      await settle(w);
      if (stops) {
        await allShow(w, before, `after a stop ahead of write ${k}`);
        await change(w.laptop, id);
        await settle(w);
      }
      await allShow(w, shows, `after write ${k}`);
    }
  }

  it("[SYNC-672] sends a restored photo with its labels when the computer syncs meanwhile", async () => {
    await leavesWhole("a restore", false);
  });
  it("[SYNC-673] sends both parts of a request that replaces one label and clears another", async () => {
    await leavesWhole("a request that replaces one label and clears another", false);
  });
  it("[SYNC-674] sends a new photo with its metadata when the computer syncs meanwhile", async () => {
    await leavesWhole("a new photo with its width", false);
  });
  it.each(OWN)("reaches the phone whole when the computer syncs in between: $name", async (c) => {
    await leavesWhole(c.name, false);
  });
  it.each(OWN)("leaves nothing behind when the computer stops in between: $name", async (c) => {
    await leavesWhole(c.name, true);
  });

  /** The route that a computer's server and a browser's offline copy answer. */
  async function deleteByRoute({ db, clock }: Side, id: StarkeepId) {
    const types = new Set(["image/jpeg"]);
    const request = { method: "DELETE", path: `data/records/${id}`, search: "" };
    const answer = await answerCommonRecordRoute(
      {
        appId: "photos",
        grants: () => ({ readableTypes: types, writableTypes: types }) as never,
        declaredLabelKeys: () => new Set(["album"]),
        database: db,
        records: adapterRecordStore(db, clock),
        clock,
        standards: () => ({}) as never,
        files: { has: async () => false, resolvePath: async () => null },
      },
      { ...request, readBody: async () => "" },
    );
    expect(answer).toMatchObject({ status: 200, body: { deleted: true } });
  }

  // The cloud refuses both changes in its own routes, because of its database.
  it.each<[string, Change["change"], Change["change"]]>([
    ["the server's routes and a browser's offline copy", deleteByRoute, restorePhoto],
    [
      "the SDK",
      async (s, id) => (await sdkOf(s)).data.delete(id),
      async (s, id) => (await sdkOf(s)).data.restore(id),
    ],
  ])(
    "[SYNC-719] deletes and restores a photo with 3,100 labels everywhere: %s",
    async (_name, remove, restore) => {
      const w = await world();
      const values = Array.from({ length: 3_100 }, (_, i) => `v${i}`);
      const id = await addPhoto(w.laptop, "p", values);
      const preview = photo(w.laptop.clock, "preview", { parentId: id });
      await w.laptop.db.put(preview);
      await addAlbums(w.laptop, preview.id, ["a"]);
      await settle(w);
      const own = ["p width=640", "preview album=a", "preview width=none"];
      const shown = [...values.map((v) => `p album=${v}`), ...own].sort();
      await allShow(w, shown, "with the photo");
      await remove(w.laptop, id);
      await settle(w);
      await allShow(w, [], "after the deletion");
      await restore(w.laptop, id);
      await settle(w);
      await allShow(w, shown, "after the restore");
    },
    60_000,
  );

  it("sends 7,000 labels of one call whole, also when the computer syncs in between", async () => {
    const w = await world();
    const ids: StarkeepId[] = [];
    for (let i = 0; i < 4; i += 1) ids.push(await addPhoto(w.laptop, `p${i}`));
    await settle(w);
    const db = watchedStore(w.laptop.db, async () => void (await w.laptop.engine.sync()));
    const { data } = await sdkOf({ db, clock: w.laptop.clock });
    const entries = Array.from({ length: 7_000 }, (_, i) => ({
      recordId: ids[i % 4]!,
      key: "album",
      value: `v${i}`,
    }));
    const live = async (of: DatabaseAdapter) =>
      (await of.queryLabelsSince({}, 20_000)).rows.filter((l) => !l.deletedAt).length;
    await data.setLabels("photos", entries);
    await settle(w);
    expect(await live(w.phone.db)).toBe(7_000);
    await data.retractLabels("photos", entries);
    await settle(w);
    expect(await live(w.phone.db)).toBe(0);
  }, 120_000);
});
