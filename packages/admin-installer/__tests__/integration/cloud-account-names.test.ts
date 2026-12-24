/**
 * Migration `0009_account_names` of the cloud database (STA-463), on PGlite
 * held to DSQL's rules with the real roles: the name of each person beside the
 * account's apps.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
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
const NAMES = "0009_account_names";
const at = (id: string) => CLOUD_MIGRATIONS.findIndex((m) => m.id === id);
/** Every upgrade before the names, and those with the names. */
const BEFORE = CLOUD_MIGRATIONS.slice(0, at(NAMES));
const WITH_NAMES = CLOUD_MIGRATIONS.slice(0, at(NAMES) + 1);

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
const accounts = async () =>
  (await pg.query(`SELECT user_id, all_apps, display_name FROM platform.accounts ORDER BY 1`)).rows;

describe("the name of each person", () => {
  it("comes to an up-to-date cloud with no question, and leaves every account's apps", async () => {
    await run({ migrations: BEFORE });
    await pg.exec(`INSERT INTO platform.accounts VALUES ('u1', false), ('u2', true)`);
    expect((await run({ migrations: WITH_NAMES })).ran).toEqual([NAMES]);
    expect(await accounts()).toEqual([
      { user_id: "u1", all_apps: false, display_name: null },
      { user_id: "u2", all_apps: true, display_name: null },
    ]);
  });

  it("stays through a run that repeats the upgrade", async () => {
    await run();
    await pg.exec(`
      INSERT INTO platform.accounts (user_id, all_apps, display_name) VALUES ('u1', false, 'Sam');
      DELETE FROM platform.schema_migrations WHERE id = '${NAMES}';
    `);
    expect((await run()).ran).toEqual([NAMES]);
    expect(await accounts()).toEqual([{ user_id: "u1", all_apps: false, display_name: "Sam" }]);
  });

  it("is written by the installer's role, read by Drive's, and out of reach for an app's", async () => {
    await run();
    await pg.exec(`
      GRANT USAGE ON SCHEMA platform TO ${PLANNER};
      INSERT INTO platform.accounts VALUES ('u1', false);
    `);
    const read = `SELECT display_name FROM platform.accounts`;
    const write = `UPDATE platform.accounts SET display_name = 'Sam'`;
    const as = async (role: string, statement: string) => {
      await pg.exec(`SET ROLE ${role}`);
      try {
        return (await pg.query(statement)).rows;
      } finally {
        await pg.exec(`RESET ROLE`);
      }
    };
    await as(INSTALLER, write);
    expect(await as(DRIVE, read)).toEqual([{ display_name: "Sam" }]);
    for (const [role, statement] of [
      [DRIVE, write],
      [PLANNER, read],
      [PLANNER, write],
    ] as const)
      await expect(as(role, statement), `${role}: ${statement}`).rejects.toThrow(
        "permission denied",
      );
  });
});

describe("a cloud from before the accounts' names that holds people", () => {
  const FIRST = 5;

  it.each(CLOUD_MIGRATIONS.slice(FIRST, at(NAMES) + 1).map((m, i) => [m.id, FIRST + i] as const))(
    "keeps every account when %s is the first upgrade that it lacks",
    async (_first, held) => {
      await run({ migrations: CLOUD_MIGRATIONS.slice(0, held) });
      await pg.exec(`
        INSERT INTO platform.accounts VALUES ('u1', false), ('u2', true);
        INSERT INTO platform.app_entitlements VALUES ('u1', 'planner');
      `);
      // The code that runs until the deploy has no names, and still saves apps.
      const early = await run({ beforeDeploy: true });
      expect(early.ran.at(-1)).toBe(CLOUD_MIGRATIONS.at(-1)!.id);
      await pg.exec(`
        INSERT INTO platform.accounts (user_id, all_apps) VALUES ('u1', true)
          ON CONFLICT (user_id) DO UPDATE SET all_apps = excluded.all_apps;
        UPDATE platform.accounts SET display_name = 'Sam' WHERE user_id = 'u1';
      `);
      expect((await run()).ran).toEqual(early.deferred);
      expect(await accounts()).toEqual([
        { user_id: "u1", all_apps: true, display_name: "Sam" },
        { user_id: "u2", all_apps: true, display_name: null },
      ]);
      expect((await pg.query(`SELECT * FROM platform.app_entitlements`)).rows).toEqual([
        { user_id: "u1", app_id: "planner" },
      ]);
      expect((await run()).outcome).toBe("current");
    },
  );
});
