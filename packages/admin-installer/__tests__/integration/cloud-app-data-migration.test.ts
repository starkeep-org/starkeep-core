/**
 * Migration `0003_app_data` of the cloud database (STA-295, plan for release
 * 2, PR D), on PGlite held to DSQL's rules: every app's tables move into
 * `app_data` with their rows, keys, indexes and grants, and a run that stops
 * anywhere resumes.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MigrationError } from "@starkeep/storage-adapter";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import {
  createOldAppSchema,
  createOldTable,
  oldRole,
  oldSchema,
  type OldApp,
} from "../helpers/app-schemas";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import {
  CLOUD_MIGRATIONS,
  migrateCloudDatabase,
  type CloudMigrateOptions,
} from "../../src/dsql-migrations";
import { applyBaselineDdl } from "../../src/dsql-schema-init";

const INSTALLER = "sktest_installer";

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  pg = cluster.pg;
  for (const role of [INSTALLER, "manager_ddl", "user_data_owner"])
    await pg.exec(`CREATE ROLE ${role}`);
});
afterAll(() => cluster.close());
beforeEach(async () => {
  cluster.changesLeft = null;
  await dropAllUserSchemas(pg);
});

/** The ids of every migration from `id` on; later additive ones run after it. */
const idsFrom = (id: string) =>
  CLOUD_MIGRATIONS.slice(CLOUD_MIGRATIONS.findIndex((m) => m.id === id)).map((m) => m.id);

const run = (options: CloudMigrateOptions = {}, { db } = cluster) =>
  migrateCloudDatabase(db, {
    installer: INSTALLER,
    baseline: () => applyBaselineDdl(db as never, INSTALLER),
    allowBreaking: true,
    objectsMoved: ["0002_common_data"],
    ...options,
  });

/** A cloud with 0002_common_data and `apps`, without the tables that no later migration reads. */
async function cloudWith(apps: readonly OldApp[], database = pg): Promise<void> {
  await dropAllUserSchemas(database);
  await database.exec(`
    CREATE SCHEMA common_data; CREATE SCHEMA platform;
    CREATE SCHEMA public_sharing; CREATE SCHEMA delegation;
    CREATE TABLE public_sharing.public_shares (id text NOT NULL PRIMARY KEY);
    CREATE TABLE platform.app_registry (app_id text NOT NULL PRIMARY KEY);
    CREATE TABLE platform.schema_migrations (id text PRIMARY KEY, kind text NOT NULL,
      started_at text NOT NULL, finished_at text, build text NOT NULL);
    INSERT INTO platform.schema_migrations VALUES
      ('0001_baseline', 'additive', 's', 'f', 'b'), ('0002_common_data', 'breaking', 's', 'f', 'b');
  `);
  for (const app of apps) await createOldAppSchema(database, app);
}

const rowsOf = async <T>(text: string) => (await pg.query<T>(text)).rows;
const texts = async (text: string) => (await rowsOf<{ v: string }>(text)).map((r) => r.v);

interface AppTable {
  rows: unknown[];
  indexes: string[];
  acl: string;
}

/** Every table of the apps as `<schema>.<table>`, with its rows, columns of each index, and rights. */
async function appTables(): Promise<Record<string, AppTable>> {
  const out: Record<string, AppTable> = {};
  const tables = await rowsOf<{ s: string; t: string; acl: string }>(
    `SELECT n.nspname AS s, c.relname AS t, c.relacl::text AS acl FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND (n.nspname LIKE 'app\\_%' OR c.relname LIKE '%$%') ORDER BY 1, 2`,
  );
  for (const { s, t, acl } of tables)
    out[`${s}.${t}`] = {
      rows: await rowsOf(`SELECT * FROM "${s}"."${t}" ORDER BY 1, 2`),
      indexes: await texts(
        `SELECT (CASE WHEN indexdef LIKE 'CREATE UNIQUE%' THEN 'unique ' ELSE '' END)
           || substring(indexdef from '\\(.*\\)') AS v
         FROM pg_indexes WHERE schemaname = '${s}' AND tablename = '${t}' ORDER BY 1`,
      ),
      acl,
    };
  return out;
}
const appSchemas = () =>
  texts(`SELECT nspname AS v FROM pg_namespace WHERE nspname LIKE 'app\\_%' ORDER BY 1`);

