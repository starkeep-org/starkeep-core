/**
 * Migration `0010_app_shared_data` of the cloud database (STA-463), on PGlite
 * held to DSQL's rules: the registries' columns for the tables that all users
 * of an app keep together.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import { appPgRole } from "../../src/cloud-app-tables";
import {
  APP_SHARED_DATA_MIGRATION_ID,
  CLOUD_MIGRATIONS,
  migrateCloudDatabase,
  type CloudMigrateOptions,
} from "../../src/dsql-migrations";
import { applyBaselineDdl, installerPgUser } from "../../src/dsql-schema-init";

const INSTALLER = installerPgUser("sktest");
const at = CLOUD_MIGRATIONS.findIndex((m) => m.id === APP_SHARED_DATA_MIGRATION_ID);
const BEFORE = CLOUD_MIGRATIONS.slice(0, at);
const THIS = CLOUD_MIGRATIONS.slice(at, at + 1);
/** A cloud that has none of the four upgrades before this one. */
const WITHOUT_0006_TO_0009 = BEFORE.filter((m) => m.id < "0006");

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  pg = cluster.pg;
  for (const role of [
    INSTALLER,
    appPgRole("sktest", "starkeep-drive"),
    "manager_ddl",
    "user_data_owner",
  ])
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
const rows = async (table: string) => (await pg.query(`SELECT * FROM platform.${table}`)).rows;
const ENTRY = { app_id: "planner", tables_json: "[]", files_enabled: true };
const EMPTY = { shared_tables_json: null, shared_files_enabled: null };

describe("the registries' columns for shared tables", () => {
  it.each([
    ["an up-to-date cloud", BEFORE],
    ["a cloud without 0006 to 0009", WITHOUT_0006_TO_0009],
  ])("come to %s with no question, and leave every entry as it is", async (_name, before) => {
    await run({ migrations: before });
    await pg.exec(`
      INSERT INTO platform.app_syncable_namespaces (app_id, tables_json, files_enabled)
        VALUES ('planner', '[]', true);
      INSERT INTO platform.retained_app_data (app_id, name, tables_json, files_enabled)
        VALUES ('planner', 'Planner', '[]', true);
    `);
    expect((await run({ migrations: [...before, ...THIS] })).ran).toEqual([
      APP_SHARED_DATA_MIGRATION_ID,
    ]);
    expect(await rows("app_syncable_namespaces")).toEqual([{ ...ENTRY, ...EMPTY }]);
    expect(await rows("retained_app_data")).toEqual([
      { ...ENTRY, ...EMPTY, name: "Planner", retained_at: expect.any(Date) as Date },
    ]);
    // The upgrades that waited, and the later ones, still run afterwards.
    const waited = CLOUD_MIGRATIONS.filter((m) => ![...before, ...THIS].includes(m)).map(
      (m) => m.id,
    );
    expect((await run()).ran).toEqual(waited);
  });

  it.each([1, 2, 3])("arrive in full after a stop %i changes into the upgrade", async (changes) => {
    await run({ migrations: BEFORE });
    cluster.changesLeft = changes;
    await expect(run()).rejects.toThrow("Connection terminated");
    cluster.changesLeft = null;
    await run();
    for (const table of ["app_syncable_namespaces", "retained_app_data"]) {
      const { rows: columns } = await pg.query<{ c: string }>(
        `SELECT column_name AS c FROM information_schema.columns
         WHERE table_schema = 'platform' AND table_name = $1 AND column_name LIKE 'shared%' ORDER BY 1`,
        [table],
      );
      expect(columns.map((r) => r.c)).toEqual(["shared_files_enabled", "shared_tables_json"]);
    }
  });
});
