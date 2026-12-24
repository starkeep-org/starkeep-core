/**
 * Views of another person's library (STA-461): who a stored row admits, what
 * two lists open together, and the closed list of reads. The statements run on
 * a real Postgres in `integration/library-views.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@starkeep/common-data-api";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import {
  __resetLibraryViewsForTests,
  findLibraryView,
  forgetViewsOf,
  LIBRARY_VIEWS_TTL_MS,
  LibraryViewsUnavailable,
  offerOfManifest,
  overlapOf,
  readViewRows,
  viewAddress,
  viewRead,
  type AskedView,
  type LibraryView,
  type ViewOffer,
  type ViewRequest,
} from "../src/library-views.js";

const VIEW = "11111111-1111-4111-8111-111111111111";
const OTHER_VIEW = "22222222-2222-4222-8222-222222222222";

const captions = {
  name: "image_enriched",
  columns: ["record_id", "caption"],
  recordColumn: "record_id",
  onlyWhere: {},
};
const albums = {
  name: "albums",
  columns: ["album_id", "title"],
  recordColumn: null,
  onlyWhere: { deleted: false },
};
const OFFER: ViewOffer = {
  categories: ["image", "video"],
  labelKeys: ["album"],
  tables: [captions, albums],
};

/** Photos' manifest as the installer stores it. */
function manifest(change: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: "photos",
    infraRequirements: {
      fileAccess: [
        { types: ["image/jpeg", "image/png"], access: "readwrite" },
        { types: ["video/mp4"], access: "read" },
      ],
      libraryViews: {
        consent: { library: "photos", extras: "captions and albums" },
        labelKeys: ["album"],
        tables: [
          { name: "image_enriched", columns: ["record_id", "caption"], recordColumn: "record_id" },
          { name: "albums", columns: ["album_id", "title"], onlyWhere: { deleted: false } },
        ],
      },
      ...change,
    },
  });
}

describe("what a stored manifest offers", () => {
  it("reads Photos' list with the categories of its file types", () => {
    expect(offerOfManifest(manifest())).toEqual(OFFER);
  });

  it("offers nothing without the entry, and for a manifest in another form", () => {
    const list = { labelKeys: ["album"], tables: [{ name: "albums", columns: ["album_id"] }] };
    const broken: unknown[] = [
      undefined,
      null,
      "",
      "{",
      "null",
      "[]",
      manifest({ libraryViews: undefined }),
      manifest({ libraryViews: true }),
      manifest({ libraryViews: { ...list, labelKeys: "album" } }),
      manifest({ libraryViews: { ...list, tables: {} } }),
      manifest({ libraryViews: { ...list, tables: [{ name: "albums", columns: [] }] } }),
      manifest({ libraryViews: { ...list, tables: [{ name: 'a" --', columns: ["id"] }] } }),
      manifest({ libraryViews: { ...list, tables: [{ name: "a", columns: ['id", "x'] }] } }),
      manifest({ libraryViews: { tables: [{ name: "a", columns: ["id"], recordColumn: 1 }] } }),
      manifest({
        libraryViews: { tables: [{ name: "a", columns: ["id"], onlyWhere: { d: {} } }] },
      }),
      manifest({ fileAccess: [{ types: [1] }] }),
    ];
    for (const stored of broken) expect(offerOfManifest(stored), String(stored)).toBeNull();
  });
});

describe("what two lists open together", () => {
  it("opens the same as one list that did not change", () => {
    expect(overlapOf(OFFER, OFFER)).toEqual(OFFER);
  });

  it("closes what either list leaves out", () => {
    const wider: ViewOffer = {
      categories: ["image", "video", "document"],
      labelKeys: ["album", "faces"],
      tables: [
        { ...captions, columns: ["record_id", "caption", "title"] },
        albums,
        { name: "notes", columns: ["id"], recordColumn: null, onlyWhere: {} },
      ],
    };
    // The app offers more after an update, and the other way round, less.
    expect(overlapOf(OFFER, wider)).toEqual(OFFER);
    expect(overlapOf(wider, OFFER)).toEqual(OFFER);
    expect(overlapOf(OFFER, { categories: [], labelKeys: [], tables: [] })).toEqual({
      categories: [],
      labelKeys: [],
      tables: [],
    });
  });

  it("keeps the narrower way to a table", () => {
    const tables = (a: object, b: object) =>
      overlapOf(
        { ...OFFER, tables: [{ ...captions, ...a }] },
        { ...OFFER, tables: [{ ...captions, ...b }] },
      ).tables;
    // One record at a time wins over a list of all rows, from either side.
    expect(tables({ recordColumn: null }, {})).toEqual([captions]);
    expect(tables({}, { recordColumn: null })).toEqual([captions]);
    expect(tables({}, { recordColumn: "caption" })).toEqual([]);
    // Both conditions hold, and two values of one column meet no row.
    expect(tables({ onlyWhere: { a: 1 } }, { onlyWhere: { b: 2 } })[0]!.onlyWhere).toEqual({
      a: 1,
      b: 2,
    });
    expect(tables({ onlyWhere: { deleted: false } }, { onlyWhere: { deleted: true } })).toEqual([]);
    expect(tables({ columns: ["title"] }, {})).toEqual([]);
  });
});

