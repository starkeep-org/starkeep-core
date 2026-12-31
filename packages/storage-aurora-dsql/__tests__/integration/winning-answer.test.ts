/**
 * The cloud's answer to pushed rows that lost: which versions the caller gets,
 * what the caller may never get, and how many statements the answer costs.
 * PGlite runs the statements; the cloud tier runs the same reads on Aurora DSQL.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  serializeHLC,
  type HLCTimestamp,
  type RecordLabel,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { MockObjectStorageAdapter } from "@starkeep/storage-adapter";
import {
  createInProcessSyncTransport,
  type AppSyncableNamespace,
  type AppSyncableRowEntry,
  type AppSyncableTableInfo,
  type SyncExchangeRequest,
  type SyncExchangeResponse,
  type SyncRecordItem,
} from "@starkeep/sync-engine";
import { MAX_ANSWER_BYTES } from "../../../sync-engine/src/answer-size.js";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { DsqlAppSyncableApplier } from "../../src/app-syncable/apply.js";
import type { DatabaseClient } from "../../src/types.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { guardSingleFlight } from "../../src/single-flight.js";
import { PG_RAW_PARSERS } from "../../src/pg-timestamps.js";
import { createAppNodeWatermarks, createCloudSchema } from "../pg-cloud-schema.js";
import { createDatabasePool } from "../pglite-pool.js";

const { takeDatabase, releaseAll, closeAll } = createDatabasePool();
afterEach(() => {
  releaseAll();
  vi.restoreAllMocks();
});
afterAll(closeAll);

const column = (name: string, type: string, primaryKey = false) =>
  ({ name, type, notNull: primaryKey, primaryKey }) as AppSyncableTableInfo["columns"][number];
/** A table that records the HLC of each field, in a hidden column. */
const TODOS: AppSyncableTableInfo = {
  name: "todos",
  pkColumns: ["id"],
  columns: [column("id", "text", true), column("title", "text"), column("due", "timestamp")],
  fieldHlcs: true,
};
/** A table without the hidden column, and with a key of two columns. */
const MEMBERS: AppSyncableTableInfo = {
  name: "members",
  pkColumns: ["album", "photo"],
  columns: [column("album", "text", true), column("photo", "bigint", true), column("note", "text")],
};
const APP: AppSyncableNamespace = {
  appId: "app",
  tables: [TODOS, MEMBERS],
  filesEnabled: false,
  tableNames: ["todos", "members"],
};

let pg: PGlite;
let statements: string[];
/** The rows that each statement brought. */
let brought: Record<string, unknown>[][];
/** Runs before each statement. */
let before: (text: string) => Promise<void>;
const cloudClock = createHLCClock({ nodeId: "cloud", wallClockFunction: () => 1 });

const client = (): DatabaseClient =>
  guardSingleFlight(
    guardNodeWatermarks({
      async query(text: string, values?: unknown[]) {
        statements.push(text);
        await before(text);
        const { rows } = await pg.query(text, values, { parsers: PG_RAW_PARSERS });
        brought.push(rows as Record<string, unknown>[]);
        return { rows: rows as Record<string, unknown>[] };
      },
      async end() {},
    }),
    { onOverlap: "throw" },
  );

beforeEach(async () => {
  pg = await takeDatabase();
  await createCloudSchema(pg);
  const platform = `updated_at TEXT NOT NULL, node_id TEXT NOT NULL, deleted_at TEXT`;
  await pg.exec(`
    CREATE SCHEMA app_data;
    CREATE TABLE app_data.app__todos (user_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT, due TIMESTAMP,
      ${platform}, _starkeep_field_hlcs TEXT, PRIMARY KEY (user_id, id));
    CREATE TABLE app_data.app__members (user_id TEXT NOT NULL, album TEXT NOT NULL, photo BIGINT NOT NULL,
      note TEXT, ${platform}, PRIMARY KEY (user_id, album, photo));
  `);
  await createAppNodeWatermarks(pg, "app_data.app__");
  statements = [];
  brought = [];
  before = async () => {};
});

