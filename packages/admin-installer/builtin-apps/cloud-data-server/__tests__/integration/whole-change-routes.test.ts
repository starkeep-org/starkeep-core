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
import { createHLCClock, serializeHLC, type StarkeepId } from "@starkeep/protocol-primitives";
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
import { SqliteDatabaseAdapter } from "../../../../../storage-sqlite/src/index.js";
import { nodeSqliteDriver } from "../../../../../storage-sqlite/src/node-entry.js";
import { createMemorySyncStateStore } from "../../../../../sync-engine/__tests__/sync-test-harness/memory-sync-state.js";

const DRIVE = "starkeep-drive";
const MEMBER = "user-a";
/** The most rows that Aurora DSQL changes in one transaction. */
const MAX_ROWS = 3_000;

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
          throw Object.assign(new Error("transaction row limit exceeded"), { code: "54000" });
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
  containers = [await startContainer("first"), await startContainer("second")];
});

async function startContainer(name: string): Promise<HandlerModule> {
  vi.resetModules();
  process.env.AWS_LAMBDA_LOG_STREAM_NAME = `2026/12/25/[$LATEST]${name}`;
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

interface Request {
  setup: () => Promise<string>;
  send: (id: string) => ReturnType<typeof call>;
  before: string[];
  after: string[];
}
const SHOWN = ["album=a", "mark=x", `photo ${TAKEN}`];
const REQUESTS = {
  "the deletion of a photo": {
    setup: labelledPhoto,
    send: (id) => call("DELETE", `/data/records/${id}`),
    before: SHOWN,
    after: [],
  },
  "the restore of a photo": {
    setup: async () => {
      const id = await labelledPhoto();
      expect((await call("DELETE", `/data/records/${id}`)).status).toBe(200);
      return id;
    },
    send: (id) => call("POST", `/data/records/${id}/restore`),
    before: [],
    after: SHOWN,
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
  return { phone: await device("phone"), desktop: await device("desktop") };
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
    await survives("the restore of a photo", "the phone syncs");
  });

  it("[SYNC-673] brings both parts of a request that replaces one label and clears another", async () => {
    await survives("a request that replaces one label and clears another", "the phone syncs");
  });

  it("[SYNC-674] brings a new photo with its capture time to a phone that syncs meanwhile", async () => {
    await survives("a new photo with its capture time", "the phone syncs");
  });

  it("[SYNC-675] restores a photo with its labels after the first try stopped", async () => {
    await survives("the restore of a photo", "the cloud stops");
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

/**
 * One app sets at most 2,048 labels on a photo, so these belong to two apps. The
 * first transaction of each request is the whole change, which the database
 * refuses. Two parts with the labels follow, and then the photo itself.
 */
describe("a photo with more labels than one transaction takes", () => {
  const LABELS = 3_100;
  const TRANSACTIONS = 4;

  async function crowdedPhoto(w: World): Promise<string> {
    const id = ((await addPhoto({ captured_at: TAKEN })).body["record"] as { id: string }).id;
    await settle(w);
    const hlc = w.phone.clock.now();
    const labels = Array.from({ length: LABELS }, (_, i) => ({
      recordId: id as never,
      appId: i < 1_600 ? "photos" : "sorter",
      key: "album",
      value: `v${i}`,
      recordType: "image/jpeg",
      hlc,
    }));
    await w.phone.db.batch([{ type: "upsertLabels", labels }]);
    await settle(w);
    return id;
  }
  const remove = (id: string) => call("DELETE", `/data/records/${id}`);
  const restore = (id: string) => call("POST", `/data/records/${id}/restore`);
  async function allShow(w: World, rows: number, message: string) {
    for (const [who, shown] of [
      ["cloud", await shownByCloud()],
      ["phone", await shownBy(w.phone.db)],
      ["desktop", await shownBy(w.desktop.db)],
    ] as const) {
      expect(shown.length, `${who} ${message}`).toBe(rows);
    }
  }

  it("[SYNC-713] is deleted and comes back with all its labels", async () => {
    const w = await world();
    const id = await crowdedPhoto(w);
    await allShow(w, LABELS + 1, "with the photo");
    changedRows = [];
    expect((await remove(id)).status).toBe(200);
    expect(changedRows).toHaveLength(TRANSACTIONS);
    await settle(w);
    await allShow(w, 0, "after the deletion");
    changedRows = [];
    expect((await restore(id)).status).toBe(200);
    expect(changedRows).toHaveLength(TRANSACTIONS);
    await settle(w);
    await allShow(w, LABELS + 1, "after the restore");
  }, 60_000);

  const ROWS = LABELS + 1;
  const CHANGES = {
    deletion: { request: remove, before: ROWS, after: 0 },
    restore: { request: restore, before: 0, after: ROWS },
  };
  async function ready(w: World, what: keyof typeof CHANGES): Promise<string> {
    module = containers[0]!;
    const id = await crowdedPhoto(w);
    if (what === "restore") expect((await remove(id)).status).toBe(200);
    await settle(w);
    return id;
  }

  it.each(["deletion", "restore"] as const)(
    "sends a phone that syncs between the parts of a %s all or nothing",
    async (what) => {
      const { request, before, after } = CHANGES[what];
      for (let k = 1; k <= TRANSACTIONS; k += 1) {
        await dropAndSeed();
        const w = await world();
        const id = await ready(w, what);
        let during = -1;
        const { answer, interrupted } = await sendInterrupted(
          () => request(id),
          k,
          async () => {
            beforeWrite = async () => {};
            await w.phone.engine.sync();
            during = (await shownBy(w.phone.db)).length;
          },
        );
        expect({ interrupted, status: answer.status, during }).toEqual({
          interrupted: true,
          status: 200,
          during: before,
        });
        await settle(w);
        await allShow(w, after, `after an interruption ahead of transaction ${k}`);
      }
    },
    120_000,
  );

  /**
   * Stop the request ahead of each of its transactions, and repeat it. Another
   * container answers the repeated request, and the first one never writes again.
   */
  async function finishesAfterAStop(what: keyof typeof CHANGES) {
    const { request, before, after } = CHANGES[what];
    for (let k = 1; k <= TRANSACTIONS; k += 1) {
      await dropAndSeed();
      const w = await world();
      const id = await ready(w, what);
      const { answer } = await sendInterrupted(
        () => request(id),
        k,
        async () => {
          throw new Error("the cloud stopped");
        },
      );
      expect(answer.status).toBe(500);
      await settle(w);
      expect((await shownBy(w.phone.db)).length, `phone after stop ${k}`).toBe(before);
      module = containers[1]!;
      expect((await request(id)).status).toBe(200);
      await settle(w);
      await allShow(w, after, `after stop ${k} and a repeated request`);
      if (what === "deletion") {
        expect((await restore(id)).status).toBe(200);
        await settle(w);
        await allShow(w, before, `after stop ${k}, a repeated request and a restore`);
      }
    }
  }
  it("[SYNC-714] is deleted by a repeated request after the first one stopped", async () => {
    await finishesAfterAStop("deletion");
  }, 180_000);
  it("comes back with a repeated request after the first one stopped", async () => {
    await finishesAfterAStop("restore");
  }, 180_000);

  /**
   * A request that fails leaves its container running. The next write of the
   * container must not send the devices the parts that the failed one stored.
   */
  it.each(["deletion", "restore"] as const)(
    "keeps the parts of a stopped %s back while the same container goes on writing",
    async (what) => {
      const { request, before, after } = CHANGES[what];
      const w = await world();
      const id = await ready(w, what);
      const other = await addOther();
      await settle(w);
      await sendInterrupted(
        () => request(id),
        3,
        async () => {
          throw new Error("the cloud stopped");
        },
      );
      const labels = [{ recordId: other, key: "mark", value: "later" }];
      expect((await call("POST", "/data/labels", { labels })).status).toBe(200);
      await settle(w);
      // The other photo and its label show beside each count.
      expect((await shownBy(w.phone.db)).length, "phone after the stop").toBe(before + 2);
      expect((await request(id)).status).toBe(200);
      await settle(w);
      await allShow(w, after + 2, "after the repeated request");
      if (what === "deletion") {
        expect((await restore(id)).status).toBe(200);
        await settle(w);
        await allShow(w, before + 2, "after the restore");
      }
    },
    60_000,
  );

  /**
   * Two containers change the photo at once, and both go on to the end. A
   * request cannot tell the parts of a running one from those of a stopped one,
   * so it takes them over. The guard on the photo lets one of the two win.
   */
  it.each(["deletion", "restore"] as const)(
    "agrees everywhere after two containers finish a %s, one inside the other",
    async (what) => {
      const { request, after } = CHANGES[what];
      for (let k = 2; k <= TRANSACTIONS; k += 1) {
        await dropAndSeed();
        const w = await world();
        const id = await ready(w, what);
        const { answer } = await sendInterrupted(
          () => request(id),
          k,
          inOtherContainer(() => request(id)),
        );
        expect(answer.status).toBe(200);
        await settle(w);
        await allShow(w, after, `after a second request ahead of transaction ${k}`);
        if (what === "deletion") {
          expect((await restore(id)).status).toBe(200);
          await settle(w);
          await allShow(w, ROWS, `after a restore, with the second ahead of transaction ${k}`);
        }
      }
    },
    180_000,
  );

  it.each(["deletion", "restore"] as const)(
    "agrees everywhere when the first %s ends while the second one runs",
    async (what) => {
      const { request, after } = CHANGES[what];
      const w = await world();
      const id = await ready(w, what);
      let secondWaits = () => {};
      let firstEnds = () => {};
      const secondIsWaiting = new Promise<void>((resolve) => (secondWaits = resolve));
      const firstHasEnded = new Promise<void>((resolve) => (firstEnds = resolve));
      let second: ReturnType<typeof call> | undefined;
      // The first request has stored one part. The second stores all but the photo.
      const { answer } = await sendInterrupted(
        () => request(id),
        3,
        async () => {
          let seen = 0;
          beforeWrite = async () => {
            if ((seen += 1) !== TRANSACTIONS) return;
            beforeWrite = async () => {};
            secondWaits();
            await firstHasEnded;
          };
          module = containers[1]!;
          second = request(id);
          await secondIsWaiting;
          module = containers[0]!;
        },
      );
      firstEnds();
      expect([answer.status, (await second!).status]).toEqual([200, 200]);
      await settle(w);
      await allShow(w, after, "after both requests");
      if (what === "deletion") {
        expect((await restore(id)).status).toBe(200);
        await settle(w);
        await allShow(w, ROWS, "after a restore");
      }
    },
    60_000,
  );
});

/** A photo beside the one under test. */
async function addOther(): Promise<string> {
  const added = await call("POST", "/data/records", {
    type: "image/jpeg",
    contentHash: "f".repeat(64),
    fileName: "other.jpg",
    sizeBytes: 3,
  });
  return (added.body["record"] as { id: string }).id;
}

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
    const id = await labelledPhoto();
    if (startsDeleted) await remove(id);
    await settle(w);
    const { interrupted } = await sendInterrupted(
      () => first(id),
      1,
      inOtherContainer(() => meanwhile(id)),
    );
    expect(interrupted).toBe(true);
    await settle(w);
    const between = startsDeleted ? SHOWN : [];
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
      expect(shown).toEqual(SHOWN);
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
  /** Every row of the library, deleted ones and marks included. */
  const everyRow = async () => {
    const tables = ["records", "record_labels", "record_image_metadata"];
    const marks = ["node_watermarks_records", "node_watermarks_labels"];
    return Promise.all(
      [...tables, ...marks].map(
        async (table) => (await pg.query(`select * from common_data.${table}`)).rows,
      ),
    );
  };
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