type Row = Record<string, unknown>;

describe("who a view admits", () => {
  let rows: Row[];
  let errors: Error[];
  let reads: number;
  /** A database that ignores what the statement asks for and answers every row. */
  const open = async (): Promise<DatabaseClient> => ({
    async query() {
      reads += 1;
      const error = errors.shift();
      if (error) throw error;
      return { rows };
    },
    async end() {},
  });
  const row = (change: Row = {}): Row => ({
    id: VIEW,
    owner_user_id: "ada",
    viewer_user_id: "bob",
    app_id: "photos",
    opens: JSON.stringify(OFFER),
    manifest: manifest(),
    ...change,
  });
  const asked: AskedView = { viewId: VIEW, viewerId: "bob", appId: "photos" };

  beforeEach(() => {
    rows = [row()];
    errors = [];
    reads = 0;
    __resetLibraryViewsForTests();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("opens the owner's library for the viewer, with the list of the row", async () => {
    expect(await findLibraryView(asked, open)).toEqual({ ...asked, ownerId: "ada", opens: OFFER });
  });

  it("admits nobody through a row of other people, of another app or of an invitation", async () => {
    const wrong: Row[] = [
      { id: OTHER_VIEW },
      { viewer_user_id: "cleo" },
      { viewer_user_id: null },
      { viewer_user_id: "" },
      { app_id: "drive" },
      { owner_user_id: null },
      { opens: null },
      { opens: "{}" },
      { manifest: null },
      { manifest: manifest({ libraryViews: undefined }) },
    ];
    for (const change of wrong) {
      rows = [row(change)];
      expect(await findLibraryView(asked, open), JSON.stringify(change)).toBeNull();
    }
    // The same row opens as soon as it is right, so no refusal stays in memory.
    rows = [row()];
    expect(await findLibraryView(asked, open)).not.toBeNull();
    // A person without an ID never matches a row without one.
    rows = [row({ viewer_user_id: "" })];
    expect(await findLibraryView({ ...asked, viewerId: "" }, open)).toBeNull();
  });

  it("asks nothing for an ID in another form", async () => {
    for (const viewId of ["", "accept", "x' OR 1=1", VIEW.toUpperCase().replace("1", "A")]) {
      expect(await findLibraryView({ ...asked, viewId }, open), viewId).toBeNull();
    }
    expect(reads).toBe(0);
  });

  it("agrees with a plain second version of the rule on 1,000 random tables", async () => {
    vi.useRealTimers();
    let seed = 461;
    const pick = <T>(values: readonly T[]): T => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return values[Math.floor((seed / 2_147_483_648) * values.length)]!;
    };
    const people = ["ada", "bob", "cleo"];
    const ids = [VIEW, OTHER_VIEW, "33333333-3333-4333-8333-333333333333"];
    let opened = 0;
    for (let round = 0; round < 1_000; round++) {
      const table = Array.from({ length: pick([0, 1, 2, 3]) }, () =>
        row({
          id: pick(ids),
          owner_user_id: pick(people),
          viewer_user_id: pick([...people, null]),
          app_id: pick(["photos", "notes"]),
        }),
      );
      const ask = { viewId: pick(ids), viewerId: pick(people), appId: pick(["photos", "notes"]) };
      // The answer of a database whose filter failed: any one row of the table.
      rows = table.length === 0 ? [] : [pick(table)];
      const expected = rows.find(
        (r) => r.id === ask.viewId && r.viewer_user_id === ask.viewerId && r.app_id === ask.appId,
      );
      __resetLibraryViewsForTests();
      const view = await findLibraryView(ask, open);
      expect(view?.ownerId ?? null).toBe(expected?.owner_user_id ?? null);
      if (view) opened += 1;
    }
    expect(opened).toBeGreaterThan(10);
  });

  it("keeps a view for two minutes from before the read, and no longer", async () => {
    await findLibraryView(asked, open);
    rows = [];
    vi.setSystemTime(Date.now() + LIBRARY_VIEWS_TTL_MS - 1);
    expect(await findLibraryView(asked, open)).not.toBeNull();
    expect(reads).toBe(1);
    vi.setSystemTime(Date.now() + 1);
    expect(await findLibraryView(asked, open)).toBeNull();
  });

  it("never answers one person, app or ID from the memory of another", async () => {
    await findLibraryView(asked, open);
    for (const change of [{ viewerId: "cleo" }, { appId: "notes" }, { viewId: OTHER_VIEW }]) {
      expect(await findLibraryView({ ...asked, ...change }, open)).toBeNull();
    }
    expect(reads).toBe(4);
  });

  it("forgets a view at once when either person's views are forgotten", async () => {
    for (const person of ["ada", "bob"]) {
      rows = [row()];
      await findLibraryView(asked, open);
      rows = [];
      forgetViewsOf(["cleo"]);
      expect(await findLibraryView(asked, open)).not.toBeNull();
      forgetViewsOf([person]);
      expect(await findLibraryView(asked, open), person).toBeNull();
    }
  });

  it("opens nothing when the database does not answer, also after the memory ran out", async () => {
    await findLibraryView(asked, open);
    vi.setSystemTime(Date.now() + LIBRARY_VIEWS_TTL_MS);
    errors = [new Error("Connection terminated")];
    await expect(findLibraryView(asked, open)).rejects.toBeInstanceOf(LibraryViewsUnavailable);
    const silent = () => new Promise<DatabaseClient>(() => {});
    await expect(findLibraryView(asked, silent, { waitMs: 5 })).rejects.toBeInstanceOf(
      LibraryViewsUnavailable,
    );
    expect(await findLibraryView(asked, open)).not.toBeNull();
  });
});

const view: LibraryView = {
  viewId: VIEW,
  viewerId: "bob",
  appId: "photos",
  ownerId: "ada",
  opens: OFFER,
};
const get = (path: string, query: ViewRequest["query"] = {}) =>
  viewRead({ method: "GET", path, query, body: "" }, view);
const post = (path: string, body: unknown) =>
  viewRead(
    {
      method: "POST",
      path,
      query: {},
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    view,
  );
/** The status of a refusal, or the read. */
const statusOf = (work: () => unknown) => {
  try {
    return work();
  } catch (err) {
    if (err instanceof ApiError) return err.statusCode;
    throw err;
  }
};

describe("the address of a view", () => {
  it("splits an address below a view, and nothing else", () => {
    expect(viewAddress(`/data/library-views/${VIEW}/records`)).toEqual({
      viewId: VIEW,
      path: "/records",
    });
    expect(viewAddress(`/data/library-views/${VIEW}/app-rows/albums`)?.path).toBe(
      "/app-rows/albums",
    );
    for (const path of [
      "/data/library-views",
      "/data/library-views/",
      "/data/library-views/accept",
      `/data/library-views/${VIEW}`,
      "/data/library-views//records",
      `/data/library-viewsx/${VIEW}/records`,
      "/data/records",
    ]) {
      expect(viewAddress(path), path).toBeNull();
    }
  });
});

describe("the closed list of reads", () => {
  const ORIGINALS = { parent_id: { is: null } };

  it("reads the list, one record, the records of albums and the sizes", () => {
    const where = (id?: unknown) => JSON.stringify({ ...(id ? { id } : {}), ...ORIGINALS });
    const labelApps = "photos";
    expect(
      get("/records", {
        limit: "100",
        include: "metadata,labels",
        notLabel: "photos/derived",
        order: "captured_at.desc,created_at.desc",
        page_token: "t",
      }),
    ).toEqual({
      kind: "records",
      query: {
        where: where(),
        labelApps,
        limit: "100",
        include: "metadata,labels",
        notLabel: "photos/derived",
        order: "captured_at.desc,created_at.desc",
        page_token: "t",
      },
    });
    expect(get("/records", { where: '{"id":"r1"}' })).toEqual({
      kind: "records",
      query: { where: where("r1"), labelApps },
    });
    expect(get("/records", { label: "photos/album" })).toEqual({
      kind: "records",
      query: { where: where(), labelApps, label: "photos/album" },
    });
    expect(
      get("/records", {
        where: '{"id":{"in":["r1","r2"]}}',
        include: "metadata,stand-in-urls",
        variant: "photos/derived",
      }),
    ).toEqual({
      kind: "records",
      query: {
        where: where({ in: ["r1", "r2"] }),
        labelApps,
        include: "metadata,stand-in-urls",
        variant: "photos/derived",
      },
    });
  });

  it("refuses every other parameter and value of the list", () => {
    const refused: ViewRequest["query"][] = [
      { deleted: "only" },
      { deleted: "include" },
      { aggregate: '{"n":{"fn":"count"}}' },
      { select: "id" },
      { join: "x" },
      { updated_after: "2026-01-01T00:00:00.000Z" },
      { labelValue: "ada" },
      { labelApps: "drive" },
      { anything: "" },
      { label: "photos/faces" },
      { label: "drive/album" },
      { label: "album" },
      { notLabel: "photos/faces" },
      { variant: "photos/crop" },
      { variant: "drive/derived" },
      { order: "size_bytes.desc" },
      { include: "stand-ins" },
      { include: "metadata,stand-ins" },
      { include: "" },
      { where: "{" },
      { where: "{}" },
      { where: '["id"]' },
      { where: '{"type":"application/pdf"}' },
      { where: '{"id":"r1","parent_id":"r2"}' },
      { where: '{"parent_id":{"is":null}}' },
      { where: '{"id":{"ne":"r1"}}' },
      { where: '{"id":{"in":{"table":"x","select":"id"}}}' },
      { where: '{"id":{"in":[]}}' },
      { where: '{"id":{"in":[1]}}' },
      { where: '{"id":{"in":["r1"],"ne":"r2"}}' },
      { where: '{"id":""}' },
      { where: JSON.stringify({ id: { in: Array.from({ length: 101 }, (_, i) => `r${i}`) } }) },
    ];
    for (const query of refused) {
      expect(
        statusOf(() => get("/records", query)),
        JSON.stringify(query),
      ).toBe(400);
    }
  });

  it("reads the changes with the known fields alone", () => {
    const body = { since: "v", limit: 50, include: ["metadata", "labels"] };
    expect(post("/records/changes", { ...body, notLabel: "photos/derived" })).toEqual({
      kind: "changes",
      body: JSON.stringify({ ...body, notLabel: "photos/derived" }),
    });
    for (const refused of [
      { deleted: "only" },
      { notLabel: "photos/faces" },
      { include: ["stand-ins"] },
      { include: "metadata" },
      [],
      "",
      "null",
    ]) {
      const status = statusOf(() => post("/records/changes", refused));
      expect(status, JSON.stringify(refused)).toBe(400);
    }
  });

  it("hands out links for at most 100 records and one hour", () => {
    const links = (body: unknown) => post("/records/file-urls", body);
    expect(links({ ids: ["r1"] })).toEqual({ kind: "file-urls", ids: ["r1"], expiresIn: 3_600 });
    expect(links({ ids: ["r1"], expiresIn: 21_600 })).toMatchObject({ expiresIn: 3_600 });
    expect(links({ ids: ["r1"], expiresIn: 60 })).toMatchObject({ expiresIn: 60 });
    for (const refused of [
      {},
      { ids: [] },
      { ids: "r1" },
      { ids: [1] },
      { ids: ["r1"], expiresIn: "60" },
      { ids: ["r1"], disposition: "attachment" },
      { ids: Array.from({ length: 101 }, (_, i) => `r${i}`) },
    ]) {
      expect(
        statusOf(() => links(refused)),
        JSON.stringify(refused).slice(0, 80),
      ).toBe(400);
    }
  });

  it("reads one record's row, or a page of a table without records", () => {
    expect(get("/app-rows/image_enriched", { record: "r1" })).toEqual({
      kind: "app-rows",
      table: captions,
      recordId: "r1",
      pageToken: null,
    });
    expect(get("/app-rows/albums")).toMatchObject({ table: albums, recordId: null });
    expect(get("/app-rows/albums", { page_token: "t" })).toMatchObject({ pageToken: "t" });
    const refused: Array<[string, ViewRequest["query"]]> = [
      ["image_enriched", {}],
      ["image_enriched", { record: "" }],
      ["image_enriched", { page_token: "t" }],
      ["image_enriched", { record: "r1", select: "title" }],
      ["albums", { record: "r1" }],
      ["albums", { where: '{"deleted":true}' }],
      ["albums", { select: "deleted" }],
      ["albums", { join: "[]" }],
      ["albums", { order: "title" }],
      ["albums", { aggregate: "{}" }],
      ["albums", { limit: "500" }],
    ];
    for (const [table, query] of refused) {
      const status = statusOf(() => get(`/app-rows/${table}`, query));
      expect(status, `${table} ${JSON.stringify(query)}`).toBe(400);
    }
  });

  it("knows no other method, path or table", () => {
    const unknown: Array<[string, string]> = [
      ["POST", "/records"],
      ["DELETE", "/records"],
      ["GET", "/records/"],
      ["GET", "/records/r1"],
      ["DELETE", "/records/r1"],
      ["GET", "/records/changes"],
      ["GET", "/records/file-urls"],
      ["POST", "/records/r1/metadata"],
      ["POST", "/records/r1/restore"],
      ["GET", "/records/r1/file-url"],
      ["GET", "/types"],
      ["GET", "/trash"],
      ["GET", "/labels"],
      ["POST", "/labels"],
      ["GET", "/public-shares"],
      ["POST", "/files"],
      ["GET", "/app-rows"],
      ["GET", "/app-rows/"],
      ["GET", "/app-rows/notes"],
      ["GET", "/app-rows/albums/x"],
      ["GET", "/app-rows/constructor"],
      ["POST", "/app-rows/albums"],
      ["PATCH", "/app-rows/albums"],
      ["DELETE", "/app-rows/albums"],
      ["GET", "/app-data/db/albums"],
      ["get", "/records"],
      ["HEAD", "/records"],
    ];
    for (const [method, path] of unknown) {
      const answer = viewRead({ method, path, query: { record: "r1" }, body: "{}" }, view);
      expect(answer, `${method} ${path}`).toBeNull();
    }
    // The same call does open the list, so the nulls above say something.
    expect(get("/records")).not.toBeNull();
  });
});

describe("the rows of the app", () => {
  const reader = (rows: Row[], pageToken: string | null = null) => ({
    query: vi.fn(async () => ({ mode: "rows" as const, rows, pageToken })),
  });
  const read = (path: string, query: ViewRequest["query"]) => {
    const found = get(path, query);
    if (found?.kind !== "app-rows") throw new Error("no read of rows");
    return found;
  };

  it("drops a column that the engine answers and the list does not name", async () => {
    const source = reader([{ album_id: "a", title: "Rome", deleted: false, user_id: "ada" }], "t");
    expect(await readViewRows(read("/app-rows/albums", {}), source, async () => true)).toEqual({
      rows: [{ album_id: "a", title: "Rome" }],
      page_token: "t",
    });
    expect(source.query).toHaveBeenCalledWith("albums", {
      select: "album_id,title",
      where: '{"deleted":false}',
      limit: "100",
    });
  });

  it("asks for no row of a record that the view does not show", async () => {
    const source = reader([{ record_id: "r1", caption: "Hidden" }]);
    const one = read("/app-rows/image_enriched", { record: "r1" });
    expect(await readViewRows(one, source, async () => false)).toEqual({
      rows: [],
      page_token: null,
    });
    expect(source.query).not.toHaveBeenCalled();
    const shown = await readViewRows(one, source, async (id) => id === "r1");
    expect(shown.rows).toEqual([{ record_id: "r1", caption: "Hidden" }]);
  });

  it("never reads a table by record without a record", async () => {
    const source = reader([]);
    const all = { kind: "app-rows", table: captions, recordId: null, pageToken: null } as const;
    await expect(readViewRows(all, source, async () => true)).rejects.toThrow(/does not fit/);
    expect(source.query).not.toHaveBeenCalled();
  });
});
