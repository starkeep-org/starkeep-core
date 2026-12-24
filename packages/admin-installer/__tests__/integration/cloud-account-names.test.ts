/**
 * Migration `0009_account_names` of the cloud database (STA-463), on PGlite
 * held to DSQL's rules with the real roles: the name of each person beside the
 * account's apps. Its number leaves a gap, because other changes hold 0006 to
 * 0008, so it also runs before them here.
 */
import type { PGlite } from "@electric-sql/pglite";
import { compareLedger, defineMigration, type Migration } from "@starkeep/storage-adapter";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import { appPgRole } from "../../src/cloud-app-tables";
import {
  CLOUD_MIGRATIONS,
  migrateCloudDatabase,
  readCloudLedger,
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

/** Stand-ins for the upgrades that other changes add under the numbers in between. */
const BETWEEN: Migration[] = ["0006_first", "0007_second", "0008_third"].map((id, i) =>
  defineMigration({
    id,
    steps: [
      {
        kind: "createTable",
        table: `platform.between_${i}`,
        sql: `CREATE TABLE IF NOT EXISTS platform.between_${i} (id text NOT NULL PRIMARY KEY)`,
      },
      { kind: "addColumn", table: "platform.accounts", column: `between_${i}`, type: "text" },
    ],
  }),
);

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

describe("the upgrades that hold the numbers before it", () => {
  const ALL = [...BEFORE, ...BETWEEN, ...WITH_NAMES.slice(-1)];

  it("run on a cloud that has the names already, and keep them", async () => {
    await run({ migrations: WITH_NAMES });
    await pg.exec(`INSERT INTO platform.accounts VALUES ('u1', false, 'Sam')`);

    const ledger = async () => compareLedger(ALL, (await readCloudLedger(query))!);
    const query = (text: string, values?: unknown[]) => pg.query(text, values) as never;
    expect(await ledger()).toMatchObject({ state: "behind", pendingBreaking: false });
    expect((await run({ migrations: ALL })).ran).toEqual(BETWEEN.map((m) => m.id));
    expect(await ledger()).toMatchObject({ state: "current", pending: [], unknown: [] });
    expect(await accounts()).toEqual([{ user_id: "u1", all_apps: false, display_name: "Sam" }]);
    expect((await run({ migrations: ALL })).outcome).toBe("current");
  });

  it.each([1, 2])("run one by one too, the names after the first %i", async (n) => {
    const some = [...BEFORE, ...BETWEEN.slice(0, n)];
    await run({ migrations: some });
    expect((await run({ migrations: [...some, ...WITH_NAMES.slice(-1)] })).ran).toEqual([NAMES]);
    expect((await run({ migrations: ALL })).ran).toEqual(BETWEEN.slice(n).map((m) => m.id));
  });

  it("finish at the next run after a stop at any of their changes", async () => {
    const changes = async () => {
      cluster.seen.statements.length = 0;
      await run({ migrations: ALL });
      return cluster.seen.statements.filter((s) => !/^SELECT/i.test(s)).length;
    };
    await run({ migrations: WITH_NAMES });
    const total = await changes();
    expect(total).toBeGreaterThan(BETWEEN.length);
    for (let left = 0; left < total; left += 1) {
      await dropAllUserSchemas(pg);
      await run({ migrations: WITH_NAMES });
      cluster.changesLeft = left;
      await expect(run({ migrations: ALL }), `after ${left}`).rejects.toThrow(
        "Connection terminated",
      );
      cluster.changesLeft = null;
      expect((await run({ migrations: ALL })).ran.at(-1)).toBe("0008_third");
    }
  });
});
