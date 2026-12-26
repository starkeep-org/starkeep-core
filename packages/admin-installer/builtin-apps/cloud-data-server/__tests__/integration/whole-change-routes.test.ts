/**
 * A change that a member makes in the cloud reaches the member's devices whole,
 * or not at all.
 *
 * Each case sends one request to the cloud's own routes, on one real Postgres
 * (PGlite). Ahead of each transaction of the request in turn, the phone syncs,
 * or the cloud stops. The phone and the desktop run the real sync engine over
 * the cloud's exchange route.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  serializeHLC,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { applyRecordDelete, planRecordDelete } from "@starkeep/common-data-api";
import { MockObjectStorageAdapter, type DatabaseAdapter } from "@starkeep/storage-adapter";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { createSyncEngine } from "@starkeep/sync-engine";
import { appCall, context, setCloudEnv, standInAws } from "../app-calls.js";
import { currentPlatformState } from "../platform-state-fixtures.js";
import { SYNC_HEADERS } from "../sync-headers.js";
import { installUserTokenFixture, mintTestUserToken } from "../user-token.js";
import {
  createAppNodeWatermarks,
  createCloudSchema,
} from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { PG_RAW_PARSERS } from "../../../../../storage-aurora-dsql/src/pg-timestamps.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";
import {
  MAX_ROWS,
  commitRefusal,
  tooManyRows,
} from "../../../../../storage-aurora-dsql/__tests__/transaction-limits.js";
import { SqliteDatabaseAdapter } from "../../../../../storage-sqlite/src/index.js";
import { nodeSqliteDriver } from "../../../../../storage-sqlite/src/node-entry.js";
import { createMemorySyncStateStore } from "../../../../../sync-engine/__tests__/sync-test-harness/memory-sync-state.js";

const DRIVE = "starkeep-drive";
// These names are as long as real ones, because they count towards the size of a transaction.
const MEMBER = "5b0c41f2-98a7-4f0e-a3f1-6f4f0d2c7b19";
const nodeName = (name: string) => `${name}-1c2e7d90-5a3b-4c6f-8e21-b7d40f9a6c35`;

type HandlerModule = typeof import("../../src/api-handler.js");
/** Two containers of the function, each with a writer id of its own. */
let containers: HandlerModule[];
/** The container that answers. */
let module: HandlerModule;
let pg: PGlite;
let token: string;

/** Runs ahead of each write transaction, and of each write outside of one. */
let beforeWrite: () => Promise<void> = async () => {};
/** The rows that each write transaction changed, its marks included. A refused one counts 0. */
let changedRows: number[] = [];

function cloudClient(): DatabaseClient {
  let inside = false;
  return {
    async query(text, values) {
      const writes = /^\s*(insert|update|delete)\b.*"?common_data"?\./is.test(text);
      const begins = /^\s*begin\b/i.test(text);
      if (begins || (writes && !inside)) {
        await beforeWrite();
        changedRows.push(0);
      }
      if (/^\s*commit\b/i.test(text)) {
        const refusal = await commitRefusal(pg);
        if (refusal) {
          changedRows[changedRows.length - 1] = 0;
          throw refusal;
        }
      }
      if (begins) inside = true;
      if (/^\s*(commit|rollback)\b/i.test(text)) inside = false;
      const result = await pg.query<Record<string, unknown>>(text, values as unknown[], {
        parsers: PG_RAW_PARSERS,
      });
      if (writes) {
        const total = (changedRows.pop() ?? 0) + (result.rows.length || (result.affectedRows ?? 0));
        changedRows.push(total);
        if (total > MAX_ROWS) {
          changedRows[changedRows.length - 1] = 0;
          throw tooManyRows();
        }
      }
      return { rows: result.rows };
    },
    async end() {},
  };
}

