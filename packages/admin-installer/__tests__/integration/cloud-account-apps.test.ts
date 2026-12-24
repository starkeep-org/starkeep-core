/**
 * Migration `0005_account_apps` of the cloud database (STA-351), on PGlite
 * held to DSQL's rules with the real roles: which apps each account may use,
 * who reads the choices and who writes them, and a run that stops anywhere.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { createOldAppSchema } from "../helpers/app-schemas";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import { appPgRole } from "../../src/cloud-app-tables";
import {
  CLOUD_MIGRATIONS,
  migrateCloudDatabase,
  type CloudMigrateOptions,
} from "../../src/dsql-migrations";
import { applyBaselineDdl, installerPgUser } from "../../src/dsql-schema-init";

const INSTALLER = installerPgUser("sktest");
const DRIVE = appPgRole("sktest", "starkeep-drive");
const PLANNER = appPgRole("sktest", "planner");
const TABLES = [CLOUD_TABLES.accounts, CLOUD_TABLES.appEntitlements];

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  pg = cluster.pg;
  for (const role of [INSTALLER, DRIVE, PLANNER, "manager_ddl", "user_data_owner"])
    await pg.exec(`CREATE ROLE ${role}`);
});
afterAll(() => cluster.close());
beforeEach(async () => {
  cluster.changesLeft = null;
  await dropAllUserSchemas(pg);
});

const run = (options: CloudMigrateOptions = {}) =>
  migrateCloudDatabase(cluster.db, {
    installer: INSTALLER,
    baseline: () => applyBaselineDdl(cluster.db as never, INSTALLER),
    ...options,
  });
/** The upgrades up to the one that adds the two tables. */
const APPS = CLOUD_MIGRATIONS.slice(0, 5);
const BREAKING = { allowBreaking: true, objectsMoved: ["0002_common_data"] };

/** A cloud on the first `n` migrations, with one installed app's tables when they have a schema. */
async function cloudOn(n: number): Promise<void> {
  await dropAllUserSchemas(pg);
  await run({ ...BREAKING, migrations: CLOUD_MIGRATIONS.slice(0, n) });
  if (n < 3) await createOldAppSchema(pg, { id: "planner", tables: { notes: [] } });
}

const rowsOf = async (text: string) => (await pg.query(text)).rows;

/** Who may do what with the two tables, beside their owner. */
const rights = () =>
  rowsOf(
    `SELECT table_name AS t, grantee AS role, string_agg(privilege_type::text, ' ' ORDER BY privilege_type::text) AS may
     FROM information_schema.role_table_grants
     WHERE table_schema = 'platform' AND table_name IN ('accounts', 'app_entitlements')
       AND grantee <> grantor
     GROUP BY 1, 2 ORDER BY 1, 2`,
  );
const RIGHTS = ["accounts", "app_entitlements"].flatMap((t) => [
  { t, role: DRIVE, may: "SELECT" },
  { t, role: INSTALLER, may: "DELETE INSERT SELECT UPDATE" },
]);
const unfinished = () =>
  rowsOf(`SELECT id FROM platform.schema_migrations WHERE finished_at IS NULL`);

async function as<T>(role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec(`RESET ROLE`);
  }
}

