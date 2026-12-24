/**
 * Views of another person's library against one real Postgres (STA-461): the
 * lookup's statement, the app's rows through the real row engine, and the
 * read-only transaction, each with two people whose rows have the same IDs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { createAppSpecificFactory } from "@starkeep/common-data-api";
import {
  DsqlAppSyncableApplier,
  DsqlAppSyncableNamespaceStore,
  type DatabaseClient,
} from "@starkeep/storage-aurora-dsql";
import { queryReadOnly } from "../../src/database-connection.js";
import {
  __resetLibraryViewsForTests,
  findLibraryView,
  offerOfManifest,
  readViewRows,
  viewRead,
  type AppRowReader,
  type LibraryView,
  type ViewRequest,
} from "../../src/library-views.js";
import { createCloudSchema } from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";

const VIEW = "11111111-1111-4111-8111-111111111111";
const INVITATION = "22222222-2222-4222-8222-222222222222";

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
      { name: "created_at_ms", type: "bigint" },
    ],
  },
];
const MANIFEST = JSON.stringify({
  id: "photos",
  infraRequirements: {
    fileAccess: [{ types: ["image/jpeg"], access: "readwrite" }],
    appSpecificSyncable: { tables: TABLES, files: false },
    libraryViews: {
      consent: { library: "photos", extras: "captions and albums" },
      labelKeys: ["album"],
      tables: [
        { name: "image_enriched", columns: ["record_id", "caption"], recordColumn: "record_id" },
        {
          name: "albums",
          columns: ["album_id", "title", "created_at_ms"],
          onlyWhere: { deleted: false },
        },
      ],
    },
  },
});
const OPENS = JSON.stringify(offerOfManifest(MANIFEST));

let pg: PGlite;
/** Every statement that reached the database. */
const sent: string[] = [];

/** The raw connection, as `pg` gives one: a text, or a statement with its values. */
const raw = {
  async query(statement: string | { text: string; values?: unknown[] }) {
    const { text, values } =
      typeof statement === "string" ? { text: statement, values: undefined } : statement;
    sent.push(text);
    return pg.query(text, values);
  },
} as unknown as Parameters<typeof queryReadOnly>[0];

/** The client of a view: each statement in a read-only transaction. */
const readOnly: DatabaseClient = {
  query: (text, values) => queryReadOnly(raw, text, values),
  async end() {},
};
const open = async () => readOnly;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  pg = new PGlite();
  await pg.waitReady;
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  __resetLibraryViewsForTests();
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  // Migration 0007 will create this table (design-details of STA-461).
  await pg.exec(`
    CREATE TABLE platform.library_views (
      id text NOT NULL PRIMARY KEY,
      owner_user_id text NOT NULL,
      owner_email text NOT NULL,
      app_id text NOT NULL,
      viewer_user_id text,
      viewer_email text,
      code_hash text,
      code_expires_at_ms bigint,
      created_at_ms bigint NOT NULL,
      accepted_at_ms bigint,
      opens text NOT NULL
    );
    CREATE SCHEMA app_data;
    CREATE TABLE app_data.photos__image_enriched (
      user_id text NOT NULL, record_id text NOT NULL, caption text, title text,
      updated_at text NOT NULL, deleted_at text, node_id text NOT NULL DEFAULT 'n',
      PRIMARY KEY (user_id, record_id)
    );
    CREATE TABLE app_data.photos__albums (
      user_id text NOT NULL, album_id text NOT NULL, title text, deleted boolean NOT NULL,
      created_at_ms bigint, updated_at text NOT NULL, deleted_at text,
      node_id text NOT NULL DEFAULT 'n',
      PRIMARY KEY (user_id, album_id)
    );
    INSERT INTO app_data.photos__image_enriched (user_id, record_id, caption, title, updated_at, deleted_at)
    VALUES ('ada', 'r1', 'Ada at the sea', 'Private title', 't', NULL),
           ('ada', 'r2', 'Ada at work', NULL, 't', NULL),
           ('ada', 'r3', 'Taken back', NULL, 't', 't'),
           ('bob', 'r1', 'Bob at the sea', NULL, 't', NULL),
           ('cleo', 'r1', 'Cleo at the sea', NULL, 't', NULL);
    INSERT INTO app_data.photos__albums (user_id, album_id, title, deleted, created_at_ms, updated_at, deleted_at)
    VALUES ('ada', 'a1', 'Rome', false, 1700000000000, 't', NULL),
           ('ada', 'a2', 'Gone', true, 1, 't', NULL),
           ('ada', 'a3', 'Taken back', false, 1, 't', 't'),
           ('bob', 'a1', 'Bob''s album', false, 1, 't', NULL),
           ('cleo', 'a4', 'Cleo''s album', false, 1, 't', NULL);
  `);
  await pg.query(
    `INSERT INTO platform.app_registry (app_id, name, version, manifest)
     VALUES ('photos', 'Photos', '1.0.0', $1)`,
    [MANIFEST],
  );
  await pg.query(
    `INSERT INTO platform.app_syncable_namespaces (app_id, tables_json) VALUES ('photos', $1)`,
    [
      // The installer stores each table with its key beside its columns.
      JSON.stringify(
        TABLES.map((t) => ({
          ...t,
          pkColumns: t.columns.filter((c) => c.primaryKey).map((c) => c.name),
        })),
      ),
    ],
  );
  await pg.query(
    `INSERT INTO platform.library_views
       (id, owner_user_id, owner_email, app_id, viewer_user_id, viewer_email, code_hash, created_at_ms, opens)
     VALUES ($1, 'ada', 'ada@example.com', 'photos', 'bob', 'bob@example.com', NULL, 1, $3),
            ($2, 'ada', 'ada@example.com', 'photos', NULL, NULL, 'hash', 1, $3)`,
    [VIEW, INVITATION, OPENS],
  );
  sent.length = 0;
});