/** Who sends a request: a member, and the record types that the member's app may read. */
interface Caller {
  readonly member?: string;
  readonly types?: string[];
}

async function send(
  channel: "drive" | "app",
  request: Partial<SyncExchangeRequest>,
  { member = "ana", types }: Caller = {},
): Promise<SyncExchangeResponse> {
  const db = new AuroraDsqlDatabaseAdapter(
    { hostname: "pglite", region: "local" },
    { createClient: async () => client() },
    member,
    types,
  );
  await db.init();
  const namespaces = { get: (id: string) => (id === "app" ? APP : null), list: () => [APP] };
  const transport = createInProcessSyncTransport({
    databaseAdapter: db,
    clock: cloudClock,
    objectStorage: new MockObjectStorageAdapter(),
    syncCommonRecords: channel === "drive",
    ...(channel === "app"
      ? {
          appSyncableSource: {
            namespaces,
            applier: new DsqlAppSyncableApplier(client(), namespaces, member),
          },
        }
      : {}),
  });
  statements = [];
  brought = [];
  return transport.exchange({
    watermarks: {},
    limit: 1_000,
    takesWinningVersions: true,
    ...request,
  });
}

const at = (second: number, nodeId = "laptop"): HLCTimestamp => ({
  wallTime: second * 1000,
  counter: 0,
  nodeId,
});
const JPEG = "image/jpeg";
const NOTE = "document/markdown";
const record = (id: string, hlc: HLCTimestamp, name: string, type = JPEG): SyncRecordItem => ({
  ...createDataRecord(
    {
      type,
      originAppId: "drive",
      contentHash: `hash-${id}`,
      objectStorageKey: `common-data/${id}`,
      mimeType: type,
      sizeBytes: 1,
      originalFilename: name,
    },
    { ...cloudClock, now: () => hlc },
  ),
  id: id as StarkeepId,
  metadata: { recordId: id as StarkeepId, ...(type === JPEG ? { width: name.length } : {}) },
});
const label = (
  recordId: string,
  hlc: HLCTimestamp,
  { value = "v", recordType = JPEG, gone = false } = {},
): RecordLabel => ({
  recordId: recordId as StarkeepId,
  appId: "photos",
  key: "album",
  value,
  recordType,
  createdAt: hlc,
  updatedAt: hlc,
  deletedAt: gone ? hlc : null,
});
const row = (
  table: "todos" | "members",
  hlc: HLCTimestamp,
  values: Record<string, unknown>,
): AppSyncableRowEntry => ({
  timestamp: hlc,
  appId: "app",
  table,
  op: "insert",
  row: { ...values, updated_at: serializeHLC(hlc), node_id: hlc.nodeId, deleted_at: null },
});

/** The caller skipped every change of `other`: its position lies above them. */
const PAST = { laptop: at(1), other: at(500, "other") };
const everything = (response: SyncExchangeResponse) => ({
  records: response.records,
  labels: response.labels ?? [],
  rows: response.appSyncableRows ?? [],
});
const NOTHING = { records: [], labels: [], rows: [] };

/** What the cloud holds, each entry newer than the one that a caller pushes. */
async function seedCloud(): Promise<void> {
  await send("drive", {
    records: [
      record("photo", at(100, "other"), "newer photo"),
      record("note", at(101, "other"), "newer note", NOTE),
    ],
    labels: [
      label("photo", at(110, "other"), { gone: true }),
      label("note", at(111, "other"), { recordType: NOTE, gone: true }),
    ],
  });
  await send("app", {
    appSyncableRows: [
      row("todos", at(120, "other"), { id: "a", title: "newer", due: "2026-05-01T00:00:00.000Z" }),
      row("members", at(121, "other"), { album: "x", photo: 1, note: "newer" }),
      row("members", at(122, "other"), { album: "y", photo: 2, note: "newer" }),
      row("members", at(123, "other"), { album: "x", photo: 2, note: "not pushed" }),
    ],
  });
}