beforeAll(async () => {
  setCloudEnv();
  standInAws();
  for (const method of ["warn", "log", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  await installUserTokenFixture();
  token = await mintTestUserToken({ sub: MEMBER });
  pg = new PGlite();
  await pg.waitReady;
  containers = [await startContainer("1"), await startContainer("2")];
});

async function startContainer(name: string): Promise<HandlerModule> {
  vi.resetModules();
  process.env.AWS_LAMBDA_LOG_STREAM_NAME = `2026/12/25/[$LATEST]${name.repeat(32)}`;
  const container = await import("../../src/api-handler.js");
  // The setup file reaches the test's own copy of this module only.
  const state = await import("../../src/platform-state.js");
  state.__setPlatformStateReaderForTests(async () => currentPlatformState());
  container.__setDatabaseClientFactoryForTests({ createClient: async () => cloudClient() });
  return container;
}

afterAll(async () => {
  for (const container of containers ?? []) container.__setDatabaseClientFactoryForTests(null);
  await pg?.close();
});

beforeEach(async () => {
  module = containers[0]!;
  beforeWrite = async () => {};
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  await pg.exec(`
    INSERT INTO platform.access_grants (app_id, type_id, access, metadata_write)
      VALUES ('photos', 'image/jpeg', 'readwrite', true), ('viewer', 'image/jpeg', 'read', false), ('stranger', 'text/plain', 'readwrite', false);
    INSERT INTO platform.app_label_keys (app_id, key)
      VALUES ('photos', 'album'), ('photos', 'mark'), ('stranger', 'album');
    CREATE SCHEMA IF NOT EXISTS app_data;
    CREATE TABLE app_data.starkeep_drive___starkeep_byte_coverage (
      user_id text NOT NULL, node_id text NOT NULL, hlc text NOT NULL,
      PRIMARY KEY (user_id, node_id)
    );
  `);
  await createAppNodeWatermarks(pg, "app_data.starkeep_drive__");
});

async function call(method: string, path: string, body?: object, appId = "photos") {
  const event = appCall(appId, method, path, token, body);
  event.headers = { ...event.headers, ...SYNC_HEADERS };
  const res = await module.handler(event, context);
  return { status: res.statusCode, body: JSON.parse(res.body || "{}") as Record<string, unknown> };
}

async function device(nodeId: string) {
  const db = new SqliteDatabaseAdapter({ path: ":memory:", driver: nodeSqliteDriver });
  await db.init();
  const clock = createHLCClock({ nodeId, wallClockFunction: Date.now });
  const engine = createSyncEngine({
    localDatabaseAdapter: db,
    localObjectStorage: new MockObjectStorageAdapter(),
    remoteObjectStorage: new MockObjectStorageAdapter(),
    transport: {
      async exchange(request) {
        const answer = await call("POST", "/sync/exchange", request, DRIVE);
        if (answer.status !== 200) throw new Error(JSON.stringify(answer.body));
        return answer.body as never;
      },
    },
    clock,
    syncState: createMemorySyncStateStore(),
    syncCommonRecords: true,
    residency: { decide: async () => ({ decision: "decline", reason: "none" }) } as never,
  });
  return { db, clock, engine };
}
type Device = Awaited<ReturnType<typeof device>>;
type World = { phone: Device; desktop: Device };

async function settle({ phone, desktop }: World) {
  for (let i = 0; i < 2; i += 1) {
    await phone.engine.sync();
    await desktop.engine.sync();
  }
}

/** What a device shows: live photos with their capture time, and their live labels. */
async function shownBy(db: DatabaseAdapter): Promise<string[]> {
  const photos = (await db.querySince({}, 20_000)).rows.filter((r) => !r.deletedAt);
  const labels = (await db.queryLabelsSince({}, 20_000)).rows.filter((l) => !l.deletedAt);
  const facts = await db.getMetadataByIds(
    "image",
    photos.map((r) => r.id),
  );
  return [
    ...photos.map((r) => `photo ${String(facts.get(r.id)?.["captured_at"] ?? "undated")}`),
    ...labels.map((l) => `${l.key}=${l.value}`),
  ].sort();
}

/** The same, read from the cloud's tables. */
async function shownByCloud(): Promise<string[]> {
  const photos = await pg.query<{ captured_at: string | null }>(`
    select to_char(m.captured_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as captured_at
      from common_data.records r
      left join common_data.record_image_metadata m on m.record_id = r.id and m.deleted_at is null
      where r.deleted_at is null`);
  const labels = await pg.query<{ key: string; value: string }>(
    "select key, value from common_data.record_labels where deleted_at is null",
  );
  return [
    ...photos.rows.map((r) => `photo ${r.captured_at ?? "undated"}`),
    ...labels.rows.map((l) => `${l.key}=${l.value}`),
  ].sort();
}

const TAKEN = "2019-05-03T12:00:00.000Z";
const HASH = "c".repeat(64);
const addPhoto = (metadata?: object) =>
  call("POST", "/data/records", {
    type: "image/jpeg",
    contentHash: HASH,
    fileName: "p.jpg",
    sizeBytes: 3,
    ...(metadata ? { metadata } : {}),
  });
/** A dated photo with the labels "album" = "a" and "mark" = "x". */
async function labelledPhoto(): Promise<string> {
  const added = await addPhoto({ captured_at: TAKEN });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  const recordId = (added.body["record"] as { id: string }).id;
  const labelled = await call("POST", "/data/labels", {
    labels: [
      { recordId, key: "album", value: "a" },
      { recordId, key: "mark", value: "x" },
    ],
  });
  expect(labelled.status, JSON.stringify(labelled.body)).toBe(200);
  return recordId;
}

async function preview(parentId: string): Promise<string> {
  const added = await call("POST", "/data/records", {
    type: "image/jpeg",
    contentHash: "b".repeat(64),
    fileName: "preview.jpg",
    sizeBytes: 2,
    parentId,
  });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  return (added.body["record"] as { id: string }).id;
}
/** The same photo with a preview, which has the label "album" = "p". */
async function previewedPhoto(): Promise<string> {
  const id = await labelledPhoto();
  const labels = [{ recordId: await preview(id), key: "album", value: "p" }];
  expect((await call("POST", "/data/labels", { labels })).status).toBe(200);
  return id;
}

interface Request {
  setup: () => Promise<string>;
  send: (id: string) => ReturnType<typeof call>;
  before: string[];
  after: string[];
}
const SHOWN = ["album=a", "mark=x", `photo ${TAKEN}`];
const SHOWN_WITH_PREVIEW = ["album=a", "album=p", "mark=x", `photo ${TAKEN}`, "photo undated"];
const REQUESTS = {
  "the deletion of a photo with a preview": {
    setup: previewedPhoto,
    send: (id) => call("DELETE", `/data/records/${id}`),
    before: SHOWN_WITH_PREVIEW,
    after: [],
  },
  "the restore of a photo with a preview": {
    setup: async () => {
      const id = await previewedPhoto();
      expect((await call("DELETE", `/data/records/${id}`)).status).toBe(200);
      return id;
    },
    send: (id) => call("POST", `/data/records/${id}/restore`),
    before: [],
    after: SHOWN_WITH_PREVIEW,
  },
  "a new photo with its capture time": {
    setup: async () => "",
    send: () => addPhoto({ captured_at: TAKEN }),
    before: [],
    after: [`photo ${TAKEN}`],
  },
  "a capture time that an app adds to a photo": {
    setup: async () => ((await addPhoto()).body["record"] as { id: string }).id,
    send: (id) =>
      call("POST", `/data/records/${id}/metadata`, {
        typeId: "image/jpeg",
        metadata: { captured_at: TAKEN },
      }),
    before: ["photo undated"],
    after: [`photo ${TAKEN}`],
  },
  "a request that replaces one label and clears another": {
    setup: labelledPhoto,
    send: (recordId) =>
      call("POST", "/data/labels/values", {
        labels: [
          { recordId, key: "album", values: ["b"] },
          { recordId, key: "mark", values: [] },
        ],
      }),
    before: SHOWN,
    after: ["album=b", `photo ${TAKEN}`],
  },
} satisfies Record<string, Request>;

async function world(): Promise<World> {
  return { phone: await device(nodeName("phone")), desktop: await device(nodeName("desktop")) };
}

/** Send the request with `action` ahead of its `k`-th write transaction. */
async function sendInterrupted(
  request: () => ReturnType<typeof call>,
  k: number,
  action: () => Promise<void>,
) {
  let seen = 0;
  beforeWrite = async () => {
    if ((seen += 1) === k) await action();
  };
  const answer = await request().catch(() => ({ status: 500, body: {} }));
  beforeWrite = async () => {};
  return { answer, interrupted: seen >= k };
}

/** Send the request once for each of its write transactions, and interrupt it there. */
async function survives(name: keyof typeof REQUESTS, how: "the phone syncs" | "the cloud stops") {
  const { setup, send, before, after }: Request = REQUESTS[name];
  for (let k = 1; ; k += 1) {
    await dropAndSeed();
    const w = await world();
    const id = await setup();
    await settle(w);
    const { answer, interrupted } = await sendInterrupted(
      () => send(id),
      k,
      async () => {
        if (how === "the cloud stops") throw new Error("the cloud stopped");
        beforeWrite = async () => {};
        await w.phone.engine.sync();
      },
    );
    if (!interrupted) {
      expect(k, "write transactions were interrupted").toBeGreaterThan(1);
      return;
    }
    const at = `after an interruption ahead of transaction ${k}`;
    await settle(w);
    if (how === "the cloud stops") {
      expect(answer.status, at).toBe(500);
      expect(await shownByCloud(), `cloud ${at}`).toEqual(before);
      expect(await shownBy(w.phone.db), `phone ${at}`).toEqual(before);
      expect((await send(id)).status, at).toBeLessThan(300);
      await settle(w);
    }
    for (const [who, shown] of [
      ["cloud", await shownByCloud()],
      ["phone", await shownBy(w.phone.db)],
      ["desktop", await shownBy(w.desktop.db)],
    ] as const) {
      expect(shown, `${who} ${at}`).toEqual(after);
    }
  }
}

/** An empty library with the same grants, for the next interruption. */
async function dropAndSeed() {
  await pg.exec(`
    truncate common_data.records, common_data.record_labels, common_data.record_image_metadata,
      common_data.node_watermarks_records, common_data.node_watermarks_labels`);
}

describe("a change that a member makes in the cloud", () => {
  it("[SYNC-672] brings a restored photo with its labels and capture time to a phone that syncs meanwhile", async () => {
    await survives("the restore of a photo with a preview", "the phone syncs");
  });

  it("[SYNC-673] brings both parts of a request that replaces one label and clears another", async () => {
    await survives("a request that replaces one label and clears another", "the phone syncs");
  });

  it("[SYNC-674] brings a new photo with its capture time to a phone that syncs meanwhile", async () => {
    await survives("a new photo with its capture time", "the phone syncs");
  });

  it("[SYNC-675] restores a photo with its labels after the first try stopped", async () => {
    await survives("the restore of a photo with a preview", "the cloud stops");
  });

  it("[SYNC-715] gives a photo its capture time everywhere after the first try stopped", async () => {
    await survives("a capture time that an app adds to a photo", "the cloud stops");
  });

  const names = Object.keys(REQUESTS) as (keyof typeof REQUESTS)[];
  it.each(names)("reaches the phone whole when it syncs in between: %s", async (name) => {
    await survives(name, "the phone syncs");
  });
  it.each(names)("leaves nothing behind when the cloud stops in between: %s", async (name) => {
    await survives(name, "the cloud stops");
  });
});

/** Every row of the library, deleted ones and marks included. */
async function everyRow() {
  const tables = ["records", "record_labels", "record_image_metadata"];
  const marks = ["node_watermarks_records", "node_watermarks_labels"];
  return Promise.all(
    [...tables, ...marks].map(
      async (table) =>
        (await pg.query(`select * from common_data.${table} t order by t::text`)).rows,
    ),
  );
}

/** One app sets at most 2,048 labels on a photo, so these belong to two apps. */
describe("a photo with more labels than one transaction takes", () => {
  const CROWDS = [
    { limit: "3,000 rows", count: 3_100, length: 1 },
    { limit: "10 MB", count: 2_900, length: 128 },
  ];
  const REFUSED = { deletion: "delete", restore: "restore" } as const;
  type What = keyof typeof REFUSED;
  const send = (what: What, id: string) =>
    what === "deletion"
      ? call("DELETE", `/data/records/${id}`)
      : call("POST", `/data/records/${id}/restore`);

  /** The phone labels the photo, and deletes it too for a restore. The cloud hears of both. */
  async function crowd(w: World, id: string, what: What, count: number, length = 1) {
    await settle(w);
    const { db, clock } = w.phone;
    const recordId = id as StarkeepId;
    const hlc = clock.now();
    const labels = Array.from({ length: count }, (_, i) => ({
      recordId,
      appId: i < 1_600 ? "photos" : "sorter",
      key: "album",
      value: `v${i}`.padEnd(length, "-"),
      recordType: "image/jpeg",
      hlc,
    }));
    await db.batch([{ type: "upsertLabels", labels }]);
    if (what === "restore") {
      const photo = (await db.get(recordId))!;
      const plan = await planRecordDelete(
        db,
        photo.parentId ? (await db.get(photo.parentId))! : photo,
      );
      if (!plan.ok) throw new Error("no deletion");
      await applyRecordDelete(db, plan, clock);
    }
    await settle(w);
  }
  async function datedPhoto(): Promise<string> {
    return ((await addPhoto({ captured_at: TAKEN })).body["record"] as { id: string }).id;
  }
  async function refuses(w: World, what: What, id: string) {
    const held = await everyRow();
    const shown = await shownByCloud();
    const answer = await send(what, id);
    expect(answer).toEqual({
      status: 409,
      body: {
        error: "TooManyLabels",
        detail: `this item has too many labels for the cloud to ${REFUSED[what]} it`,
      },
    });
    expect(await everyRow()).toEqual(held);
    await settle(w);
    expect(await shownByCloud()).toEqual(shown);
    expect(await shownBy(w.phone.db)).toEqual(shown);
    expect(await shownBy(w.desktop.db)).toEqual(shown);
    return shown;
  }

  it.each(CROWDS)(
    "[SYNC-717] stays with all its labels when the member deletes it in the cloud: $limit",
    async ({ count, length }) => {
      const w = await world();
      const id = await datedPhoto();
      await crowd(w, id, "deletion", count, length);
      expect(await refuses(w, "deletion", id)).toHaveLength(count + 1);
    },
    60_000,
  );

  it.each(CROWDS)(
    "[SYNC-718] stays deleted when the member restores it in the cloud: $limit",
    async ({ count, length }) => {
      const w = await world();
      const id = await datedPhoto();
      await crowd(w, id, "restore", count, length);
      expect(await refuses(w, "restore", id)).toEqual([]);
    },
    60_000,
  );

  it("keeps its preview when the cloud refuses the deletion", async () => {
    const w = await world();
    const id = await datedPhoto();
    await preview(id);
    await crowd(w, id, "deletion", 2_900);
    expect(await refuses(w, "deletion", id)).toHaveLength(2_900 + 2);
  }, 60_000);

  it("stays deleted when its preview has too many labels to restore", async () => {
    const w = await world();
    const id = await datedPhoto();
    await crowd(w, await preview(id), "restore", 2_900, 128);
    expect(await refuses(w, "restore", id)).toEqual([]);
  }, 60_000);

  it("is deleted and restored in one transaction each with the 2,600 labels that one takes", async () => {
    const w = await world();
    const id = await datedPhoto();
    await crowd(w, id, "deletion", 2_600);
    for (const [what, rows] of [
      ["deletion", 0],
      ["restore", 2_601],
    ] as const) {
      changedRows = [];
      expect((await send(what, id)).status).toBe(200);
      expect(changedRows, "the labels, the photo, its capture time and two marks").toEqual([2_604]);
      await settle(w);
      expect(await shownByCloud()).toHaveLength(rows);
      expect(await shownBy(w.phone.db)).toHaveLength(rows);
      expect(await shownBy(w.desktop.db)).toHaveLength(rows);
    }
  }, 60_000);

  // The database answers this limit with the same SQLSTATE as those on a transaction.
  it.each(["deletion", "restore"] as const)(
    "is not what a %s blames when the database refuses a key",
    async (what) => {
      const id = await labelledPhoto();
      if (what === "restore") expect((await send("deletion", id)).status).toBe(200);
      const held = await everyRow();
      beforeWrite = async () => {
        throw Object.assign(new Error("key size too large"), { code: "54000" });
      };
      const answer = await send(what, id);
      expect(answer.status).toBe(500);
      expect(JSON.stringify(answer.body)).not.toMatch(/labels/);
      expect(await everyRow()).toEqual(held);
    },
  );
});

// The store counts each key to clear as a row, and the database only the labels that it finds.
it("replaces one label and clears 3,100 keys, most of which no photo has", async () => {
  const recordId = await labelledPhoto();
  const others = Array.from({ length: 3_100 }, (_, i) => `photo-${i}`);
  const answer = await call("POST", "/data/labels/values", {
    labels: [
      { recordId, key: "album", values: ["b"] },
      ...[recordId, ...others].map((id) => ({ recordId: id, key: "mark", values: [] })),
    ],
  });
  expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });
  expect(await shownByCloud()).toEqual(["album=b", `photo ${TAKEN}`]);
}, 60_000);