/** The row engine over the library that the view names, as the data server builds it. */
async function engineFor(view: LibraryView): Promise<AppRowReader> {
  const namespaces = new DsqlAppSyncableNamespaceStore(readOnly);
  await namespaces.load();
  const factory = createAppSpecificFactory({
    namespace: namespaces,
    applier: new DsqlAppSyncableApplier(readOnly, namespaces, view.ownerId),
    fileStorage: {} as never,
    clock: {} as never,
    userId: () => view.ownerId,
  });
  return factory({ subjectType: "app", subjectId: view.appId })!;
}

async function rowsOf(view: LibraryView, path: string, query: ViewRequest["query"] = {}) {
  const read = viewRead({ method: "GET", path, query, body: "" }, view);
  if (read?.kind !== "app-rows") throw new Error("no read of rows");
  return readViewRows(read, await engineFor(view), async (id) => id !== "r2");
}

const asked = { viewId: VIEW, viewerId: "bob", appId: "photos" };

describe("the lookup of a view", () => {
  it("opens for its viewer in its app, and for nobody else", async () => {
    expect(await findLibraryView(asked, open)).toMatchObject({ ownerId: "ada", viewerId: "bob" });
    for (const change of [
      { viewerId: "ada" },
      { viewerId: "cleo" },
      { appId: "notes" },
      { viewId: INVITATION },
      { viewId: "33333333-3333-4333-8333-333333333333" },
    ]) {
      expect(await findLibraryView({ ...asked, ...change }, open)).toBeNull();
    }
  });

  it("closes when the row goes, and when the app is no longer installed", async () => {
    await pg.exec(`DELETE FROM platform.app_registry`);
    expect(await findLibraryView(asked, open)).toBeNull();
  });
});