describe("the version that won comes back", () => {
  beforeEach(seedCloud);

  it("for a record with its metadata, a removed label and app rows", async () => {
    const drive = await send("drive", {
      records: [record("photo", at(1), "older")],
      labels: [label("photo", at(1))],
      watermarks: PAST,
    });
    expect(drive.records).toMatchObject([
      { originalFilename: "newer photo", updatedAt: at(100, "other"), metadata: { width: 5 } },
    ]);
    expect(drive.labels).toMatchObject([{ recordId: "photo", deletedAt: at(110, "other") }]);

    const app = await send("app", {
      appSyncableRows: [
        row("todos", at(1), { id: "a", title: "older", due: null }),
        row("members", at(1), { album: "x", photo: 1, note: "older" }),
        row("members", at(1), { album: "y", photo: 2, note: "older" }),
      ],
      watermarks: PAST,
    });
    const names = app.appSyncableRows!.map(({ table, row: r }) => [
      table,
      r!["title"] ?? r!["note"],
    ]);
    expect(names).toEqual([
      ["todos", "newer"],
      ["members", "newer"],
      ["members", "newer"],
    ]);
  });

  it("for app rows in the order of the push, because the first ones get a place first", async () => {
    const photos = Array.from({ length: 60 }, (_, i) => i);
    const rows = (order: number[], second: number, node?: string) =>
      order.map((photo, i) => row("members", at(second + i, node), { album: "z", photo }));
    await send("app", { appSyncableRows: rows(photos, 200, "other") });
    const { appSyncableRows } = await send("app", {
      appSyncableRows: rows(photos.toReversed(), 2),
      watermarks: PAST,
    });
    expect(appSyncableRows!.map((r) => Number(r.row!["photo"]))).toEqual(photos.toReversed());
  });

  it("and never an equal version, an older one, or one that nobody pushed", async () => {
    const drive = await send("drive", {
      records: [
        record("photo", at(100, "other"), "newer photo"),
        record("note", at(200), "a new edit", NOTE),
      ],
      labels: [label("photo", at(110, "other"), { gone: true })],
      watermarks: { ...PAST, laptop: at(300) },
    });
    expect(everything(drive)).toEqual(NOTHING);
    const app = await send("app", {
      appSyncableRows: [
        row("members", at(121, "other"), { album: "x", photo: 1, note: "newer" }),
        row("members", at(200), { album: "y", photo: 2, note: "a new edit" }),
      ],
      watermarks: { ...PAST, laptop: at(300) },
    });
    expect(everything(app)).toEqual(NOTHING);
  });

  it("only at or below the caller's position, so that the position never rises over a gap", async () => {
    // The page holds one row. The pushed rows' versions lie behind it.
    for (const watermarks of [
      { laptop: at(1), other: at(99, "other") },
      // A writer without a position: the scan starts at its first change.
      { laptop: at(1) },
    ]) {
      const { records, labels } = await send("drive", {
        records: [record("note", at(1), "older", NOTE)],
        labels: [label("note", at(1), { recordType: NOTE })],
        watermarks,
        limit: 1,
      });
      expect([records.map((r) => r.id), labels]).toEqual([["photo"], []]);
    }
    const app = await send("app", {
      appSyncableRows: [row("members", at(1), { album: "y", photo: 2, note: "older" })],
      watermarks: { laptop: at(1), other: at(121, "other") },
      limit: 1,
    });
    expect(app.appSyncableRows).toMatchObject([{ timestamp: at(122, "other") }]);
    expect(app.hasMore).toBe(true);
  });

  it("not at all when a read of the versions fails, and the exchange still answers", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(AuroraDsqlDatabaseAdapter.prototype, "getLabels").mockRejectedValue(new Error("no"));
    const drive = await send("drive", { labels: [label("photo", at(1))], watermarks: PAST });
    expect(everything(drive)).toEqual(NOTHING);
    expect(drive.responderWatermarks).toMatchObject({ other: at(111, "other") });
  });
});

