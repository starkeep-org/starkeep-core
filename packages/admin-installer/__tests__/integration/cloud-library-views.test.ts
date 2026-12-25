/**
 * Migration `0007_library_views` of the cloud database (STA-461), on PGlite
 * held to DSQL's rules with the real roles: who may view whose library, who
 * reaches the rows, and a cloud without the upgrade that has number 0006.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { defineMigration, type Migration } from "@starkeep/storage-adapter";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import { appPgRole } from "../../src/cloud-app-tables";
import {
  CLOUD_MIGRATIONS,
  migrateCloudDatabase,
  type CloudMigrateOptions,
} from "../../src/dsql-migrations";
import { applyBaselineDdl, installerPgUser } from "../../src/dsql-schema-init";

const ID = "0007_library_views";
const TABLE = CLOUD_TABLES.libraryViews;
const INSTALLER = installerPgUser("sktest");
const DRIVE = appPgRole("sktest", "starkeep-drive");
const PHOTOS = appPgRole("sktest", "photos");

const UP_TO_HERE = CLOUD_MIGRATIONS.slice(0, CLOUD_MIGRATIONS.findIndex((m) => m.id === ID) + 1);
const BEFORE = UP_TO_HERE.filter((m) => m.id < "0006");

/** Stands for the upgrade 0006 of another branch, which can merge after this one. */
const SIXTH: Migration = defineMigration({
  id: "0006_late",
  steps: [
    {
      kind: "createTable",
      table: "platform.late",
      sql: "CREATE TABLE IF NOT EXISTS platform.late (id text PRIMARY KEY)",
    },
  ],
});

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  pg = cluster.pg;
  for (const role of [INSTALLER, DRIVE, PHOTOS, "manager_ddl", "user_data_owner"])
    await pg.exec(`CREATE ROLE ${role}`);
});
afterAll(() => cluster.close());
beforeEach(async () => {
  cluster.changesLeft = null;
  await dropAllUserSchemas(pg);
});

const run = (options: CloudMigrateOptions = {}) =>
  migrateCloudDatabase(cluster.db, {
    migrations: UP_TO_HERE,
    installer: INSTALLER,
    baseline: () => applyBaselineDdl(cluster.db as never, INSTALLER),
    ...options,
  });

const rowsOf = async (text: string) => (await pg.query(text)).rows;
const rights = () =>
  rowsOf(
    `SELECT grantee AS role, string_agg(privilege_type::text, ' ' ORDER BY privilege_type::text) AS may
     FROM information_schema.role_table_grants
     WHERE table_schema = 'platform' AND table_name = 'library_views' AND grantee <> grantor
     GROUP BY 1 ORDER BY 1`,
  );
const RIGHTS = [
  { role: DRIVE, may: "DELETE INSERT SELECT UPDATE" },
  { role: INSTALLER, may: "DELETE SELECT" },
];
const INSERT = `INSERT INTO ${TABLE} (id, owner_user_id, owner_email, app_id, created_at_ms)
  VALUES ('v1', 'ada', 'ada@example.com', 'photos', 1) ON CONFLICT (id) DO NOTHING`;

async function as<T>(role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec(`RESET ROLE`);
  }
}

describe("the table of the views of a library", () => {
  it("comes with a new cloud, and opens no library", async () => {
    expect(await run()).toMatchObject({ outcome: "created", head: ID });
    expect(await rowsOf(`SELECT * FROM ${TABLE}`)).toEqual([]);
    expect(await rights()).toEqual(RIGHTS);
  });

  it("comes to an up-to-date cloud with no question, wherever a run stopped", async () => {
    await run({ migrations: BEFORE });
    cluster.seen.statements.length = 0;
    expect((await run()).ran).toEqual([ID]);
    const changes = cluster.seen.statements.filter((s) => !/^SELECT/i.test(s)).length;
    for (let left = 1; left < changes; left += 1) {
      await dropAllUserSchemas(pg);
      await run({ migrations: BEFORE });
      cluster.changesLeft = left;
      await run().then(
        () => expect.fail(`the run did not stop after ${left}`),
        (err: Error) => expect(err.message, `after ${left}`).toContain("Connection terminated"),
      );
      cluster.changesLeft = null;
      await run();
      expect(await rights(), `after ${left}`).toEqual(RIGHTS);
    }
  });

  it("comes to a cloud without upgrade 0006, which can follow later", async () => {
    await run({ migrations: BEFORE });
    expect((await run()).ran).toEqual([ID]);
    await pg.exec(INSERT);
    const later = [...BEFORE, SIXTH, ...UP_TO_HERE.slice(BEFORE.length)];
    expect((await run({ migrations: later })).ran).toEqual([SIXTH.id]);
    expect(await run({ migrations: later })).toMatchObject({ outcome: "current", ran: [] });
    // The view stayed, and the build without 0006 still accepts the cloud.
    expect(await rowsOf(`SELECT id FROM ${TABLE}`)).toEqual([{ id: "v1" }]);
    expect(await run()).toMatchObject({ outcome: "current", ran: [] });
  });

  it("comes to a cloud that already has a later upgrade, with a build that knows it or not", async () => {
    const ninth: Migration = { ...SIXTH, id: "0009_early" };
    for (const known of [UP_TO_HERE, [...UP_TO_HERE, ninth]]) {
      await dropAllUserSchemas(pg);
      await run({ migrations: [...BEFORE, ninth] });
      expect((await run({ migrations: known })).ran).toEqual([ID]);
      expect(await rights()).toEqual(RIGHTS);
      expect(await run({ migrations: known })).toMatchObject({ outcome: "current", ran: [] });
    }
  });

  it("comes in one run with upgrade 0006, after it", async () => {
    await run({ migrations: BEFORE });
    const both = [...BEFORE, SIXTH, ...UP_TO_HERE.slice(BEFORE.length)];
    expect((await run({ migrations: both })).ran).toEqual([SIXTH.id, ID]);
    expect(await rights()).toEqual(RIGHTS);
  });
});

describe("who reaches the views", () => {
  const READ = `SELECT * FROM ${TABLE}`;
  const UPDATE = `UPDATE ${TABLE} SET viewer_user_id = 'bob'`;
  const DELETE = `DELETE FROM ${TABLE}`;
  const refused = async (statement: string) =>
    expect(pg.query(statement), statement).rejects.toThrow("permission denied");

  beforeEach(async () => {
    await run();
    await pg.exec(`GRANT USAGE ON SCHEMA platform TO ${PHOTOS}`);
    await pg.exec(INSERT);
  });

  it("Drive's role, as which the cloud data server acts, makes, accepts and ends them", async () => {
    await as(DRIVE, async () => {
      for (const statement of [READ, INSERT, UPDATE, DELETE]) await pg.query(statement);
    });
  });

  it("the installer's role sees and ends them, and opens none (ACCESS-599)", async () => {
    await as(INSTALLER, async () => {
      expect((await pg.query(READ)).rows).toHaveLength(1);
      for (const statement of [INSERT, UPDATE]) await refused(statement);
      await pg.query(DELETE);
    });
  });

  it("an app's role reaches none", async () => {
    await as(PHOTOS, async () => {
      for (const statement of [READ, INSERT, UPDATE, DELETE]) await refused(statement);
    });
  });
});