describe("a request that only clears labels", () => {
  const clear = (entries: { recordId: string; key: string }[], appId?: string) =>
    call(
      "POST",
      "/data/labels/values",
      { labels: entries.map((e) => ({ ...e, values: [] })) },
      appId,
    );

  it("leaves the photo with no label of the key", async () => {
    const recordId = await labelledPhoto();
    const answer = await clear([{ recordId, key: "mark" }]);
    expect(answer).toEqual({ status: 200, body: { replaced: 1 } });
    expect(await shownByCloud()).toEqual(["album=a", `photo ${TAKEN}`]);
  });

  it("clears 3,100 keys, most of which no photo has", async () => {
    const recordId = await labelledPhoto();
    const others = Array.from({ length: 3_099 }, (_, i) => ({
      recordId: `photo-${i}`,
      key: "mark",
    }));
    const answer = await clear([{ recordId, key: "mark" }, ...others]);
    expect(answer).toEqual({ status: 200, body: { replaced: 3_100 } });
    expect(await shownByCloud()).toEqual(["album=a", `photo ${TAKEN}`]);
  }, 60_000);

  it("changes no label of another app", async () => {
    const recordId = await labelledPhoto();
    expect((await clear([{ recordId, key: "album" }], "stranger")).status).toBe(200);
    expect(await shownByCloud()).toEqual(SHOWN);
  });
});

