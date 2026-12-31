/**
 * Migration `0002_common_data` of the cloud database (STA-295, plan for
 * release 2, section C3), over the real baseline DDL on PGlite: the names the
 * code reads, every role's grants, and the keys.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CATEGORIES,
  CLOUD_TABLES,
  hasMetadataTable,
  pgMetadataTableName,
} from "@starkeep/protocol-primitives";
import { defineMigration } from "@starkeep/storage-adapter";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import {
  CLOUD_MIGRATIONS,
  kyselyRunner,
  migrateCloudDatabase,
  recordNothingToCleanUp,
  type CloudMigrateOptions,
} from "../../src/dsql-migrations";
import { applyBaselineDdl } from "../../src/dsql-schema-init";
import { commonDataKeysInUse } from "../../src/old-layout-records";
import { readRecordedApps } from "../../src/recorded-apps";

const INSTALLER = "sktest_installer";
const MOVED = { allowBreaking: true, objectsMoved: ["0002_common_data"] };

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  pg = cluster.pg;
  for (const role of [INSTALLER, "manager_ddl", "user_data_owner", "photos_app"]) {
    await pg.exec(`CREATE ROLE ${role}`);
  }
});
afterAll(() => cluster.close());
beforeEach(async () => {
  await dropAllUserSchemas(pg);
  cluster.seen.maxRowsChanged = 0;
});

/** Up to this move: `cloud-app-data-migration.test.ts` runs the one after it. */
const run = (options: CloudMigrateOptions = {}) =>
  migrateCloudDatabase(cluster.db, {
    migrations: CLOUD_MIGRATIONS.slice(0, 2),
    installer: INSTALLER,
    baseline: () => applyBaselineDdl(cluster.db as never, INSTALLER),
    ...options,
  });

/** A cloud on release 1 with `n` files of one member, and an installed app's grants. */
async function releaseOneCloud(n = 1): Promise<void> {
  await run({ migrations: CLOUD_MIGRATIONS.slice(0, 1) });
  await pg.query(
    `INSERT INTO shared.records (user_id, id, type, created_at, updated_at, node_id,
       content_hash, object_storage_key, size_bytes, origin_app_id)
     SELECT 'u1', 'r' || i, 'image/jpeg', 'c', 'u', 'n', 'h' || i, 'shared/u1/image/h' || i, 1, 'photos'
     FROM generate_series(1, $1) AS i`,
    [n],
  );
  await pg.query(
    `INSERT INTO shared.object_availability (user_id, object_storage_key, state, observed_at_ms)
     SELECT user_id, object_storage_key, 'instant', 1 FROM shared.records`,
  );
  await pg.exec(`
    INSERT INTO shared.app_registry (app_id, version) VALUES ('photos', '1.0.0');
    INSERT INTO shared.access_grants (app_id, type_id, access) VALUES ('photos', 'image', 'read');
    GRANT USAGE ON SCHEMA shared TO photos_app;
    GRANT SELECT ON shared.records TO photos_app;
  `);
}

/** Every grant on every table, by the table's own name, which the migration keeps. */
async function grants(): Promise<string[]> {
  const { rows } = await pg.query(
    `SELECT table_name || ' ' || grantee || ' ' || privilege_type AS g
     FROM information_schema.role_table_grants
     WHERE table_schema IN ('shared', 'common_data', 'platform')
       AND table_name NOT IN ('schema_migrations', 'maintenance') ORDER BY 1`,
  );
  return (rows as { g: string }[]).map((r) => r.g);
}

const keys = async (table: string) =>
  (
    (await pg.query(`SELECT object_storage_key AS k FROM ${table} ORDER BY 1`)).rows as {
      k: string;
    }[]
  ).map((r) => r.k);

/** What the role refresh reads, as the installer role with its own grants. */
async function recordedApps() {
  await pg.exec(`SET ROLE ${INSTALLER}`);
  try {
    return await readRecordedApps((text, values) => pg.query(text, values) as never);
  } finally {
    await pg.exec(`RESET ROLE`);
  }
}

describe("commonDataKeysInUse", () => {
  it("answers the keys that any member's record names, live or in the Trash (SHARED-219)", async () => {
    await releaseOneCloud(3);
    await run(MOVED);
    await pg.exec(`
      UPDATE common_data.records SET deleted_at = 'd' WHERE id = 'r2';
      UPDATE common_data.records SET user_id = 'u2' WHERE id = 'r3';
    `);
    const key = (n: number) => `common-data/u1/image/h${n}`;
    const asked = [...Array.from({ length: 1200 }, (_, i) => key(i + 10)), key(1), key(2), key(3)];
    expect(
      (await commonDataKeysInUse((text, values) => pg.query(text, values) as never, asked)).sort(),
    ).toEqual([key(1), key(2), key(3)]);
  });
});