describe("the answer holds only what the caller may read", () => {
  beforeEach(seedCloud);
  const PHOTOS_ONLY = { types: [JPEG] };
  /** Every pushed entry loses to the cloud's version. */
  const olderCommon = {
    records: [record("photo", at(1), "older")],
    labels: [label("photo", at(1))],
  };
  const olderRows = [
    row("todos", at(1), { id: "a", title: "older", due: null }),
    row("members", at(1), { album: "x", photo: 1, note: "older" }),
  ];

  it.each<[string, Caller]>([
    ["a member's computer", {}],
    ["an app that may read photos only", PHOTOS_ONLY],
  ])("each row also stands in the answer to an empty request, for %s", async (_name, caller) => {
    const pushed = everything(await send("drive", { ...olderCommon, watermarks: PAST }, caller));
    const scanned = everything(await send("drive", {}, caller));
    expect([pushed.records.length, pushed.labels.length]).toEqual([1, 1]);
    for (const r of pushed.records) expect(scanned.records).toContainEqual(r);
    for (const l of pushed.labels) expect(scanned.labels).toContainEqual(l);

    const rows = everything(
      await send("app", { appSyncableRows: olderRows, watermarks: PAST }, caller),
    ).rows;
    const allRows = everything(await send("app", {}, caller)).rows;
    expect(rows).toHaveLength(2);
    // The hidden column stays outside the row, as in a scan.
    for (const r of rows) expect(allRows).toContainEqual(r);
  });

  // The route refuses these pushes (`mobilePushRefusal`). The scope of the
  // reads has to hold without it.
  it("[SYNC-732] no record, metadata or label of a type that the app may not read", async () => {
    // With its true type, and with a type that the app may read.
    for (const type of [NOTE, JPEG]) {
      const labels = await send(
        "drive",
        { labels: [label("note", at(1), { recordType: type })], watermarks: PAST },
        PHOTOS_ONLY,
      );
      expect(everything(labels)).toEqual(NOTHING);
      const records = await send(
        "drive",
        { records: [record("note", at(1), "older", type)], watermarks: PAST },
        PHOTOS_ONLY,
      ).then(everything, (err: Error) => err.message);
      expect(JSON.stringify(records)).not.toMatch(/newer note|"note"/);
    }
  });

  it("nothing of a type that the app could read when it got the record", async () => {
    const push = { records: olderCommon.records, watermarks: PAST };
    expect((await send("drive", push, PHOTOS_ONLY)).records).toHaveLength(1);
    const after = await send("drive", push, { types: [NOTE] }).then(
      everything,
      (err: Error) => err.message,
    );
    expect(JSON.stringify(after)).not.toContain("newer photo");
  });

  it("nothing of another member with the same IDs", async () => {
    const ben = { member: "ben" };
    const drive = await send("drive", { labels: olderCommon.labels, watermarks: PAST }, ben);
    expect(everything(drive)).toEqual(NOTHING);
    const records = await send(
      "drive",
      { records: olderCommon.records, watermarks: PAST },
      ben,
    ).then(everything, (err: Error) => err.message);
    expect(JSON.stringify(records)).not.toContain("newer photo");
    const app = await send("app", { appSyncableRows: olderRows, watermarks: PAST }, ben);
    expect(everything(app)).toEqual(NOTHING);
  });

  it("no row of another app, and no row for an entry without its whole key", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const entry = row("members", at(1), { album: "x", photo: 1, note: "older" });
    const { photo: _photo, ...partial } = entry.row!;
    for (const pushed of [
      { ...entry, appId: "elsewhere" },
      { ...entry, row: partial, where: { album: "x" } },
    ]) {
      const answer = await send("app", { appSyncableRows: [pushed], watermarks: PAST });
      expect(everything(answer)).toEqual(NOTHING);
      expect(answer.haltedAuthors).toEqual(["laptop"]);
    }
  });

  it("no record or label on an app's channel", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const answer = await send("app", { ...olderCommon, watermarks: PAST });
    expect(everything(answer)).toEqual(NOTHING);
  });
});