/** {@link appTables} with each table under the name that the migration gives it. */
async function expectedTables(apps: readonly OldApp[]): Promise<Record<string, unknown>> {
  const names = new Map(apps.map((a) => [oldSchema(a.id), a.id.replace(/-/g, "_")]));
  return Object.fromEntries(
    Object.entries(await appTables())
      .map(([name, table]) => {
        const [schema, rest] = name.split(".") as [string, string];
        return [`app_data.${names.get(schema)}__${rest}`, table] as const;
      })
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
const sorted = (tables: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(tables).sort(([a], [b]) => a.localeCompare(b)));

const APPS: OldApp[] = [
  { id: "starkeep-drive", tables: { _unused: [] } },
  { id: "photos", tables: { image_enriched: ["body"], albums: [] } },
  // Names with a hyphen, an underscore and a double hyphen, and one after another.
  { id: "day-planner", tables: { notes: [] } },
  { id: "day_notes", tables: { notes: [] } },
  { id: "day--x", tables: { notes: [] } },
  // An app that an uninstall emptied, or an install that stopped early.
  { id: "empty", tables: {} },
];

/** Two apps whose keys and indexes had one name, each in its own schema. */
const SAME_INDEX_NAMES: OldApp[] = [
  { id: "a", tables: { b_c: ["body"] } },
  { id: "a-b", tables: { c: ["body"] } },
];

const small = (id: string): OldApp => ({ id, tables: { notes: [] } });

describe("the move of every app's tables into app_data", () => {
  it("keeps each table's rows, keys, indexes and rights, and leaves one schema (MIGRATE-025)", async () => {
    await cloudWith(APPS);
    const expected = await expectedTables(APPS);
    expect(Object.keys(expected)).toHaveLength(4 + 5 + 4 + 4 + 4);

    expect((await run()).ran).toEqual(idsFrom("0003_app_data"));
    expect(sorted(await appTables())).toEqual(expected);
    expect(await appSchemas()).toEqual(["app_data"]);
    // Postgres names an index once per schema, and the check above reads columns only.
    const names = await texts(
      `SELECT indexname AS v FROM pg_indexes WHERE schemaname = 'app_data'`,
    );
    expect(new Set(names).size).toBe(names.length);
  });

  it("leaves each app's role its own tables alone, and no right on a later one (APP-DATA-162)", async () => {
    await cloudWith(APPS);
    await run();
    await pg.exec(`CREATE TABLE app_data.later__notes (id text)`);
    const all = await texts(
      `SELECT tablename AS v FROM pg_tables WHERE schemaname = 'app_data' ORDER BY 1`,
    );
    for (const app of APPS) {
      const own = Object.keys(app.tables).length
        ? all.filter((t) => t.split("__")[0] === app.id.replace(/-/g, "_").split("__")[0])
        : [];
      const readable: string[] = [];
      await pg.exec(`SET ROLE "${oldRole(app.id)}"`);
      for (const table of all)
        await pg.query(`SELECT * FROM app_data."${table}"`).then(
          () => readable.push(table),
          (err: Error) => expect(err.message).toContain("permission denied for table"),
        );
      await expect(pg.query(`CREATE TABLE app_data.mine (id text)`)).rejects.toThrow(
        "permission denied for schema app_data",
      );
      await pg.exec(`RESET ROLE`);
      expect(readable, app.id).toEqual(
        // Every app reads how far Drive's files are in the cloud.
        [...new Set([...own, "starkeep_drive___starkeep_byte_coverage"])].sort(),
      );
    }
  });

  it("moves a cloud that holds all 10 schemas of the database (MIGRATE-026)", async () => {
    await cloudWith(APPS);
    expect(
      await texts(`SELECT nspname AS v FROM pg_namespace WHERE nspname !~ '^pg_'`),
    ).toHaveLength(10 + 2);
    const full = APPS.map((a) => (a.id === "empty" ? { id: "full", tables: { notes: [] } } : a));
    await cloudWith(full);
    const expected = await expectedTables(full);
    await run();
    expect(sorted(await appTables())).toEqual(expected);
    expect(await appSchemas()).toEqual(["app_data"]);
  });

  it("moves an app called data, whose own schema has the new schema's name", async () => {
    const apps: OldApp[] = [
      { id: "data", tables: { notes: ["body"], photos__x: [] } },
      { id: "photos", tables: { y: [] } },
    ];
    await cloudWith(apps);
    const expected = await expectedTables(apps);
    await run();
    expect(sorted(await appTables())).toEqual(expected);
    // Its role owns and may create nothing there any more.
    await pg.exec(`SET ROLE sktest_app_data`);
    await expect(pg.query(`CREATE TABLE app_data.mine (id text)`)).rejects.toThrow(
      "permission denied for schema app_data",
    );
    await expect(pg.query(`SELECT * FROM app_data.photos__y`)).rejects.toThrow("permission denied");
    await pg.exec(`RESET ROLE`);
  });

  it("keeps the indexes of two apps whose indexes had one name", async () => {
    await cloudWith(SAME_INDEX_NAMES);
    const expected = await expectedTables(SAME_INDEX_NAMES);
    await run();
    expect(sorted(await appTables())).toEqual(expected);
  });

  it("changes nothing when it runs again, and creates the schema in a new database", async () => {
    await run();
    expect(await appSchemas()).toEqual(["app_data"]);
    cluster.seen.statements = [];
    expect((await run()).ran).toEqual([]);
    expect(cluster.seen.statements.filter((s) => /^(ALTER|CREATE|DROP|GRANT)/.test(s))).toEqual([]);
  });
});

describe("a cloud whose tables cannot all have their new names", () => {
  it.each([
    [
      "two tables with one name (MIGRATE-035)",
      [
        { id: "planner", tables: { daily__notes: [] } },
        { id: "planner--daily", tables: { notes: [] } },
      ],
      "Upgrade 0003_app_data cannot run: it would give two tables the name planner__daily__notes. Nothing was changed.",
    ],
    [
      "a name that is too long",
      [{ id: "planner", tables: { ["n".repeat(55)]: [] } }],
      `Upgrade 0003_app_data cannot run: the name planner__${"n".repeat(55)} is longer than the 63 characters that the cloud database keeps. Nothing was changed.`,
    ],
  ] as [string, OldApp[], string][])(
    "is refused before any change: %s",
    async (_, apps, message) => {
      await cloudWith(apps);
      const before = [await appTables(), await appSchemas()];
      const err = await run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MigrationError);
      expect((err as MigrationError).message).toBe(message);
      expect([await appTables(), await appSchemas()]).toEqual(before);
      expect(await texts(`SELECT id AS v FROM platform.schema_migrations ORDER BY 1`)).toEqual([
        "0001_baseline",
        "0002_common_data",
      ]);
    },
  );
});

describe("a move that stops", () => {
  it.each([
    ["some apps", [small("photos"), small("day-x"), { id: "empty", tables: {} }]],
    [
      "all 10 schemas",
      ["a", "b", "c", "d", "e"].map((id) => ({ id, tables: {} })).concat([small("f") as never]),
    ],
    ["an app called data", [small("data"), small("photos")]],
    ["two apps whose indexes had one name", SAME_INDEX_NAMES],
  ] as [string, OldApp[]][])(
    "goes on at the next run, wherever it stopped: %s (MIGRATE-026)",
    { timeout: 120_000 },
    async (_, apps) => {
      await cloudWith(apps);
      const expected = await expectedTables(apps);
      for (let changes = 0; ; changes++) {
        await cloudWith(apps);
        cluster.changesLeft = changes;
        const stopped = await run().then(
          () => false,
          (err: Error) => /Connection terminated/.test(err.message),
        );
        cluster.changesLeft = null;
        if (stopped) await run();
        expect(sorted(await appTables()), `stopped after ${changes} changes`).toEqual(expected);
        expect(await appSchemas()).toEqual(["app_data"]);
        if (!stopped) {
          expect(changes).toBeGreaterThan(20);
          return;
        }
      }
    },
  );
});

/** What a run that cannot finish says, without the line's start. */
const failure = async () =>
  run().then(
    () => null,
    (err: Error) => err.message.replace("Upgrade 0003_app_data failed: ", ""),
  );

describe("a table that an older install makes again during the move", () => {
  const photos: OldApp = { id: "photos", tables: { albums: ["body"] } };
  const moved = `
    CREATE SCHEMA IF NOT EXISTS app_data;
    ALTER TABLE app_photos.albums RENAME TO photos__albums;
    ALTER TABLE app_photos.photos__albums SET SCHEMA app_data;
  `;
  // The key and the indexes carry their new names: the old ones keep the install out.
  const onItsWay = `
    ALTER TABLE app_photos.albums RENAME TO "photos$_albums";
    ALTER TABLE app_photos."photos$_albums" RENAME CONSTRAINT pk_app_photos_albums TO k;
    ALTER INDEX app_photos.idx_app_photos_albums_updated_at RENAME TO i1;
    ALTER INDEX app_photos.idx_app_photos_albums_node_watermark RENAME TO i2;
    ALTER INDEX app_photos.idx_app_photos_albums_body RENAME TO i3;
  `;
  const waiting = `
    ALTER TABLE app_photos.albums RENAME TO "photos$_albums";
    ALTER TABLE app_photos."photos$_albums" SET SCHEMA platform;
  `;
  const nothing = "";

  it("is the one that the update says to drop, wherever the two tables are (MIGRATE-037)", async () => {
    for (const [where, move, full, behind, empty] of [
      ["after its move", moved, `"app_data"."photos__albums"`, nothing, `"app_photos"."albums"`],
      [
        "between its first rename and its move",
        onItsWay,
        `"app_photos"."photos$_albums"`,
        nothing,
        `"app_photos"."albums"`,
      ],
      [
        "after its move, and then moved behind it",
        moved,
        `"app_data"."photos__albums"`,
        `ALTER TABLE app_photos.albums RENAME TO "photos$_albums";
       ALTER TABLE app_photos."photos$_albums" DROP CONSTRAINT pk_app_photos_albums;
       DROP INDEX app_photos.idx_app_photos_albums_updated_at;
       DROP INDEX app_photos.idx_app_photos_albums_node_watermark;
       DROP INDEX app_photos.idx_app_photos_albums_body;
       ALTER TABLE app_photos."photos$_albums" SET SCHEMA app_data;`,
        `"app_data"."photos$_albums"`,
      ],
    ] as const) {
      await cloudWith([photos]);
      const expected = await expectedTables([photos]);
      await pg.exec(move);
      await createOldTable(pg, "photos", "albums", ["body"]);
      await pg.exec(behind);

      const before = await appTables();
      const message = `two tables need the name photos__albums: ${empty} and ${full}. Drop ${empty}, which has no rows, and run the update again.`;
      expect(await failure(), where).toBe(message);
      expect(await failure(), where).toBe(message);
      // The app's other tables moved on. These two stay as they were.
      const after = await appTables();
      for (const name of [empty, full].map((n) => n.replaceAll('"', "")))
        expect(after[name], where).toEqual(before[name]);

      await pg.exec(`DROP TABLE ${empty}`);
      expect(await failure(), where).toBeNull();
      expect(sorted(await appTables()), where).toEqual(expected);
      expect(await appSchemas(), where).toEqual(["app_data"]);
    }
  });

  it("is the one to drop when the full table waits in the platform's schema", async () => {
    // Every app has tables, so the same app gives way at each run.
    const apps = ["a", "b", "c", "d", "e"].map(small).concat([{ id: "0", tables: { n: [] } }]);
    await cloudWith(apps);
    const expected = await expectedTables(apps);
    await pg.exec(`
      ALTER TABLE app_0.n RENAME TO "0$_n";
      ALTER TABLE app_0."0$_n" SET SCHEMA platform;
    `);
    await createOldTable(pg, "0", "n", []);
    expect(await failure()).toBe(
      `two tables need the name 0__n: "app_0"."n" and "platform"."0$_n". Drop "app_0"."n", which has no rows, and run the update again.`,
    );
    await pg.exec(`DROP TABLE "app_0"."n"`);
    expect(await failure()).toBeNull();
    expect(sorted(await appTables())).toEqual(expected);
  });

  it("is never named for a drop once it holds rows too (MIGRATE-037)", async () => {
    for (const [where, move, full] of [
      ["after its move", moved, `"app_data"."photos__albums"`],
      ["between its first rename and its move", onItsWay, `"app_photos"."photos$_albums"`],
      // The cloud has room for the new schema, so the waiting table moves on first.
      ["in the platform's schema", waiting, `"app_data"."photos__albums"`],
    ] as const) {
      await cloudWith([photos]);
      await pg.exec(move);
      await createOldTable(pg, "photos", "albums", ["body"]);
      await pg.exec(
        `INSERT INTO app_photos.albums VALUES ('u1', '2', 'a later row', 't', 'n', NULL)`,
      );
      expect(await failure(), where).toBe(
        `two tables need the name photos__albums, and both hold rows: "app_photos"."albums" and ${full}. Drop neither, because each can hold rows that the other lacks.`,
      );
      expect(await texts(`SELECT body AS v FROM app_photos.albums`)).toEqual(["a later row"]);
      expect(await texts(`SELECT body AS v FROM ${full}`)).toEqual(["photos.albums"]);
    }
  });

  it("names the empty table when the older one is it", async () => {
    await cloudWith([photos]);
    await pg.exec(moved);
    await createOldTable(pg, "photos", "albums", ["body"]);
    await pg.exec(`
      INSERT INTO app_photos.albums SELECT * FROM app_data.photos__albums;
      DELETE FROM app_data.photos__albums;
    `);
    expect(await failure()).toContain(
      `Drop "app_data"."photos__albums", which has no rows, and run the update again.`,
    );
    await pg.exec(`DELETE FROM app_photos.albums`);
    expect(await failure()).toContain(`Drop "app_photos"."albums", which has no rows`);
  });

  it.each([
    ["one app", [photos], [["app_photos.albums", "app_data.photos__albums"]]],
    [
      "an app called data",
      [small("data"), small("photos")],
      [
        ["app_data.notes", "platform.data$_notes"],
        ["app_photos.notes", "app_data.photos__notes"],
      ],
    ],
    [
      // The second app's key gets its new name before the table moves, so the
      // old name no longer keeps the install out.
      "two apps whose indexes had one name",
      [
        { id: "x", tables: { b_c: [] } },
        { id: "x-b", tables: { c: [] } },
      ],
      [
        ["app_x.b_c", "app_data.x__b_c"],
        ["app_x_b.c", "app_data.x_b__c"],
        ["app_x_b.c", "app_x_b.x_b$_c"],
      ],
    ],
  ] as [string, OldApp[], [string, string][]][])(
    "costs no row, wherever the move stopped and whatever the update says to drop: %s",
    { timeout: 120_000 },
    async (_, apps, pairs) => {
      await cloudWith(apps);
      const expected = await expectedTables(apps);
      const dropped = new Set<string>();
      for (let changes = 0; ; changes++) {
        await cloudWith(apps);
        cluster.changesLeft = changes;
        const stopped = /Connection terminated/.test((await failure()) ?? "");
        cluster.changesLeft = null;
        for (const app of apps) {
          const owners = await texts(
            `SELECT pg_get_userbyid(nspowner) AS v FROM pg_namespace WHERE nspname = '${oldSchema(app.id)}'`,
          );
          if (owners[0] !== oldRole(app.id)) continue;
          for (const [table, index] of Object.entries(app.tables))
            await createOldTable(pg, app.id, table, index).catch((err: Error) =>
              expect(err.message).toMatch(/relation "pk_.*" already exists/),
            );
        }
        for (let reason = await failure(); reason; reason = await failure()) {
          const name = /Drop (\S+), which has no rows/.exec(reason)?.[1];
          expect(name, `stopped after ${changes} changes: ${reason}`).toBeDefined();
          expect(await rowsOf(`SELECT * FROM ${name}`)).toEqual([]);
          await pg.exec(`DROP TABLE ${name}`);
          dropped.add(/: (.*)\. Drop/.exec(reason)![1]!);
        }
        expect(sorted(await appTables()), `stopped after ${changes} changes`).toEqual(expected);
        if (!stopped) break;
      }
      expect([...dropped].sort()).toEqual(
        pairs.map((pair) => pair.map((n) => `"${n.replace(".", '"."')}"`).join(" and ")),
      );
    },
  );
});

describe("a change that the database refuses for a conflict", () => {
  // DSQL answers 40001 for any statement, and the statement changed nothing.
  it.each([/SET SCHEMA/, /RENAME TO/, /^DROP SCHEMA/, /^GRANT USAGE ON SCHEMA "app_data"/])(
    "runs again in the same run: %s",
    async (statement) => {
      await cloudWith(SAME_INDEX_NAMES);
      const expected = await expectedTables(SAME_INDEX_NAMES);
      cluster.conflictOnce = statement;
      await run();
      expect(cluster.conflictOnce).toBeNull();
      expect(sorted(await appTables())).toEqual(expected);
    },
  );
});

describe("a cloud of release 1", () => {
  const photos: OldApp = { id: "photos", tables: { image_enriched: ["body"] } };

  it("takes both moves in one run, the second over what the first left (MIGRATE-025)", async () => {
    await run({ migrations: CLOUD_MIGRATIONS.slice(0, 1) });
    await createOldAppSchema(pg, photos);
    const expected = await expectedTables([photos]);
    const { ran } = await run();
    expect(ran).toEqual(idsFrom("0002_common_data"));
    expect(sorted(await appTables())).toEqual(expected);
    expect(
      await texts(`SELECT id AS v FROM platform.schema_migrations WHERE finished_at IS NULL`),
    ).toEqual([]);
  });

  it("takes the second move alone when the first one ran before", async () => {
    await run({ migrations: CLOUD_MIGRATIONS.slice(0, 2) });
    await createOldAppSchema(pg, photos);
    const expected = await expectedTables([photos]);
    expect((await run()).ran).toEqual(idsFrom("0003_app_data"));
    expect(sorted(await appTables())).toEqual(expected);
  });

  it("is refused whole when the second move cannot run, with the first one not started", async () => {
    await run({ migrations: CLOUD_MIGRATIONS.slice(0, 1) });
    await createOldAppSchema(pg, { id: "planner", tables: { daily__notes: [] } });
    await createOldAppSchema(pg, { id: "planner--daily", tables: { notes: [] } });
    await expect(run()).rejects.toThrow("Upgrade 0003_app_data cannot run");
    expect(await texts(`SELECT id AS v FROM platform.schema_migrations`)).toEqual([
      "0001_baseline",
    ]);
    expect(await texts(`SELECT nspname AS v FROM pg_namespace WHERE nspname = 'shared'`)).toEqual([
      "shared",
    ]);
  });
});

describe("the database's own admin, which is no superuser", () => {
  // PGlite's own user may do anything. On DSQL `admin` owns the tables, and it
  // reaches an app's schema only as a member of the app's role.
  it.each([
    ["a cloud with room", [SAME_INDEX_NAMES, [{ id: "data", tables: { notes: [] } }]].flat()],
    ["all 10 schemas", ["c", "d", "e", "f"].map(small).concat(SAME_INDEX_NAMES)],
  ] as [string, OldApp[]][])("moves every table, and owns the result: %s", async (_, apps) => {
    const own = await openDsqlOnPglite();
    try {
      await own.pg.exec(`
        CREATE ROLE admin LOGIN CREATEROLE;
        GRANT CREATE ON DATABASE postgres TO admin;
        SET SESSION AUTHORIZATION admin;
        CREATE ROLE ${INSTALLER};
      `);
      for (const { id } of apps)
        await own.pg.exec(`CREATE ROLE "${oldRole(id)}" LOGIN; GRANT "${oldRole(id)}" TO admin`);
      await cloudWith(apps, own.pg);
      await run({}, own);
      const { rows } = await own.pg.query(
        `SELECT tableowner AS o, count(*)::int AS n FROM pg_tables WHERE schemaname LIKE 'app\\_%' GROUP BY 1`,
      );
      expect(rows).toEqual([{ o: "admin", n: apps.length * 4 }]);
      expect((await own.pg.query(`SELECT 1 FROM pg_default_acl`)).rows).toEqual([]);
      const { rows: owner } = await own.pg.query(
        `SELECT pg_get_userbyid(nspowner) AS o FROM pg_namespace WHERE nspname LIKE 'app\\_%'`,
      );
      expect(owner).toEqual([{ o: "admin" }]);
    } finally {
      await own.close();
    }
  });
});
