/**
 * Migration `0013_app_groups` of the cloud database (STA-625), on PGlite held to
 * DSQL's rules: the lists of groups and the registries' column for tables with
 * groups.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import { appPgRole } from "../../src/cloud-app-tables";
import {
  APP_GROUPS_MIGRATION_ID,
  CLOUD_MIGRATIONS,
  migrateCloudDatabase,
  type CloudMigrateOptions,
} from "../../src/dsql-migrations";
import { applyBaselineDdl, installerPgUser } from "../../src/dsql-schema-init";

const INSTALLER = installerPgUser("sktest");
const DRIVE = appPgRole("sktest", "starkeep-drive");
const BEFORE = CLOUD_MIGRATIONS.slice(
  0,
  CLOUD_MIGRATIONS.findIndex((m) => m.id === APP_GROUPS_MIGRATION_ID),
);

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  pg = cluster.pg;
  for (const role of [INSTALLER, DRIVE, "manager_ddl", "user_data_owner"])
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

/** The rights of a role on the two lists. */
const rightsOf = async (role: string) =>
  (
    await pg.query<{ right: string }>(
      `SELECT table_name || ' ' || privilege_type AS right FROM information_schema.role_table_grants
       WHERE grantee = $1 AND table_name IN ('app_groups', 'app_group_members') ORDER BY 1`,
      [role],
    )
  ).rows.map((row) => row.right);

it("comes to a cloud with no question, and leaves every entry as it is", async () => {
  await run({ migrations: BEFORE });
  await pg.exec(`INSERT INTO platform.app_syncable_namespaces
    (app_id, tables_json, files_enabled, shared_tables_json, shared_files_enabled)
    VALUES ('planner', '[]', true, '[1]', true)`);
  expect((await run()).ran).toEqual([APP_GROUPS_MIGRATION_ID]);
  const { rows } = await pg.query(`SELECT * FROM platform.app_syncable_namespaces`);
  expect(rows).toEqual([
    {
      app_id: "planner",
      tables_json: "[]",
      files_enabled: true,
      shared_tables_json: "[1]",
      shared_files_enabled: true,
      group_tables_json: null,
    },
  ]);
});

it.each([1, 2, 3, 4, 5])("arrives in full after a stop %i changes into it", async (changes) => {
  await run({ migrations: BEFORE });
  cluster.changesLeft = changes;
  await expect(run()).rejects.toThrow("Connection terminated");
  cluster.changesLeft = null;
  await run();
  for (const table of ["app_syncable_namespaces", "retained_app_data"]) {
    expect((await pg.query(`SELECT group_tables_json FROM platform.${table}`)).rows).toEqual([]);
  }
  expect(await rightsOf(DRIVE)).toHaveLength(7);
});

it("lets Starkeep Drive's role keep the lists, delete no group, and opens them to nobody else", async () => {
  await run();
  expect(await rightsOf(DRIVE)).toEqual([
    "app_group_members DELETE",
    "app_group_members INSERT",
    "app_group_members SELECT",
    "app_group_members UPDATE",
    "app_groups INSERT",
    "app_groups SELECT",
    "app_groups UPDATE",
  ]);
  expect(await rightsOf(INSTALLER)).toEqual([]);
  expect(await rightsOf("PUBLIC")).toEqual([]);
});