/** Let another container answer `requests`, ahead of a transaction of the first one. */
function inOtherContainer(requests: () => Promise<unknown>) {
  return async () => {
    beforeWrite = async () => {};
    module = containers[1]!;
    await requests();
    module = containers[0]!;
  };
}

describe("two requests that delete or restore one photo at the same moment", () => {
  const remove = (id: string) => call("DELETE", `/data/records/${id}`);
  const restore = (id: string) => call("POST", `/data/records/${id}/restore`);

  /** `meanwhile` runs whole after the first request has read the photo. */
  async function keepsTheLabels(
    startsDeleted: boolean,
    first: (id: string) => ReturnType<typeof call>,
    meanwhile: (id: string) => Promise<unknown>,
  ) {
    const w = await world();
    const id = await previewedPhoto();
    if (startsDeleted) await remove(id);
    await settle(w);
    const { interrupted } = await sendInterrupted(
      () => first(id),
      1,
      inOtherContainer(() => meanwhile(id)),
    );
    expect(interrupted).toBe(true);
    await settle(w);
    const between = startsDeleted ? SHOWN_WITH_PREVIEW : [];
    expect(await shownByCloud()).toEqual(between);
    expect(await shownBy(w.phone.db)).toEqual(between);
    // Every label carries the time of the photo's deletion, so a restore finds it.
    if (startsDeleted) await remove(id);
    expect((await restore(id)).status).toBe(200);
    await settle(w);
    for (const shown of [
      await shownByCloud(),
      await shownBy(w.phone.db),
      await shownBy(w.desktop.db),
    ]) {
      expect(shown).toEqual(SHOWN_WITH_PREVIEW);
    }
  }

  it("[SYNC-678] keep the labels with a photo that both delete", async () => {
    await keepsTheLabels(false, remove, remove);
  });
  it("keep the labels when the other one deletes the photo and restores it", async () => {
    await keepsTheLabels(false, remove, async (id) => {
      await remove(id);
      await restore(id);
    });
  });
  it("keep the labels with a photo that both restore", async () => {
    await keepsTheLabels(true, restore, restore);
  });
  it("keep the labels when the other one restores the photo and deletes it", async () => {
    await keepsTheLabels(true, restore, async (id) => {
      await restore(id);
      await remove(id);
    });
  });
});

