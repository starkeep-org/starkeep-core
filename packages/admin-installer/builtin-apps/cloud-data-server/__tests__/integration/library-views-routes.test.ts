/**
 * Views of another person's library through the data server's own routes, with
 * three people on one real Postgres (STA-461, ACCESS-590 to ACCESS-607). Ada
 * lets Bob view her library in Photos, and Cleo has no part in it.
 */
import { generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { PGlite } from "@electric-sql/pglite";
import {
  createDataRecord,
  createHLCClock,
  type DataRecord,
  type RecordLabel,
} from "@starkeep/protocol-primitives";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { __resetAccountAppsForTests } from "../../src/account-apps.js";
import { __resetLibraryViewsForTests } from "../../src/library-views.js";
import { appCall, context, setCloudEnv, standInAws } from "../app-calls.js";
import { SYNC_HEADERS } from "../sync-headers.js";
import { installUserTokenFixture, mintTestUserToken } from "../user-token.js";
import {
  createAppNodeWatermarks,
  createCloudSchema,
} from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";

const VIEWS = "/data/library-views";
const DAY_MS = 86_400_000;
const PEOPLE = ["ada", "bob", "cleo"] as const;
type Person = (typeof PEOPLE)[number];

const TABLES = [
  {
    name: "image_enriched",
    columns: [
      { name: "record_id", type: "text", primaryKey: true, notNull: true },
      { name: "caption", type: "text" },
      { name: "title", type: "text" },
    ],
  },
  {
    name: "albums",
    columns: [
      { name: "album_id", type: "text", primaryKey: true, notNull: true },
      { name: "title", type: "text" },
      { name: "deleted", type: "boolean", notNull: true },
    ],
  },
  { name: "diary", columns: [{ name: "id", type: "text", primaryKey: true, notNull: true }] },
];
const CAPTIONS = {
  name: "image_enriched",
  columns: ["record_id", "caption"],
  recordColumn: "record_id",
};
const ALBUMS = { name: "albums", columns: ["album_id", "title"], onlyWhere: { deleted: false } };
const offer = (over: object = {}) => ({
  consent: { library: "photos", extras: "captions and albums" },
  labelKeys: ["album"],
  tables: [CAPTIONS, ALBUMS],
  ...over,
});
const manifestWith = (libraryViews?: object, types = ["image/jpeg", "image/png"]) =>
  JSON.stringify({
    id: "photos",
    infraRequirements: {
      fileAccess: [{ types, access: "readwrite" }],
      appSpecificSyncable: { tables: TABLES, files: false },
      ...(libraryViews ? { libraryViews } : {}),
    },
  });

let pg: PGlite;
let mod: typeof import("../../src/api-handler.js");
const tokens = {} as Record<Person, string>;
/** Every statement that reached the database. */
const sent: string[] = [];
let failing: RegExp | null = null;

/** One transaction at a time, because the test has one connection for all clients. */
let free: Promise<void> = Promise.resolve();
async function createClient(): Promise<DatabaseClient> {
  let release: (() => void) | null = null;
  return {
    async query(text, values) {
      if (failing?.test(text)) throw new Error("the database does not answer");
      if (/^begin/i.test(text)) {
        const before = free;
        free = new Promise((resolve) => (release = resolve));
        await before;
      }
      sent.push(text);
      try {
        const result = await pg.query(text, values as unknown[] | undefined);
        return { rows: result.rows as Record<string, unknown>[] };
      } finally {
        if (/^(commit|rollback)/i.test(text)) release?.();
      }
    },
    async end() {
      release?.();
    },
  };
}

beforeAll(async () => {
  setCloudEnv();
  standInAws();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  process.env.CLOUDFRONT_SIGNING_PARAM = "/teststack/signing";
  mockClient(SSMClient)
    .on(GetParameterCommand)
    .callsFake(async ({ Name }: { Name: string }) => ({
      Parameter: {
        Value: JSON.stringify(
          Name === "/teststack/signing"
            ? { keyPairId: "K1", domain: "cloud.example.com", privateKey }
            : { hmacSecret: "test-app-secret" },
        ),
      },
    }));
  for (const method of ["error", "warn", "log"] as const) {
    if (process.env.SHOW) continue;
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  await installUserTokenFixture();
  for (const sub of PEOPLE) {
    tokens[sub] = await mintTestUserToken({
      sub,
      email: `${sub}@example.com`,
      email_verified: true,
      "cognito:groups": ["starkeep-users"],
    });
  }
  pg = new PGlite();
  await pg.waitReady;
  mod = await import("../../src/api-handler.js");
  mod.__setDatabaseClientFactoryForTests({ createClient });
});

afterAll(async () => {
  mod.__setDatabaseClientFactoryForTests(null);
  await pg.close();
});

/** Forget what the container keeps in memory, as two minutes do. */
function forget(): void {
  __resetLibraryViewsForTests();
  __resetAccountAppsForTests();
}

async function install(manifest: string): Promise<void> {
  await pg.query(
    `INSERT INTO platform.app_registry (app_id, name, version, manifest)
     VALUES ('photos', 'Photos', '1.0.0', $1)
     ON CONFLICT (app_id) DO UPDATE SET manifest = EXCLUDED.manifest`,
    [manifest],
  );
}

beforeEach(async () => {
  forget();
  failing = null;
  free = Promise.resolve();
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  await pg.exec(`
    INSERT INTO platform.access_grants (app_id, type_id, access)
      VALUES ('photos', 'image/jpeg', 'readwrite'), ('photos', 'image/png', 'readwrite'),
             ('notes', 'image/jpeg', 'readwrite');
    INSERT INTO platform.app_label_keys (app_id, key)
      VALUES ('photos', 'album'), ('photos', 'faces'), ('photos', 'crop'), ('photos', 'derived'),
             ('notes', 'album');
    CREATE SCHEMA IF NOT EXISTS app_data;
    CREATE TABLE app_data.starkeep_drive___starkeep_byte_coverage (
      user_id text NOT NULL, node_id text NOT NULL, hlc text NOT NULL,
      PRIMARY KEY (user_id, node_id)
    );
    CREATE TABLE app_data.photos__image_enriched (
      user_id text NOT NULL, record_id text NOT NULL, caption text, title text,
      updated_at text NOT NULL, deleted_at text, node_id text NOT NULL,
      PRIMARY KEY (user_id, record_id)
    );
    CREATE TABLE app_data.photos__albums (
      user_id text NOT NULL, album_id text NOT NULL, title text, deleted boolean NOT NULL,
      updated_at text NOT NULL, deleted_at text, node_id text NOT NULL,
      PRIMARY KEY (user_id, album_id)
    );
    CREATE TABLE app_data.photos__diary (
      user_id text NOT NULL, id text NOT NULL,
      updated_at text NOT NULL, deleted_at text, node_id text NOT NULL,
      PRIMARY KEY (user_id, id)
    );
  `);
  for (const app of ["starkeep_drive", "photos"]) {
    await createAppNodeWatermarks(pg, `app_data.${app}__`);
  }
  await install(manifestWith(offer()));
  await pg.query(
    `INSERT INTO platform.app_syncable_namespaces (app_id, tables_json) VALUES ('photos', $1)`,
    [
      JSON.stringify(
        TABLES.map((t) => ({
          ...t,
          pkColumns: t.columns.filter((c) => "primaryKey" in c && c.primaryKey).map((c) => c.name),
        })),
      ),
    ],
  );
  sent.length = 0;
});

afterEach(() => {
  expect(mod.__takeOverlapRefusalsForTests()).toEqual([]);
});

interface CallOptions {
  query?: Record<string, string>;
  body?: object;
  app?: string;
  token?: string;
}

async function call(
  who: Person,
  method: string,
  path: string,
  { query, body, app = "photos", token }: CallOptions = {},
) {
  const event = appCall(app, method, path, token ?? tokens[who], body);
  event.headers = { ...event.headers, ...SYNC_HEADERS };
  const res = await mod.handler(
    { ...event, ...(query ? { queryStringParameters: query } : {}) },
    context,
  );
  return {
    status: res.statusCode,
    headers: res.headers ?? {},
    body: JSON.parse(res.body || "{}") as Record<string, any>,
  };
}

// --- The libraries -------------------------------------------------------------

let minute = 0;
const clock = createHLCClock({
  nodeId: "a-computer",
  wallClockFunction: () => Date.now() - 3_600_000 + minute * 1000,
});

function photo(who: Person, name: string, over: Partial<DataRecord> = {}): DataRecord {
  minute += 1;
  const contentHash = Buffer.from(`${who}-${name}`).toString("hex").padEnd(64, "0").slice(0, 64);
  const type = over.type ?? "image/jpeg";
  const category = type === "document/pdf" ? "document" : "image";
  const record = createDataRecord(
    {
      type,
      originAppId: "photos",
      contentHash,
      objectStorageKey: `common-data/${who}/${category}/${contentHash.slice(0, 2)}/${contentHash}`,
      mimeType: type,
      sizeBytes: 3,
      originalFilename: name,
      parentId: over.parentId ?? null,
    } as Parameters<typeof createDataRecord>[0],
    clock,
  );
  return { ...record, ...over };
}

async function send(who: Person, records: DataRecord[], labels: RecordLabel[] = []) {
  const res = await call(who, "POST", "/sync/exchange", {
    app: "starkeep-drive",
    body: { watermarks: {}, records, labels },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const label = (recordId: string, name: string, value: string): RecordLabel => {
  const [appId, key] = name.split("/") as [string, string];
  const now = clock.now();
  return {
    recordId,
    appId,
    key,
    value,
    recordType: "image/jpeg",
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  } as RecordLabel;
};

/** Ada's library: one photo with everything around it, and one of each kind that stays closed. */
async function adasLibrary() {
  const sea = photo("ada", "sea.jpg");
  const smaller = photo("ada", "sea-small.jpg", {
    parentId: sea.id,
    standInRole: "smaller",
    fidelity: 720,
  });
  const derived = photo("ada", "sea-poster.jpg", { parentId: sea.id });
  const crop = photo("ada", "sea-crop.jpg", { parentId: sea.id });
  const smallerCrop = photo("ada", "sea-crop-small.jpg", {
    parentId: crop.id,
    standInRole: "smaller",
    fidelity: 720,
  });
  const contract = photo("ada", "contract.pdf", { type: "document/pdf" });
  const removed = photo("ada", "removed.jpg");
  const deletedAt = clock.now();
  const all = [sea, smaller, derived, crop, smallerCrop, contract, removed];
  await send("ada", all, [
    label(sea.id, "photos/album", "rome"),
    label(sea.id, "photos/faces", "Grandma"),
    label(sea.id, "notes/album", "a note"),
    label(derived.id, "photos/derived", "poster"),
    label(crop.id, "photos/crop", "face"),
  ]);
  for (const [record, caption] of [
    [sea, "At the sea"],
    [crop, "A crop"],
    [contract, "A contract"],
    [removed, "Regrets"],
  ] as const) {
    const res = await call("ada", "POST", "/app-data/db/image_enriched", {
      body: { row: { record_id: record.id, caption, title: "Private title" } },
    });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  }
  await send("ada", [{ ...removed, updatedAt: deletedAt, deletedAt, version: 2 }]);
  for (const row of [
    { album_id: "rome", title: "Rome", deleted: false },
    { album_id: "gone", title: "Gone", deleted: true },
  ]) {
    const res = await call("ada", "POST", "/app-data/db/albums", { body: { row } });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  }
  return { sea, smaller, derived, crop, smallerCrop, contract, removed };
}

// --- A view --------------------------------------------------------------------

async function invite(owner: Person): Promise<{ id: string; code: string; expiresAt: number }> {
  const res = await call(owner, "POST", VIEWS);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { id: string; code: string; expiresAt: number };
}

const accept = (who: Person, code: string) =>
  call(who, "POST", `${VIEWS}/accept`, { body: { code } });

async function startView(owner: Person, viewer: Person): Promise<string> {
  const { code } = await invite(owner);
  const res = await accept(viewer, code);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.id as string;
}

/** The file names of the photo list of a view, or of the own library without one. */
async function names(who: Person, view?: string): Promise<string[]> {
  const path = view ? `${VIEWS}/${view}/records` : "/data/records";
  const res = await call(who, "GET", path);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.records as { original_filename: string }[]).map((r) => r.original_filename);
}

const closed = { status: 404, body: { code: "NO_LIBRARY_VIEW" } };
const rowsInTable = async () =>
  (await pg.query(`SELECT * FROM platform.library_views ORDER BY created_at_ms`)).rows as Record<
    string,
    unknown
  >[];

describe("an invitation", () => {
  it("answers a code for seven days, and lets nobody in until somebody accepts it (ACCESS-590)", async () => {
    await adasLibrary();
    const before = Date.now();
    const res = await call("ada", "POST", VIEWS);
    const { id, code, expiresAt } = res.body;
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt - before).toBeGreaterThanOrEqual(7 * DAY_MS);
    expect(expiresAt - before).toBeLessThan(7 * DAY_MS + 60_000);
    // Only the hash of the code is stored.
    expect(JSON.stringify(await rowsInTable())).not.toContain(code);

    const list = await call("ada", "GET", VIEWS);
    expect(list.body).toEqual({ given: [{ id, viewerEmail: null, expiresAt }], received: [] });
    expect(list.headers["Cache-Control"]).toBe("no-store");
    for (const who of ["bob", "cleo", "ada"] as const) {
      expect(await call(who, "GET", `${VIEWS}/${id}/records`), who).toMatchObject(closed);
    }
    expect((await call("bob", "GET", VIEWS)).body).toEqual({ given: [], received: [] });
  });

  it("needs an app that a cloud operator approved for views, and a confirmed address", async () => {
    const token = await mintTestUserToken({ sub: "ada", email: "ada@example.com" });
    expect((await call("ada", "POST", VIEWS, { token })).status).toBe(403);
    const { code } = await invite("ada");
    const asBob = await mintTestUserToken({ sub: "bob", email: "false@example.com" });
    const body = { code };
    expect((await call("bob", "POST", `${VIEWS}/accept`, { token: asBob, body })).status).toBe(403);
    expect((await call("ada", "POST", VIEWS, { app: "notes" })).status).toBe(403);
    await install(manifestWith());
    expect((await call("ada", "POST", VIEWS)).status).toBe(403);
    expect(await rowsInTable()).toHaveLength(1);
  });

  it("goes to the first of two people who accept it at once (ACCESS-591)", async () => {
    const { sea } = await adasLibrary();
    const { id, code } = await invite("ada");
    const answers = await Promise.all([accept("bob", code), accept("cleo", code)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 404]);
    const [winner, other] =
      answers[0]!.status === 200 ? (["bob", "cleo"] as const) : (["cleo", "bob"] as const);
    expect(await names(winner, id)).toEqual([sea.originalFilename]);
    expect(await call(other, "GET", `${VIEWS}/${id}/records`)).toMatchObject(closed);
    expect((await call("ada", "GET", VIEWS)).body).toEqual({
      given: [{ id, viewerEmail: `${winner}@example.com`, expiresAt: null }],
      received: [],
    });
  });

  it("answers the same for a used, an expired, a taken back and an unknown code (ACCESS-592)", async () => {
    const used = await invite("ada");
    await accept("bob", used.code);
    const expired = await invite("ada");
    await pg.query(`UPDATE platform.library_views SET code_expires_at_ms = $1 WHERE id = $2`, [
      Date.now() - 1,
      expired.id,
    ]);
    const takenBack = await invite("ada");
    expect((await call("ada", "DELETE", `${VIEWS}/${takenBack.id}`)).status).toBe(200);
    const answers = [];
    for (const code of [used.code, expired.code, takenBack.code, "A".repeat(43), "", "x' OR 1=1"]) {
      answers.push(await accept("cleo", code));
    }
    for (const body of [undefined, { code: 7 }, { code: null }, [1]]) {
      answers.push(await call("cleo", "POST", `${VIEWS}/accept`, body ? { body } : {}));
    }
    for (const { status, body } of answers) {
      expect({ status, body }).toEqual({
        status: 404,
        body: { error: "This link no longer works", code: "NO_INVITATION" },
      });
    }
    expect((await call("cleo", "GET", VIEWS)).body).toEqual({ given: [], received: [] });

    const own = await invite("ada");
    const refused = await accept("ada", own.code);
    expect(refused).toMatchObject({ status: 409, body: { code: "OWN_INVITATION" } });
    // The owner's click wastes no link.
    expect((await accept("cleo", own.code)).status).toBe(200);
  });

  it("works in the app that made it alone", async () => {
    const { code } = await invite("ada");
    const res = await call("bob", "POST", `${VIEWS}/accept`, { app: "notes", body: { code } });
    expect(res.status).toBe(404);
    expect((await accept("bob", code)).status).toBe(200);
  });

  it("leaves with the next invitation once it expired, and stands in no list", async () => {
    const { id } = await invite("ada");
    await pg.query(`UPDATE platform.library_views SET code_expires_at_ms = 1 WHERE id = $1`, [id]);
    expect((await call("ada", "GET", VIEWS)).body.given).toEqual([]);
    const next = await invite("ada");
    expect((await rowsInTable()).map((r) => r.id)).toEqual([next.id]);
  });
});

describe("what a view opens", () => {
  it("reads the list, the changes, the links, a caption and the albums (ACCESS-593)", async () => {
    const { sea, smaller, derived } = await adasLibrary();
    await send("bob", [photo("bob", "own.jpg")]);
    const view = await startView("ada", "bob");
    const at = `${VIEWS}/${view}`;
    sent.length = 0;

    const query = { include: "labels,metadata,stand-in-urls", variant: "photos/derived" };
    const list = await call("bob", "GET", `${at}/records`, { query });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.records).toHaveLength(1);
    const [record] = list.body.records;
    expect(record).toMatchObject({ id: sea.id, original_filename: "sea.jpg" });
    // The names of people and the labels of other apps stay out.
    expect(record.labels).toEqual([
      { app_id: "photos", key: "album", value: "rome", label: "photos/album" },
    ]);

    const start = await call("bob", "POST", `${at}/records/changes`, { body: { since: null } });
    const later = photo("ada", "later.jpg");
    const laterCrop = photo("ada", "later-crop.jpg", { parentId: later.id });
    await send("ada", [later, laterCrop], [label(later.id, "photos/faces", "Grandpa")]);
    const changes = await call("bob", "POST", `${at}/records/changes`, {
      body: { since: start.body.next, include: ["labels"] },
    });
    expect(changes.body.records).toMatchObject([{ id: later.id, labels: [] }]);
    expect(changes.body.records).toHaveLength(1);
    expect(await names("bob", view)).toEqual(expect.arrayContaining(["later.jpg", "sea.jpg"]));

    const links = await call("bob", "POST", `${at}/records/file-urls`, {
      body: { ids: [sea.id, smaller.id, derived.id], expiresIn: 21_600 },
    });
    expect(Object.keys(links.body.urls).sort()).toEqual([sea.id, smaller.id, derived.id].sort());
    expect(links.body.expiresIn).toBe(3600);
    for (const { url } of Object.values(links.body.urls) as { url: string }[]) {
      expect(url).toContain("/common-data/ada/");
      expect(lifeOf(url)).toBeLessThanOrEqual(3601);
    }

    const caption = await call("bob", "GET", `${at}/app-rows/image_enriched`, {
      query: { record: sea.id },
    });
    expect(caption.body).toEqual({
      rows: [{ record_id: sea.id, caption: "At the sea" }],
      page_token: null,
    });
    const albums = await call("bob", "GET", `${at}/app-rows/albums`);
    expect(albums.body.rows).toEqual([{ album_id: "rome", title: "Rome" }]);

    // The own library answers as before at its own address.
    expect(await names("bob")).toEqual(["own.jpg"]);
  });

  it("answers nothing outside the approved list (ACCESS-594)", async () => {
    const { sea, crop, smallerCrop, contract, removed } = await adasLibrary();
    const view = await startView("ada", "bob");
    const at = `${VIEWS}/${view}`;
    const links = await call("bob", "POST", `${at}/records/file-urls`, {
      body: { ids: [crop.id, smallerCrop.id, contract.id, removed.id] },
    });
    expect(links.body.urls).toEqual({});
    // Ada herself gets the link of her crop, so the view is what closes it.
    const own = await call("ada", "POST", "/data/records/file-urls", { body: { ids: [crop.id] } });
    expect(Object.keys(own.body.urls)).toEqual([crop.id]);

    for (const record of [crop, contract, removed]) {
      const res = await call("bob", "GET", `${at}/app-rows/image_enriched`, {
        query: { record: record.id },
      });
      expect(res, record.originalFilename!).toMatchObject({ status: 200, body: { rows: [] } });
    }
    for (const table of ["diary", "image_enriched%20", "_starkeep_node_watermarks"]) {
      expect((await call("bob", "GET", `${at}/app-rows/${table}`)).status, table).toBe(404);
    }
    for (const query of [
      { label: "photos/faces" },
      { variant: "photos/crop" },
      { labelApps: "notes" },
      { where: '{"parent_id":{"is":null}}' },
      { deleted: "only" },
      { select: "count" },
    ]) {
      const res = await call("bob", "GET", `${at}/records`, {
        query: query as unknown as Record<string, string>,
      });
      expect(res.status, JSON.stringify(query)).toBe(400);
    }
    for (const query of [{ select: "title" }, { where: "{}" }, {}]) {
      const res = await call("bob", "GET", `${at}/app-rows/image_enriched`, {
        query: query as unknown as Record<string, string>,
      });
      expect(res.status, JSON.stringify(query)).toBe(400);
    }
    const badToken = { query: { page_token: "no token" } };
    expect((await call("bob", "GET", `${at}/app-rows/albums`, badToken)).status).toBe(400);
    const album = { label: "photos/album", labelValue: "rome" };
    const res = await call("bob", "GET", `${at}/records`, { query: { label: album.label } });
    expect(res.body.records).toMatchObject([{ id: sea.id }]);
  });

  it("gives no link to a picture that the app made of a closed record (ACCESS-594)", async () => {
    const { contract } = await adasLibrary();
    const page = photo("ada", "contract-page.jpg", { parentId: contract.id });
    await send("ada", [page], [label(page.id, "photos/derived", "poster")]);
    const view = await startView("ada", "bob");
    const body = { ids: [page.id] };
    const links = await call("bob", "POST", `${VIEWS}/${view}/records/file-urls`, { body });
    expect(links).toMatchObject({ status: 200, body: { urls: {} } });
    expect(links.body.urls).toEqual({});
    // Ada herself gets the link, so the view is what closes it.
    const own = await call("ada", "POST", "/data/records/file-urls", { body });
    expect(Object.keys(own.body.urls)).toEqual([page.id]);
  });

  it("refuses a value that no text of the database can hold, wherever a read takes one", async () => {
    const view = await startView("ada", "bob");
    const at = `${VIEWS}/${view}`;
    const bad = "a\u0000b";
    const token = { order: "album_id.asc.last", keys: [{ isNull: false, value: bad }] };
    const page_token = Buffer.from(JSON.stringify(token)).toString("base64url");
    for (const [method, path, options] of [
      ["GET", "/records", { query: { page_token: bad } }],
      ["GET", "/records", { query: { where: JSON.stringify({ id: bad }) } }],
      ["GET", "/records", { query: { where: JSON.stringify({ id: { in: [bad] } }) } }],
      ["POST", "/records/file-urls", { body: { ids: [bad] } }],
      ["GET", "/app-rows/image_enriched", { query: { record: bad } }],
      ["GET", "/app-rows/albums", { query: { page_token } }],
    ] as const) {
      const res = await call("bob", method, `${at}${path}`, options);
      expect(res.status, `${path} ${JSON.stringify(options)}`).toBe(400);
    }
  });

  it.each([0, -1, -1e300, 0.5, 59, 100.7, 1e300, null, "60", true, [60]])(
    "gives a link of expiresIn %j a life of at most an hour, or refuses it",
    async (expiresIn) => {
      const { sea } = await adasLibrary();
      const view = await startView("ada", "bob");
      const res = await call("bob", "POST", `${VIEWS}/${view}/records/file-urls`, {
        body: { ids: [sea.id], expiresIn },
      });
      const takes = typeof expiresIn === "number" && expiresIn > 0;
      expect(res.status, JSON.stringify(res.body)).toBe(takes ? 200 : 400);
      if (!takes) return;
      expect(res.body.expiresIn).toBeGreaterThanOrEqual(60);
      expect(res.body.expiresIn).toBeLessThanOrEqual(3600);
      const life = lifeOf(res.body.urls[sea.id].url);
      expect(Math.abs(life - res.body.expiresIn)).toBeLessThanOrEqual(2);
    },
  );

  it("changes nothing in the other library (ACCESS-595)", async () => {
    const { sea } = await adasLibrary();
    const view = await startView("ada", "bob");
    const at = `${VIEWS}/${view}`;
    expect(await names("bob", view)).toEqual(["sea.jpg"]);
    const library = async () =>
      JSON.stringify([
        (await pg.query(`SELECT * FROM common_data.records WHERE user_id = 'ada' ORDER BY id`))
          .rows,
        (await pg.query(`SELECT * FROM common_data.record_labels WHERE user_id = 'ada'`)).rows,
        (await pg.query(`SELECT * FROM app_data.photos__image_enriched`)).rows,
      ]);
    const before = await library();
    const row = { record_id: sea.id, caption: "Changed" };
    const labels = { labels: [{ recordId: sea.id, key: "album", value: "x" }] };
    const attempts: Array<[string, string, object?]> = [
      ["DELETE", `/records/${sea.id}`],
      ["DELETE", `/data/records/${sea.id}`],
      ["POST", "/records", { type: "image/jpeg" }],
      ["PUT", "/records"],
      ["PATCH", "/records/changes", {}],
      ["POST", `/records/${sea.id}/metadata`, {}],
      ["POST", "/labels", labels],
      ["POST", "/data/labels/retract", labels],
      ["POST", "/public-shares", { source: { kind: "record", recordId: sea.id } }],
      ["POST", "/app-rows/image_enriched", { row }],
      ["PATCH", "/app-rows/image_enriched", { where: { record_id: sea.id }, patch: row }],
      ["DELETE", "/app-rows/image_enriched", { where: { record_id: sea.id } }],
      ["POST", "/app-data/db/image_enriched", { row }],
      ["POST", "/files/presign", { key: sea.objectStorageKey }],
      ["POST", "/sync/exchange", { watermarks: {}, records: [sea] }],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call("bob", method, `${at}${path}`, body ? { body } : {});
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(404);
    }
    expect(await library()).toBe(before);
    // The same requests to Bob's own addresses reach only Bob's library.
    await call("bob", "DELETE", `/data/records/${sea.id}`);
    await call("bob", "POST", "/app-data/db/image_enriched", { body: { row } });
    expect((await call("ada", "GET", "/app-data/db/image_enriched")).body.rows).toHaveLength(4);
    expect(await names("ada")).toContain("sea.jpg");
  });

  it("refuses a value of the changes from another library, in both directions", async () => {
    await adasLibrary();
    const view = await startView("ada", "bob");
    const changes = `${VIEWS}/${view}/records/changes`;
    const ofView = await call("bob", "POST", changes, { body: { since: null } });
    const ofOwn = await call("bob", "POST", "/data/records/changes", { body: { since: null } });
    for (const [path, since, status] of [
      [changes, ofView.body.next, 200],
      [changes, ofOwn.body.next, 400],
      ["/data/records/changes", ofOwn.body.next, 200],
      ["/data/records/changes", ofView.body.next, 400],
    ]) {
      expect((await call("bob", "POST", path, { body: { since } })).status).toBe(status);
    }
  });
});

describe("who a view admits", () => {
  it("nobody else, and it tells nobody that it exists (ACCESS-596)", async () => {
    await adasLibrary();
    const view = await startView("ada", "bob");
    expect(await names("bob", view)).toEqual(["sea.jpg"]);
    for (const who of ["cleo", "ada"] as const) {
      for (const path of [`/records`, `/app-rows/albums`, `/anything`]) {
        const real = await call(who, "GET", `${VIEWS}/${view}${path}`);
        const unknown = await call(who, "GET", `${VIEWS}/${crypto.randomUUID()}${path}`);
        expect(real, who).toMatchObject(closed);
        expect({ status: real.status, body: real.body }).toEqual({
          status: unknown.status,
          body: unknown.body,
        });
      }
    }
    expect((await call("cleo", "GET", VIEWS)).body).toEqual({ given: [], received: [] });
    // Another app of the same viewer, and Drive.
    for (const app of ["notes", "starkeep-drive"]) {
      expect(await call("bob", "GET", `${VIEWS}/${view}/records`, { app }), app).toMatchObject(
        closed,
      );
      expect((await call("bob", "GET", VIEWS, { app })).body, app).toEqual({
        given: [],
        received: [],
      });
    }
    // A stranger's request to end the view answers as for a view that is gone.
    expect((await call("cleo", "DELETE", `${VIEWS}/${view}`)).status).toBe(200);
    expect(await names("bob", view)).toEqual(["sea.jpg"]);
  });

  it("one direction only", async () => {
    await adasLibrary();
    await send("bob", [photo("bob", "own.jpg")]);
    const view = await startView("ada", "bob");
    expect(await call("ada", "GET", `${VIEWS}/${view}/records`)).toMatchObject(closed);
    const back = await startView("bob", "ada");
    expect(await names("ada", back)).toEqual(["own.jpg"]);
    expect(await names("bob", view)).toEqual(["sea.jpg"]);
  });

  it.each(["ada", "bob"] as const)("nobody after %s ends it (ACCESS-597)", async (who) => {
    await adasLibrary();
    const view = await startView("ada", "bob");
    expect(await names("bob", view)).toEqual(["sea.jpg"]);
    expect((await call(who, "DELETE", `${VIEWS}/${view}`)).status).toBe(200);
    // At once in this container, whatever its memory held.
    expect(await call("bob", "GET", `${VIEWS}/${view}/records`)).toMatchObject(closed);
    expect(await rowsInTable()).toEqual([]);
    expect((await call(who, "DELETE", `${VIEWS}/${view}`)).status).toBe(200);
    for (const one of ["ada", "bob"] as const) {
      expect((await call(one, "GET", VIEWS)).body).toEqual({ given: [], received: [] });
    }
  });

  it("the viewer of the second link through one view, which one end closes (ACCESS-600)", async () => {
    await adasLibrary();
    const first = await startView("ada", "bob");
    expect(await names("bob", first)).toEqual(["sea.jpg"]);
    const second = await startView("ada", "bob");
    expect((await call("bob", "GET", VIEWS)).body.received).toEqual([
      { id: second, ownerEmail: "ada@example.com" },
    ]);
    expect(await call("bob", "GET", `${VIEWS}/${first}/records`)).toMatchObject(closed);
    // Two links accepted in the same moment can leave two rows. Both go at one end.
    await pg.exec(`INSERT INTO platform.library_views
      SELECT '99999999-9999-4999-8999-999999999999', owner_user_id, owner_email, app_id,
             viewer_user_id, viewer_email, code_hash, code_expires_at_ms, 1, 1
      FROM platform.library_views`);
    expect((await call("bob", "GET", VIEWS)).body.received).toHaveLength(1);
    expect((await call("ada", "GET", VIEWS)).body.given).toHaveLength(1);
    await call("ada", "DELETE", `${VIEWS}/${second}`);
    expect(await rowsInTable()).toEqual([]);
  });

  it.each(["ada", "bob"] as const)(
    "nobody while %s may not use the app, and Bob again afterwards (ACCESS-601)",
    async (who) => {
      await adasLibrary();
      const view = await startView("ada", "bob");
      expect(await names("bob", view)).toEqual(["sea.jpg"]);
      await pg.query(`INSERT INTO platform.accounts VALUES ($1, false)`, [who]);
      forget();
      const res = await call("bob", "GET", `${VIEWS}/${view}/records`);
      expect(res).toMatchObject(
        who === "ada" ? closed : { status: 403, body: { code: "APP_NOT_ALLOWED" } },
      );
      await pg.query(`INSERT INTO platform.app_entitlements VALUES ($1, 'photos')`, [who]);
      forget();
      expect(await names("bob", view)).toEqual(["sea.jpg"]);
    },
  );

  it("no viewer without common data (ACCESS-601)", async () => {
    await adasLibrary();
    const view = await startView("ada", "bob");
    await pg.exec(`INSERT INTO platform.accounts VALUES ('bob', false);
      INSERT INTO platform.app_entitlements VALUES ('bob', 'photos')`);
    const token = await mintTestUserToken({ sub: "bob", "cognito:groups": [] });
    forget();
    const res = await call("bob", "GET", `${VIEWS}/${view}/records`, { token });
    expect(res).toMatchObject({ status: 403, body: { code: "NO_COMMON_DATA" } });
  });

  it("nobody while the database does not answer, and answers 503", async () => {
    await adasLibrary();
    const view = await startView("ada", "bob");
    forget();
    failing = /library_views/;
    expect((await call("bob", "GET", `${VIEWS}/${view}/records`)).status).toBe(503);
    failing = /"platform"\."accounts"/;
    forget();
    expect((await call("bob", "GET", `${VIEWS}/${view}/records`)).status).toBe(503);
  });
});

describe("an app update", () => {
  const album = { include: "labels" };

  it("closes what it takes off the list (ACCESS-606)", async () => {
    const { sea } = await adasLibrary();
    const view = await startView("ada", "bob");
    await install(manifestWith(offer({ labelKeys: [], tables: [ALBUMS] })));
    forget();
    const at = `${VIEWS}/${view}`;
    const query = { record: sea.id };
    expect((await call("bob", "GET", `${at}/app-rows/image_enriched`, { query })).status).toBe(404);
    expect((await call("bob", "GET", `${at}/app-rows/albums`)).body.rows).toHaveLength(1);
    const list = await call("bob", "GET", `${at}/records`, { query: album });
    expect(list.body.records).toMatchObject([{ id: sea.id, labels: [] }]);
    await install(manifestWith());
    forget();
    expect(await call("bob", "GET", `${at}/records`)).toMatchObject(closed);
  });

  it("shows an existing viewer the addition too, once a cloud operator installed it (ACCESS-607)", async () => {
    const { sea } = await adasLibrary();
    await install(manifestWith(offer({ labelKeys: [], tables: [] }), ["image/jpeg"]));
    const view = await startView("ada", "bob");
    const read = async () => {
      const list = await call("bob", "GET", `${VIEWS}/${view}/records`, { query: album });
      const rows = await call("bob", "GET", `${VIEWS}/${view}/app-rows/albums`);
      return { photos: list.body.records as { labels: object[] }[], albums: rows.status };
    };
    expect(await read()).toMatchObject({ photos: [{ id: sea.id, labels: [] }], albums: 404 });

    await install(manifestWith(offer(), ["image/jpeg", "document/pdf"]));
    await pg.exec(
      `INSERT INTO platform.access_grants (app_id, type_id, access) VALUES ('photos', 'document/pdf', 'read')`,
    );
    forget();
    const after = await read();
    expect(after.albums).toBe(200);
    expect(after.photos).toHaveLength(2);
    expect(after.photos.flatMap((p) => p.labels)).toMatchObject([{ label: "photos/album" }]);
    // The new list opens no more than it names.
    expect((await call("bob", "GET", `${VIEWS}/${view}/app-rows/diary`)).status).toBe(404);
  });

  it("opens an old view again after a version without a list, and no ended one (ACCESS-645)", async () => {
    const { sea } = await adasLibrary();
    const at = `${VIEWS}/${await startView("ada", "bob")}`;
    const change = async (list?: Parameters<typeof manifestWith>[0]) => {
      await install(manifestWith(list));
      forget();
    };
    await change();
    expect(await call("bob", "GET", `${at}/records`)).toMatchObject(closed);
    await change(offer());
    expect((await call("bob", "GET", `${at}/records`)).body.records).toMatchObject([
      { id: sea.id },
    ]);

    await change();
    expect((await call("ada", "DELETE", at)).status).toBe(200);
    await change(offer());
    expect(await call("bob", "GET", `${at}/records`)).toMatchObject(closed);
  });
});

/** The seconds until a signed link ends, from its own policy. */
function lifeOf(url: string): number {
  const expires = Number(new URL(url).searchParams.get("Expires"));
  expect(expires).toBeGreaterThan(0);
  return expires - Date.now() / 1000;
}