describe("the statements of a page", () => {
  const PAGE = 60;
  const page = <T>(make: (i: number) => T): T[] => Array.from({ length: PAGE }, (_, i) => make(i));
  const pushes = {
    records: (s: number, node?: string) => ({
      records: page((i) => record(`r${i}`, at(s + i, node), "photo")),
    }),
    labels: (s: number, node?: string) => ({
      labels: page((i) => label("r", at(s + i, node), { value: `v${i}` })),
    }),
    members: (s: number, node?: string) => ({
      appSyncableRows: page((i) => row("members", at(s + i, node), { album: "x", photo: i })),
    }),
  };

  it.each([
    // The merge has read the held records already. A record that lost costs one
    // read of its category's metadata, and the scan reads the second writer.
    ["records", "drive", { equal: 0, beaten: 2 }],
    ["labels", "drive", { equal: 1, beaten: 1 }],
    // One read for the versions, and one for each 25 rows.
    ["members", "app", { equal: 1, beaten: 1 + 3 }],
  ] as const)("%s cost few statements more for the answer", async (kind, channel, more) => {
    const older = pushes[kind](1);
    const watermarks = { laptop: at(499), other: at(499, "other") };
    /** The statements of a push of the older rows, and how many rows come back. */
    const push = async () => {
      const { records, labels, rows } = everything(await send(channel, { ...older, watermarks }));
      return { statements: statements.length, rows: records.length + labels.length + rows.length };
    };
    await send(channel, older);
    const applier: { readRows?: unknown } = DsqlAppSyncableApplier.prototype;
    const { readRows } = applier;
    const getLabels = vi
      .spyOn(AuroraDsqlDatabaseAdapter.prototype, "getLabels")
      .mockResolvedValue([]);
    applier.readRows = undefined;
    const withoutAnswer = await push();
    applier.readRows = readRows;
    getLabels.mockRestore();

    expect(await push()).toEqual({ statements: withoutAnswer.statements + more.equal, rows: 0 });
    await send(channel, pushes[kind](200, "other"));
    expect(await push()).toEqual({
      statements: withoutAnswer.statements + more.beaten,
      rows: PAGE,
    });

    // A page whose rows all win reads nothing for the answer.
    const reads = [
      vi.spyOn(AuroraDsqlDatabaseAdapter.prototype, "getLabels"),
      vi.spyOn(DsqlAppSyncableApplier.prototype, "readRows"),
    ];
    await send(channel, { ...pushes[kind](600), watermarks });
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });
});

