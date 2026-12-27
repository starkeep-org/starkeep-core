/**
 * "Every change since this value" on the cloud data server, against one real
 * Postgres, while devices and copies of the function write late.
 *
 * A device's rows arrive through its sync exchange and keep the change times
 * the device gave them. Two copies of the handler stand for two containers of
 * the function: each has its own writer id and its own clock.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  type DataRecord,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { appCall, context, setCloudEnv, standInAws } from "../app-calls.js";
import { currentPlatformState } from "../platform-state-fixtures.js";
import { SYNC_HEADERS } from "../sync-headers.js";
import { installUserTokenFixture, mintTestUserToken } from "../user-token.js";
import {
  createAppNodeWatermarks,
  createCloudSchema,
} from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";

const DRIVE = "starkeep-drive";
const APP = "photos";
const MEMBER = "user-a";
const OTHER_MEMBER = "user-b";
const MINUTE = 60_000;
/** Minute 0 of every test: an hour ago, so the cloud's own stamps are newer. */
const START = Date.now() - 60 * MINUTE;

type HandlerModule = typeof import("../../src/api-handler.js");

/** One container of the function. */
interface Copy {
  module: HandlerModule;
  /** Holds the copy's next write back until `release` is called. */
  hold(): { reached: Promise<void>; release: () => void };
}

let pg: PGlite;
let first: Copy;
let second: Copy;
const tokens: Record<string, string> = {};

async function startCopy(logStream: string): Promise<Copy> {
  vi.resetModules();
  process.env.AWS_LAMBDA_LOG_STREAM_NAME = logStream;
  const module = await import("../../src/api-handler.js");
  // The setup file reaches the test's own copy of this module only.
  const state = await import("../../src/platform-state.js");
  state.__setPlatformStateReaderForTests(async () => currentPlatformState());
  let gate: { reach: () => void; opened: Promise<void> } | null = null;
  const client: DatabaseClient = {
    async query(text, values) {
      if (gate && /^\s*begin\b/i.test(text)) {
        const { reach, opened } = gate;
        gate = null;
        reach();
        await opened;
      }
      const result = await pg.query(text, values as unknown[] | undefined);
      return { rows: result.rows as Record<string, unknown>[] };
    },
    async end() {},
  };
  module.__setDatabaseClientFactoryForTests({ createClient: async () => client });
  return {
    module,
    hold() {
      let release!: () => void;
      let reach!: () => void;
      const opened = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => (reach = resolve));
      gate = { reach, opened };
      return { reached, release };
    },
  };
}

beforeAll(async () => {
  setCloudEnv();
  standInAws();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  await installUserTokenFixture();
  for (const sub of [MEMBER, OTHER_MEMBER]) tokens[sub] = await mintTestUserToken({ sub });
  pg = new PGlite();
  await pg.waitReady;
  first = await startCopy("2026/12/23/[$LATEST]first");
  second = await startCopy("2026/12/23/[$LATEST]second");
});

afterAll(async () => {
  for (const copy of [first, second]) copy?.module.__setDatabaseClientFactoryForTests(null);
  await pg?.close();
});

beforeEach(async () => {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  await pg.exec(`
    INSERT INTO platform.access_grants (app_id, type_id, access)
      VALUES ('${APP}', 'image/jpeg', 'readwrite');
    CREATE SCHEMA IF NOT EXISTS app_data;
    CREATE TABLE app_data.starkeep_drive___starkeep_byte_coverage (
      user_id text NOT NULL, node_id text NOT NULL, hlc text NOT NULL,
      PRIMARY KEY (user_id, node_id)
    );
  `);
  await createAppNodeWatermarks(pg, "app_data.starkeep_drive__");
});

afterEach(() => {
  for (const { module } of [first, second]) {
    expect(module.__takeOverlapRefusalsForTests()).toEqual([]);
  }
});

async function call(
  copy: Copy,
  method: string,
  path: string,
  body?: object,
  { appId = APP, member = MEMBER } = {},
) {
  const event = appCall(appId, method, path, tokens[member]!, body);
  event.headers = { ...event.headers, ...SYNC_HEADERS };
  const res = await copy.module.handler(event, context);
  return { status: res.statusCode, body: JSON.parse(res.body || "{}") as Record<string, unknown> };
}