describe("the rows that a view opens", () => {
  it("reads the owner's caption of one shown photo, with the listed columns alone", async () => {
    const view = (await findLibraryView(asked, open))!;
    expect(await rowsOf(view, "/app-rows/image_enriched", { record: "r1" })).toEqual({
      rows: [{ record_id: "r1", caption: "Ada at the sea" }],
      page_token: null,
    });
    // r2 is a photo that the view does not show, and r3's row is deleted.
    for (const record of ["r2", "r3", "r4", "r1' OR '1'='1"]) {
      expect((await rowsOf(view, "/app-rows/image_enriched", { record })).rows, record).toEqual([]);
    }
  });

  it("reads the owner's albums without the deleted ones", async () => {
    const view = (await findLibraryView(asked, open))!;
    expect((await rowsOf(view, "/app-rows/albums")).rows).toEqual([
      { album_id: "a1", title: "Rome", created_at_ms: 1700000000000 },
    ]);
  });

  it("reaches every album of a long list by the page tokens", async () => {
    await pg.exec(`
      INSERT INTO app_data.photos__albums (user_id, album_id, title, deleted, updated_at)
      SELECT person, 'b' || lpad(n::text, 4, '0'), person, false, 't'
      FROM generate_series(1, 249) n, (VALUES ('ada'), ('bob')) p(person)`);
    const view = (await findLibraryView(asked, open))!;
    const seen: Record<string, unknown>[] = [];
    let token: string | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<typeof rowsOf>> = await rowsOf(
        view,
        "/app-rows/albums",
        token === null ? {} : { page_token: token },
      );
      seen.push(...page.rows);
      token = page.page_token;
      pages += 1;
    } while (token !== null && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen.map((r) => r.album_id)).size).toBe(250);
    expect(seen.some((r) => r.title === "bob")).toBe(false);
  });

  it("shows no table and no column that a later version of the app adds", async () => {
    const later = JSON.parse(MANIFEST) as {
      infraRequirements: { libraryViews: { tables: { columns: string[] }[] } };
    };
    later.infraRequirements.libraryViews.tables[0]!.columns.push("title");
    await pg.query(`UPDATE platform.app_registry SET manifest = $1`, [JSON.stringify(later)]);
    const view = (await findLibraryView(asked, open))!;
    const { rows } = await rowsOf(view, "/app-rows/image_enriched", { record: "r1" });
    expect(rows).toEqual([{ record_id: "r1", caption: "Ada at the sea" }]);
  });

  it("sends each statement in a read-only transaction of its own", async () => {
    const view = (await findLibraryView(asked, open))!;
    await rowsOf(view, "/app-rows/albums");
    expect(sent.length).toBeGreaterThan(3);
    for (let i = 0; i < sent.length; i += 3) {
      expect(sent[i]).toBe("BEGIN READ ONLY");
      expect(sent[i + 1]).toMatch(/^select /);
      expect(sent[i + 2]).toBe("COMMIT");
    }
  });
});

describe("the connection of a view", () => {
  const captions = async () =>
    (
      await pg.query(
        `SELECT caption FROM app_data.photos__image_enriched ORDER BY user_id, record_id`,
      )
    ).rows;

  it("sends no statement that does not start as a SELECT", async () => {
    for (const text of [
      `INSERT INTO app_data.photos__albums SELECT * FROM app_data.photos__albums`,
      `UPDATE app_data.photos__image_enriched SET caption = 'x'`,
      `  delete from app_data.photos__image_enriched`,
      `WITH gone AS (DELETE FROM app_data.photos__image_enriched RETURNING 1) SELECT * FROM gone`,
      `/* select */ DELETE FROM app_data.photos__image_enriched`,
      `COMMIT`,
    ]) {
      await expect(queryReadOnly(raw, text), text).rejects.toThrow(/a view only reads/);
    }
    expect(sent).toEqual([]);
  });

  it("lets the database refuse a SELECT that writes, and stays usable", async () => {
    await pg.exec(`
      CREATE FUNCTION app_data.forget() RETURNS integer LANGUAGE sql VOLATILE
      AS 'DELETE FROM app_data.photos__image_enriched; SELECT 1'`);
    const before = await captions();
    await expect(queryReadOnly(raw, `SELECT app_data.forget()`)).rejects.toMatchObject({
      code: "25006",
    });
    expect(sent.at(-1)).toBe("ROLLBACK");
    expect(await captions()).toEqual(before);
    expect((await queryReadOnly(raw, `SELECT $1::text AS word`, ["still"])).rows).toEqual([
      { word: "still" },
    ]);
    // The same function does delete outside of the wall.
    await pg.query(`SELECT app_data.forget()`);
    expect(await captions()).toEqual([]);
  });

  it("takes one statement per message, so no text ends the transaction and writes", async () => {
    const before = await captions();
    await expect(
      queryReadOnly(raw, `SELECT 1; COMMIT; DELETE FROM app_data.photos__image_enriched`),
    ).rejects.toMatchObject({ code: "42601" });
    expect(await captions()).toEqual(before);
  });
});