describe("the memory of an answer", () => {
  /** Two texts of this length fit into an answer. */
  const LARGE = (MAX_ANSWER_BYTES * 19) / 40;
  const isFullRead = (text: string) =>
    /^select "app_data"\."app__members"\.\* from .* join unnest\(/.test(text);

  /** Another writer edits rows with these texts, and a push of older rows loses. */
  async function lose(notes: readonly (string | undefined)[]) {
    const entry = (i: number, hlc: HLCTimestamp, note?: string) =>
      row("members", hlc, { album: "x", photo: i, ...(note === undefined ? {} : { note }) });
    for (const [i, note] of notes.entries()) {
      await send("app", { appSyncableRows: [entry(i, at(200 + i, "other"), note)] });
    }
    const answer = await send("app", {
      appSyncableRows: [
        ...notes.map((note, i) => entry(i, at(1 + i), note && "older")),
        // A newer row, so that the cloud's position covers the rows that lost.
        entry(notes.length, at(150), notes[0] && "new"),
      ],
      watermarks: { ...PAST, laptop: at(150) },
    });
    /** The length of each text, for each read of whole rows. */
    const groups = brought
      .filter((_, i) => isFullRead(statements[i]!))
      .map((read) => read.map((r) => String(r["note"]).length));
    const back = answer.appSyncableRows!.map((r) => Number(r.row!["photo"]));
    return { answer, groups, back };
  }

  it("holds as many large rows as fit, and reads one more", async () => {
    const { answer, groups, back } = await lose(Array.from({ length: 6 }, () => "x".repeat(LARGE)));
    expect(groups).toEqual([[LARGE, LARGE], [LARGE]]);
    expect(back).toEqual([0, 1]);
    // The caller sends the rows from the third one on again.
    expect(answer.hasMore).toBe(true);
    expect(answer.responderWatermarks["laptop"]!.wallTime).toBeLessThan(at(3).wallTime);
  });

  it("reads small rows 25 at a time, also around a large one", async () => {
    const small = Array.from({ length: 30 }, () => "small");
    const { groups, back } = await lose([...small, "x".repeat(LARGE), ...small]);
    expect(groups.map((group) => group.length)).toEqual([25, 25, 11]);
    expect(back).toHaveLength(61);
  });

  it("reads no group that is larger than the room of the answer", async () => {
    const long = (MAX_ANSWER_BYTES * 9) / 40;
    const longest = (MAX_ANSWER_BYTES * 3) / 8;
    const sizes = [long, 5, longest, long, 5, long, 5];
    const { groups, back } = await lose(sizes.map((size) => "x".repeat(size)));
    expect(groups).toEqual([[long, 5, longest, long, 5], [long]]);
    expect(back).toEqual([0, 1, 2, 3, 4]);
  });

  it("holds rows of a table that lacks a column that the app declares", async () => {
    // An update of the app names a new field in the registry before the table has its column.
    await pg.exec("ALTER TABLE app_data.app__members DROP COLUMN note");
    const { groups, back } = await lose([undefined, undefined, undefined]);
    expect(back).toEqual([0, 1, 2]);
    expect(groups.map((group) => group.length)).toEqual([3]);
  });

  it("counts two bytes for each byte of a blob, which the driver gets as text", async () => {
    await pg.exec("ALTER TABLE app_data.app__members ADD COLUMN data BYTEA");
    before = async (text) => {
      if (!text.includes("row_to_json")) return;
      await pg.query(
        `UPDATE app_data.app__members SET data = decode(repeat('00', ${LARGE / 2}), 'hex')`,
      );
    };
    const { groups } = await lose(["a", "b", "c"]);
    expect(groups.map((group) => group.length)).toEqual([2, 1]);
  });

  it("stops at a row that grew after the read of the sizes", async () => {
    let reads = 0;
    before = async (text) => {
      if (!isFullRead(text)) return;
      reads += 1;
      if (reads > 1) return;
      await pg.query(
        `UPDATE app_data.app__members SET note = repeat('y', ${LARGE}) WHERE photo < 6`,
      );
    };
    const { answer, back } = await lose(Array.from({ length: 6 }, () => "small"));
    expect(back).toEqual([0, 1]);
    expect(answer.hasMore).toBe(true);
  });

  it("leaves out a row that gets a version beyond the caller's position after that read", async () => {
    before = async (text) => {
      if (!isFullRead(text)) return;
      const beyond = serializeHLC(at(900, "other"));
      await pg.query(`UPDATE app_data.app__members SET updated_at = $1 WHERE photo = 0`, [beyond]);
    };
    const { back } = await lose(["first", "second"]);
    expect(back).toEqual([1]);
  });

  it.each([
    ["in the store", "x".repeat(MAX_ANSWER_BYTES + 1)],
    [
      "only in the reply, where a quotation mark takes four bytes",
      '"'.repeat((MAX_ANSWER_BYTES * 11) / 40),
    ],
  ])("passes over a row that is larger than an answer %s", async (_name, note) => {
    const { answer, back } = await lose(["first", note, "last"]);
    expect(back).toEqual([0, 2]);
    expect(answer.hasMore).toBe(false);
  });
});
