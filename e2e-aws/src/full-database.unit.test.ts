import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  openDsqlOnPglite,
  type DsqlOnPglite,
} from "../../packages/admin-installer/__tests__/helpers/dsql-on-pglite.js";
import {
  CLOUD_MIGRATIONS,
  kyselyRunner,
  migrateCloudDatabase,
} from "../../packages/admin-installer/src/dsql-migrations/index.js";
import { applyBaselineDdl } from "../../packages/admin-installer/src/dsql-schema-init.js";
import {
  appSchemas,
  appTableIndexes,
  appTableRights,
  installerFacts,
  ownSchemas,
  rightsByDefault,
  type Sql,
} from "./cloud-database.js";
import {
  addMadeUpApps,
  fillSchemas,
  removeFillers,
  removeMadeUpApps,
  rowsOf,
  tablesInPlatform,
  whyNotDisposable,
} from "./full-database.js";

describe("the stacks that the full-database suite may change", () => {
  const live = [{ configPath: "/op/config.json", stackPrefix: "sktestlive", region: "us-east-2" }];
  const cluster = {
    deletionProtectionEnabled: false,
    tags: { "starkeep:stackPrefix": "sktest95" },
  };

  it("are a test prefix's alone, before any request to AWS", () => {
    expect(whyNotDisposable("sktest95", live)).toBeNull();
    expect(whyNotDisposable("starkeep", live)).toContain("is no test stack");
    expect(whyNotDisposable("", live)).toContain("is no test stack");
    expect(whyNotDisposable("sktestlive", live)).toContain("/op/config.json");
  });

  it("have a database without deletion protection, tagged with the prefix", () => {
    expect(whyNotDisposable("sktest95", live, cluster)).toBeNull();
    for (const other of [
      { ...cluster, deletionProtectionEnabled: true },
      { tags: cluster.tags },
      { ...cluster, tags: { "starkeep:stackPrefix": "starkeep" } },
      { deletionProtectionEnabled: false },
    ])
      expect(whyNotDisposable("sktest95", live, other)).not.toBeNull();
  });
});

describe("the steps of the full-database suite, on PGlite with DSQL's limit", () => {
  const INSTALLER = "sktest_installer";
  let cluster: DsqlOnPglite;
  let sql: Sql;
  const migrate = (count: number) =>
    migrateCloudDatabase(cluster.db, {
      installer: INSTALLER,
      baseline: () => applyBaselineDdl(cluster.db as never, INSTALLER),
      allowBreaking: true,
      objectsMoved: ["0002_common_data"],
      migrations: CLOUD_MIGRATIONS.slice(0, count),
    });

  beforeAll(async () => {
    cluster = await openDsqlOnPglite();
    const run = kyselyRunner(cluster.db);
    sql = async <T>(text: string, values?: unknown[]) => (await run(text, values)).rows as T[];
    for (const role of ["admin", INSTALLER, "manager_ddl", "user_data_owner"])
      await cluster.pg.exec(`CREATE ROLE ${role}`);
    await migrate(2);
  });
  afterAll(() => cluster.close());

  it("fill a database, find every row after the upgrade, and leave nothing behind", async () => {
    await addMadeUpApps(sql, "sktest");
    await addMadeUpApps(sql, "sktest");
    const fillers = await fillSchemas(sql);
    expect(await fillSchemas(sql)).toEqual(fillers);
    expect(await ownSchemas(sql)).toHaveLength(10);
    const before = await rowsOf(sql, await appSchemas(sql));
    expect(Object.keys(before)).toEqual(["2do__list_notes", "2do_list__notes"]);
    expect(Object.values(before).map((rows) => rows.length)).toEqual([1, 1]);

    const waited = new Set<string>();
    const pgQuery = cluster.pg.query.bind(cluster.pg);
    cluster.pg.query = (async (text: string, values?: unknown[]) => {
      const result = await pgQuery(text, values as never);
      if (/SET SCHEMA "platform"/.test(text))
        for (const name of await tablesInPlatform(
          async <T>(t: string) => (await pgQuery(t)).rows as T[],
        ))
          waited.add(name);
      return result;
    }) as typeof cluster.pg.query;
    await migrate(3);
    cluster.pg.query = pgQuery as typeof cluster.pg.query;

    expect([...waited]).toEqual(["2do$_list_notes"]);
    expect(await tablesInPlatform(sql)).toEqual([]);
    expect(await appSchemas(sql)).toEqual([]);
    expect(await rowsOf(sql, ["app_data"])).toEqual(before);
    expect((await appTableIndexes(sql)).notReady).toEqual([]);
    expect((await appTableIndexes(sql)).names).toHaveLength(4);
    expect(await appTableRights(sql, "sktest")).toEqual({ missing: [], foreign: [] });
    expect((await rightsByDefault(sql)).schemas).toEqual(["common_data"]);
    expect((await installerFacts(sql)).appTables.map((t) => t.writers)).toEqual([
      expect.arrayContaining(["sktest_app_2do"]),
      expect.arrayContaining(["sktest_app_2do_list"]),
    ]);

    await removeMadeUpApps(sql, "sktest");
    await removeMadeUpApps(sql, "sktest");
    await removeFillers(sql, fillers);
    expect(await ownSchemas(sql)).toEqual([
      "app_data",
      "common_data",
      "delegation",
      "platform",
      "public_sharing",
    ]);
    expect(await sql(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'sktest_app_2do%'`)).toEqual(
      [],
    );
  });
});