describe("the cloud's move to the common data layout", () => {
  it("leaves every table under the name the code reads, with its rows, and no shared schema", async () => {
    await releaseOneCloud();
    expect((await run(MOVED)).ran).toEqual(["0002_common_data"]);

    const metadata = CATEGORIES.filter((c) => hasMetadataTable(c.id)).map((c) =>
      pgMetadataTableName(c.id),
    );
    // `0005_account_apps`, `0007_library_views`, `0012_public_link_page` and
    // `0013_app_groups` make these.
    const {
      accounts,
      appEntitlements,
      libraryViews,
      publicLinkPages,
      appGroups,
      appGroupMembers,
      ...moved
    } = CLOUD_TABLES;
    for (const table of [...Object.values(moved), ...metadata]) {
      const { rows } = await pg.query(`SELECT to_regclass($1) IS NOT NULL AS found`, [table]);
      expect({ table, ...(rows[0] as object) }).toEqual({ table, found: true });
    }
    const schemas = await pg.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'shared'`);
    expect(schemas.rows).toEqual([]);
    expect((await pg.query(`SELECT app_id FROM ${CLOUD_TABLES.appRegistry}`)).rows).toEqual([
      { app_id: "photos" },
    ]);
  });

  it("keeps every role's grants on every table it moves", async () => {
    await releaseOneCloud();
    const before = await grants();
    expect(before.length).toBeGreaterThan(50);
    await run(MOVED);
    expect(await grants()).toEqual(before);
    // A grant on a table helps only a role that may resolve the schema's names.
    for (const role of [INSTALLER, "manager_ddl", "user_data_owner", "photos_app"]) {
      const { rows } = await pg.query(
        `SELECT has_schema_privilege($1, 'common_data', 'USAGE') AS common,
                has_schema_privilege($1, 'platform', 'USAGE') AS platform`,
        [role],
      );
      expect({ role, ...(rows[0] as object) }).toEqual({ role, common: true, platform: true });
    }
  });

  it("rewrites each file's key in batches under DSQL's row limit", async () => {
    await releaseOneCloud(2500);
    cluster.seen.maxRowsChanged = 0;
    await run(MOVED);
    for (const table of [CLOUD_TABLES.records, CLOUD_TABLES.objectAvailability]) {
      const after = await keys(table);
      expect(after).toHaveLength(2500);
      expect(after.every((k) => k.startsWith("common-data/u1/image/h"))).toBe(true);
    }
    expect(cluster.seen.maxRowsChanged).toBe(1000);
  });

  it("finishes at the next run wherever the first one stopped (CLOUD-SETUP-216)", async () => {
    const migration = CLOUD_MIGRATIONS[1]!;
    for (let done = 0; done < migration.steps.length; done += 1) {
      await dropAllUserSchemas(pg);
      await releaseOneCloud();
      const stopped = defineMigration({
        ...migration,
        steps: [
          ...migration.steps.slice(0, done),
          { kind: "createTable", table: "x", sql: "CREATE TABLE ((" },
        ],
      });
      await expect(
        run({ ...MOVED, migrations: [CLOUD_MIGRATIONS[0]!, stopped] }),
      ).rejects.toMatchObject({ code: "FAILED" });
      // The rerun refreshes the apps' roles before it finishes the migration.
      expect(await recordedApps()).toEqual([{ appId: "photos", manifest: null }]);
      await run(MOVED);
      expect(await keys(CLOUD_TABLES.records)).toEqual(["common-data/u1/image/h1"]);
      expect((await pg.query(`SELECT app_id FROM ${CLOUD_TABLES.accessGrants}`)).rows).toEqual([
        { app_id: "photos" },
      ]);
    }
  });

  it("leaves the apps' recorded manifests readable to the installer on both sides (SHARED-218)", async () => {
    await releaseOneCloud();
    const manifest = { infraRequirements: { fileAccessAll: true } };
    await pg.query(`UPDATE shared.app_registry SET manifest = $1`, [JSON.stringify(manifest)]);
    expect(await recordedApps()).toEqual([{ appId: "photos", manifest }]);
    await run(MOVED);
    expect(await recordedApps()).toEqual([{ appId: "photos", manifest }]);
  });

  it("records the cleanup once, whoever ran it", async () => {
    await releaseOneCloud();
    await run(MOVED);
    const sql = kyselyRunner(cluster.db);
    await recordNothingToCleanUp(sql, ["0002_common_data"], "first");
    await recordNothingToCleanUp(sql, ["0002_common_data"], "second");
    const { rows } = await pg.query(
      `SELECT id, build FROM platform.schema_migrations WHERE id LIKE 'cleanup/%'`,
    );
    expect(rows).toEqual([{ id: "cleanup/0002_common_data", build: "first" }]);
  });

  it("runs on a new cloud with no question and no files to move (MIGRATE-030)", async () => {
    const result = await run();
    expect(result).toMatchObject({ outcome: "created", head: "0002_common_data" });
    const { rows } = await pg.query(`SELECT id FROM platform.schema_migrations ORDER BY id`);
    expect(rows).toEqual([
      { id: "0001_baseline" },
      { id: "0002_common_data" },
      { id: "cleanup/0002_common_data" },
    ]);
  });
});