/** A phone or a computer: it changes records on its own clock and sends them when told. */
class Device {
  private at = 0;
  private readonly clock: HLCClock;
  constructor(readonly name: string) {
    this.clock = createHLCClock({ nodeId: name, wallClockFunction: () => this.at });
  }
  photo(minute: number, type = "image/jpeg"): DataRecord {
    this.at = START + minute * MINUTE;
    const contentHash = `${this.name}-${minute}-${type}`
      .split("")
      .map((c) => c.charCodeAt(0).toString(16))
      .join("")
      .padEnd(64, "0")
      .slice(0, 64);
    return createDataRecord(
      {
        type,
        originAppId: APP,
        contentHash,
        objectStorageKey: `common-data/${MEMBER}/image/${contentHash.slice(0, 2)}/${contentHash}`,
        mimeType: type,
        sizeBytes: 3,
        originalFilename: `${this.name}-${minute}`,
      } as Parameters<typeof createDataRecord>[0],
      this.clock,
    );
  }
  deletion(of: DataRecord, minute: number): DataRecord {
    this.at = START + minute * MINUTE;
    const now = this.clock.now();
    return { ...of, updatedAt: now, deletedAt: now, version: of.version + 1 };
  }
  restore(of: DataRecord, minute: number): DataRecord {
    this.at = START + minute * MINUTE;
    const now = this.clock.now();
    return { ...of, liveSince: now, updatedAt: now, deletedAt: null, version: of.version + 1 };
  }
}