describe("the tables of each account's apps", () => {
  it("come with a new cloud, and say nothing about any account", async () => {
    expect(await run()).toMatchObject({ outcome: "created", head: CLOUD_MIGRATIONS.at(-1)!.id });
    for (const table of TABLES) expect(await rowsOf(`SELECT * FROM ${table}`)).toEqual([]);
    expect(await rights()).toEqual(RIGHTS);
  });

  // The upgrade adds tables alone, so it asks the operator nothing, and no
  // account gains a row that could limit it (CLOUD-SETUP-261).
  it("come to an up-to-date cloud with no question, and limit no account", async () => {
    await cloudOn(4);
    expect((await run()).ran[0]).toBe("0005_account_apps");
    for (const table of TABLES) expect(await rowsOf(`SELECT * FROM ${table}`)).toEqual([]);
    expect(await rights()).toEqual(RIGHTS);
  });

  it.each([1, 2])(
    "come in the window that moves the data of a cloud on %i upgrades, wherever a run stopped",
    async (n) => {
      await cloudOn(n);
      const before = CLOUD_MIGRATIONS.slice(n, 4).map((m) => m.id);
      cluster.seen.statements.length = 0;
      expect((await run({ ...BREAKING, migrations: APPS })).ran).toEqual([
        ...before,
        "0005_account_apps",
      ]);
      const changes = cluster.seen.statements.filter((s) => !/^SELECT/i.test(s)).length;
      const added = cluster.seen.statements.findIndex((s) => s.includes(TABLES[0]!));
      expect(added).toBeGreaterThan(0);

      // Each stop inside this migration, and the last changes of the move before it.
      for (let left = changes - 12; left < changes; left += 1) {
        await cloudOn(n);
        cluster.changesLeft = left;
        await expect(run({ ...BREAKING, migrations: APPS }), `after ${left}`).rejects.toThrow(
          "Connection terminated",
        );
        cluster.changesLeft = null;
        await run({ ...BREAKING, migrations: APPS });
        expect(await rights(), `after ${left}`).toEqual(RIGHTS);
        expect(await unfinished()).toEqual([]);
      }
    },
  );

  it("keep the operator's choices through a run that repeats every statement", async () => {
    await run();
    await pg.exec(`
      INSERT INTO ${TABLES[0]} VALUES ('u1', false);
      INSERT INTO ${TABLES[1]} VALUES ('u1', 'planner');
      DELETE FROM platform.schema_migrations WHERE id = '0005_account_apps';
    `);
    expect((await run()).ran).toEqual(["0005_account_apps"]);
    expect(await rowsOf(`SELECT * FROM ${TABLES[0]}`)).toEqual([
      { user_id: "u1", all_apps: false, display_name: null },
    ]);
    expect(await rowsOf(`SELECT * FROM ${TABLES[1]}`)).toEqual([
      { user_id: "u1", app_id: "planner" },
    ]);
  });
});

describe("who reaches the choices", () => {
  const CHANGES = [
    `INSERT INTO ${TABLES[0]} VALUES ('u2', true)`,
    `UPDATE ${TABLES[0]} SET all_apps = true`,
    `DELETE FROM ${TABLES[0]}`,
    `INSERT INTO ${TABLES[1]} VALUES ('u1', 'photos')`,
    `UPDATE ${TABLES[1]} SET app_id = 'probe' WHERE app_id = 'photos'`,
    `DELETE FROM ${TABLES[1]}`,
  ];
  const READS = TABLES.map((t) => `SELECT * FROM ${t}`);

  beforeEach(async () => {
    await run();
    await pg.exec(`
      GRANT USAGE ON SCHEMA platform TO ${PLANNER};
      INSERT INTO ${TABLES[0]} VALUES ('u1', false);
      INSERT INTO ${TABLES[1]} VALUES ('u1', 'planner');
    `);
  });

  it("the installer's role reads and changes them", async () => {
    await as(INSTALLER, async () => {
      for (const statement of [...READS, ...CHANGES]) await pg.query(statement);
    });
  });

  it("Drive's role, which the cloud data server asks with, only reads them", async () => {
    await as(DRIVE, async () => {
      for (const read of READS) expect((await pg.query(read)).rows).toHaveLength(1);
      for (const change of CHANGES)
        await expect(pg.query(change), change).rejects.toThrow("permission denied");
    });
  });

  it("an app's role neither reads nor changes them", async () => {
    await as(PLANNER, async () => {
      for (const statement of [...READS, ...CHANGES])
        await expect(pg.query(statement), statement).rejects.toThrow("permission denied");
    });
  });
});