describe("a phone that sends its own stand-in while the cloud restores the photo", () => {
  /** Restore the photo or its stand-in, while the phone's stand-in takes the slot. */
  async function restores(what: "photo" | "stand-in") {
    const w = await world();
    const id = await labelledPhoto();
    await settle(w);
    const standIn = async ({ db, clock }: Device, originalFilename: string) => {
      const record = createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: `sha256:${originalFilename}`,
          objectStorageKey: "",
          mimeType: "image/jpeg",
          sizeBytes: 0,
          originalFilename,
          parentId: id as StarkeepId,
          standInRole: "smaller",
          fidelity: 400,
        },
        clock,
      );
      await db.put(record);
      return record.id;
    };
    const old = await standIn(w.desktop, "old");
    await w.desktop.engine.sync();
    await standIn(w.phone, "new");
    const target = what === "photo" ? id : old;
    expect((await call("DELETE", `/data/records/${target}`)).status).toBe(200);
    const { answer, interrupted } = await sendInterrupted(
      () => call("POST", `/data/records/${target}/restore`),
      1,
      inOtherContainer(() => w.phone.engine.sync()),
    );
    expect(interrupted).toBe(true);
    await settle(w);
    const live = await pg.query<{ name: string }>(
      "select original_filename as name from common_data.records where deleted_at is null order by 1",
    );
    expect(live.rows.map((r) => r.name)).toEqual(["new", "p.jpg"]);
    expect(await shownBy(w.phone.db)).toEqual(await shownByCloud());
    expect(await shownBy(w.desktop.db)).toEqual(await shownByCloud());
    return { answer, id };
  }

  it("gets the photo back beside its own stand-in", async () => {
    const { answer, id } = await restores("photo");
    expect(answer).toEqual({ status: 200, body: { restored: true, ids: [id] } });
  });
  it("keeps the slot when the cloud restores the old stand-in alone", async () => {
    const { answer } = await restores("stand-in");
    expect(answer).toMatchObject({ status: 409, body: { error: "SlotTaken" } });
  });
});

