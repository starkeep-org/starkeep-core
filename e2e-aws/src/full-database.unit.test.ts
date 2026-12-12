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
  finishedUpgrades,
  moveProgress,
  removeFillers,
  removeMadeUpApps,
  rowsOf,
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
    expect(Object.keys(before)).toHaveLength(10);
    expect(Object.values(before).every((rows) => rows.length === 1)).toBe(true);
    expect((await moveProgress(sql)).started).toBe(false);

    // Each run stops after a few changes, as a killed one does, and the next takes it up.
    // A run that stopped before it got further than the last one gives the next one more.
    const waited = new Set<string>();
    const places = async () =>
      (await sql<{ at: string }>(`SELECT schemaname || '.' || tablename AS at FROM pg_tables`))
        .map((r) => r.at)
        .concat(await ownSchemas(sql))
        .sort()
        .join();
    let stops = 0;
    for (let changes = 0, last = ""; ; stops++) {
      cluster.changesLeft = changes;
      const stopped = await migrate(3).then(
        () => null,
        (err: unknown) => err,
      );
      cluster.changesLeft = null;
      if (!stopped) break;
      expect(String(stopped)).toContain("Connection terminated");
      const progress = await moveProgress(sql);
      for (const name of progress.inPlatform) waited.add(name);
      if (progress.started) expect(await finishedUpgrades(sql)).not.toContain("0003_app_data");
      const now = await places();
      if (now === last) changes++;
      last = now;
    }
    expect(stops).toBeGreaterThan(10);
    expect([...waited]).toEqual(["2do$_list_notes"]);
    expect(await finishedUpgrades(sql)).toContain("0003_app_data");
    expect(await moveProgress(sql)).toEqual({ inPlatform: [], started: true, unfinished: false });
    expect(await appSchemas(sql)).toEqual([]);
    expect(await rowsOf(sql, ["app_data"])).toEqual(before);
    expect((await appTableIndexes(sql)).notReady).toEqual([]);
    expect((await appTableIndexes(sql)).names).toHaveLength(20);
    expect(await appTableRights(sql, "sktest")).toEqual({ missing: [], foreign: [] });
    const table = `app_data."2do__list_notes"`;
    await sql(`REVOKE DELETE ON ${table} FROM sktest_app_2do`);
    await sql(`GRANT SELECT ON ${table} TO sktest_app_2do_list`);
    expect(await appTableRights(sql, "sktest")).toEqual({
      missing: ["2do__list_notes DELETE"],
      foreign: ["2do__list_notes sktest_app_2do_list SELECT"],
    });
    await sql(`REVOKE SELECT ON ${table} FROM sktest_app_2do_list`);
    expect((await rightsByDefault(sql)).schemas).toEqual(["common_data"]);
    for (const { name, writers } of (await installerFacts(sql)).appTables)
      expect(writers).toContain(`sktest_app_${name.split("__")[0]}`);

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