async function send(...records: DataRecord[]): Promise<void> {
  const res = await call(
    first,
    "POST",
    "/sync/exchange",
    { watermarks: {}, records },
    { appId: DRIVE },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

interface Answer {
  records: Array<{ id: string }>;
  deleted: string[];
  hasMore: boolean;
  next: string;
}

async function ask(body: object, member = MEMBER): Promise<Answer> {
  const res = await call(first, "POST", "/data/records/changes", body, { member });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as unknown as Answer;
}

/** A page that took its value and then only asks what changed. */
async function openPage(limit = 100) {
  let { next } = await ask({ since: null });
  const heard: string[] = [];
  const dropped: string[] = [];
  return {
    heard,
    dropped,
    async check(): Promise<number[]> {
      const sizes: number[] = [];
      for (let more = true; more; ) {
        const answer = await ask({ since: next, limit });
        heard.push(...answer.records.map((r) => r.id));
        dropped.push(...answer.deleted);
        sizes.push(answer.records.length + answer.deleted.length);
        next = answer.next;
        more = answer.hasMore;
      }
      return sizes;
    },
    value: () => next,
  };
}

describe("an open cloud page and a slow device", () => {
  it("[SHARED-540] hears of photos that the slow device sends after a newer change", async () => {
    const computer = new Device("computer");
    const phone = new Device("phone");
    await send(computer.photo(0), phone.photo(1));
    const page = await openPage();
    const newer = computer.photo(20);
    await send(newer);
    await page.check();
    expect(page.heard).toContain(newer.id);

    const late = [phone.photo(10), phone.photo(11), phone.photo(12)];
    await send(...late);
    await page.check();
    for (const { id } of late) expect(page.heard).toContain(id);
  });

  it("[SHARED-541] hears of a deletion that the slow device sends late", async () => {
    const computer = new Device("computer");
    const phone = new Device("phone");
    const photo = computer.photo(0);
    await send(photo);
    const page = await openPage();
    await send(computer.photo(20));
    await page.check();

    await send(phone.deletion(photo, 11));
    await page.check();
    expect(page.dropped).toEqual([photo.id]);
  });

  it("hears of a restore that the slow device sends late", async () => {
    const computer = new Device("computer");
    const phone = new Device("phone");
    const deleted = computer.deletion(computer.photo(0), 1);
    await send(deleted);
    const page = await openPage();
    await send(computer.photo(20));
    await page.check();

    await send(phone.restore(deleted, 11));
    await page.check();
    expect(page.heard).toContain(deleted.id);
    expect(page.dropped).toEqual([]);
  });

  it("[SHARED-542] hears of every late photo once when the answers are short", async () => {
    const computer = new Device("computer");
    const phone = new Device("phone");
    const page = await openPage(2);
    await send(computer.photo(20));
    await page.check();
    const late = [1, 2, 3, 4, 5].map((minute) => phone.photo(minute));
    await send(...late);
    expect(await page.check()).toEqual([2, 2, 1]);
    expect(page.heard.slice(1)).toEqual(late.map((r) => r.id));
    expect(await page.check()).toEqual([0]);
  });

  it("answers one item per original, without the records of a label it leaves out", async () => {
    const phone = new Device("phone");
    const { next } = await ask({ since: null });
    const original = phone.photo(1);
    const standIn: DataRecord = {
      ...phone.photo(2),
      parentId: original.id,
      standInRole: "smaller",
      fidelity: 320,
    };
    const hidden = phone.photo(3);
    await send(original, standIn, hidden);
    await pg.query(
      `INSERT INTO common_data.record_labels
         (user_id, record_id, record_type, app_id, key, value, created_at, updated_at, node_id)
       VALUES ($1, $2, 'image/jpeg', $3, 'hidden', '', '0', '0', 'phone')`,
      [MEMBER, hidden.id, APP],
    );
    const answer = await ask({ since: next, notLabel: `${APP}/hidden`, include: ["metadata"] });
    expect(answer.records).toMatchObject([{ id: original.id, metadata: null }]);
  });

  it("[SHARED-544] says nothing about files the app may not read, or another member's", async () => {
    const page = await openPage();
    const before = page.value();
    await send(new Device("phone").photo(10, "document/pdf"));
    expect(await page.check()).toEqual([0]);
    expect(page.value()).toBe(before);

    // The same phone also sends a photo, so its changes hold both.
    const photo = new Device("phone").photo(11);
    await send(photo);
    expect((await ask({ since: before })).records.map((r) => r.id)).toEqual([photo.id]);
    expect((await ask({ since: before }, OTHER_MEMBER)).records).toEqual([]);
  });

  it("[SHARED-543] refuses a body it cannot answer", async () => {
    for (const body of [
      {},
      { since: "abc" },
      { since: null, order: "x" },
      { since: null, limit: 0 },
    ]) {
      const res = await call(first, "POST", "/data/records/changes", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("several copies of the function that write for one member at once", () => {
  const upload = (n: number) => ({
    type: "image/jpeg",
    contentType: "image/jpeg",
    contentHash: String(n).padStart(64, "0"),
    sizeBytes: 3,
    fileName: `${n}.jpg`,
  });
  const idOf = (res: { status: number; body: Record<string, unknown> }) => {
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body["record"] as { id: string }).id;
  };

  it("hears of a write that one copy stamped first and stored last", async () => {
    const page = await openPage();
    const held = first.hold();
    const slowWrite = call(first, "POST", "/data/records", upload(1));
    await held.reached;
    // The other copy stamps a minute later, stores first, and the page checks in between.
    let quick: string;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + MINUTE });
    try {
      quick = idOf(await call(second, "POST", "/data/records", upload(2)));
    } finally {
      vi.useRealTimers();
    }
    const asked = await call(second, "POST", "/data/records/changes", { since: page.value() });
    expect((asked.body as unknown as Answer).records.map((r) => r.id)).toEqual([quick]);

    held.release();
    const slow = idOf(await slowWrite);
    const { rows } = await pg.query<{ id: string }>(
      "SELECT id FROM common_data.records ORDER BY updated_at",
    );
    expect(rows.map((r) => r.id)).toEqual([slow, quick]);

    const next = await ask({ since: (asked.body as unknown as Answer).next });
    expect(next.records.map((r) => r.id)).toEqual([slow]);
  });

  it("hears of every photo when a phone's repeated request overtakes the first one", async () => {
    const phone = new Device("phone");
    const photos = [1, 2, 3, 4].map((minute) => phone.photo(minute));
    const page = await openPage();
    const held = first.hold();
    const body = { watermarks: {}, records: photos };
    const firstTry = call(first, "POST", "/sync/exchange", body, { appId: DRIVE });
    await held.reached;
    const secondTry = await call(second, "POST", "/sync/exchange", body, { appId: DRIVE });
    expect(secondTry.status).toBe(200);
    held.release();
    expect((await firstTry).status).toBe(200);
    await page.check();
    expect(page.heard).toEqual(photos.map((r) => r.id));
  });
});