/** Each label of the library with the times by which two sides compare it. */
const labelTimes = {
  cloud: async () =>
    (
      await pg.query<{ value: string; updated_at: string; deleted_at: string | null }>(
        "select value, updated_at, deleted_at from common_data.record_labels order by value",
      )
    ).rows,
  of: async ({ db }: Device) =>
    (await db.queryLabelsSince({}, 20_000)).rows
      .map((l) => ({
        value: l.value,
        updated_at: serializeHLC(l.updatedAt),
        deleted_at: l.deletedAt && serializeHLC(l.deletedAt),
      }))
      .sort((a, b) => (a.value < b.value ? -1 : 1)),
};

describe("a label that arrives while the cloud deletes its photo", () => {
  it.each<[string, (w: World, recordId: string) => Promise<unknown>]>([
    [
      "from another request",
      async (_, recordId) => {
        const labels = [{ recordId, key: "album", value: "late" }];
        expect((await call("POST", "/data/labels", { labels })).status).toBe(200);
      },
    ],
    [
      "from a phone",
      async ({ phone }, recordId) => {
        const hlc = phone.clock.now();
        const late = { key: "album", value: "late", appId: "photos", recordType: "image/jpeg" };
        await phone.db.upsertLabels([{ ...late, recordId: recordId as StarkeepId, hlc }]);
      },
    ],
  ])(
    "[SYNC-679] is the same everywhere, and comes back with the photo: %s",
    async (_name, arrives) => {
      const w = await world();
      const id = await labelledPhoto();
      await settle(w);
      // The deletion has its time already, so the label's time is later.
      await sendInterrupted(
        () => call("DELETE", `/data/records/${id}`),
        1,
        inOtherContainer(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          await arrives(w, id);
          await w.phone.engine.sync();
        }),
      );
      await settle(w);
      const held = await labelTimes.cloud();
      expect(held).toHaveLength(3);
      expect(await labelTimes.of(w.phone)).toEqual(held);
      expect(await labelTimes.of(w.desktop)).toEqual(held);
      expect((await call("POST", `/data/records/${id}/restore`)).status).toBe(200);
      await settle(w);
      const shown = ["album=a", "album=late", "mark=x", `photo ${TAKEN}`];
      expect(await shownByCloud()).toEqual(shown);
      expect(await shownBy(w.phone.db)).toEqual(shown);
      expect(await shownBy(w.desktop.db)).toEqual(shown);
    },
  );
});

describe("a request that the cloud refuses", () => {
  const values = (labels: object[], appId?: string) =>
    call("POST", "/data/labels/values", { labels }, appId);

  // "viewer" may read photos and change none. "stranger" may not read one.
  it.each<[string, number, (id: string, deleted: string) => ReturnType<typeof call>]>([
    [
      "a deletion by an app that only reads",
      403,
      (id) => call("DELETE", `/data/records/${id}`, undefined, "viewer"),
    ],
    [
      "a restore by an app that only reads",
      403,
      (_, deleted) => call("POST", `/data/records/${deleted}/restore`, undefined, "viewer"),
    ],
    [
      "a restore by an app that may not see the photo",
      404,
      (_, deleted) => call("POST", `/data/records/${deleted}/restore`, undefined, "stranger"),
    ],
    [
      "a new photo by an app that only reads",
      403,
      () =>
        call(
          "POST",
          "/data/records",
          {
            type: "image/jpeg",
            contentHash: "d".repeat(64),
            sizeBytes: 3,
            metadata: { captured_at: TAKEN },
          },
          "viewer",
        ),
    ],
    [
      "a capture time by an app without the grant",
      403,
      (id) =>
        call(
          "POST",
          `/data/records/${id}/metadata`,
          { typeId: "image/jpeg", metadata: { captured_at: TAKEN } },
          "viewer",
        ),
    ],
    [
      "one undeclared label key beside a key to clear",
      400,
      (recordId) =>
        values([
          { recordId, key: "mark", values: [] },
          { recordId, key: "undeclared", values: ["b"] },
        ]),
    ],
    [
      "labels by an app that may not see the photo",
      403,
      (recordId) => values([{ recordId, key: "album", values: ["b"] }], "stranger"),
    ],
  ])("stores nothing: %s", async (_name, status, send) => {
    const id = await labelledPhoto();
    const deleted = (
      (
        await call("POST", "/data/records", {
          type: "image/jpeg",
          contentHash: "e".repeat(64),
          fileName: "gone.jpg",
          sizeBytes: 3,
        })
      ).body["record"] as { id: string }
    ).id;
    expect((await call("DELETE", `/data/records/${deleted}`)).status).toBe(200);
    const held = await everyRow();
    changedRows = [];
    const answer = await send(id, deleted);
    expect(answer.status, JSON.stringify(answer.body)).toBe(status);
    expect(changedRows).toEqual([]);
    expect(await everyRow()).toEqual(held);
  });
});
