/**
 * Migration `0008_record_live_since` of the cloud database, on PGlite held to
 * DSQL's rules with the real baseline.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Migration } from "@starkeep/storage-adapter";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";
import { appPgRole } from "../../src/cloud-app-tables";
import { CLOUD_MIGRATIONS, migrateCloudDatabase } from "../../src/dsql-migrations";
import { applyBaselineDdl, installerPgUser } from "../../src/dsql-schema-init";

const ID = "0008_record_live_since";
const EARLIER = CLOUD_MIGRATIONS.filter((m) => m.id < ID);
const THROUGH = CLOUD_MIGRATIONS.filter((m) => m.id <= ID);
const INSTALLER = installerPgUser("sktest");

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  pg = cluster.pg;
  const roles = [INSTALLER, appPgRole("sktest", "starkeep-drive"), "manager_ddl"];
  for (const role of [...roles, "user_data_owner"]) await pg.exec(`CREATE ROLE ${role}`);
});
afterAll(() => cluster.close());

const run = (migrations: readonly Migration[], options = {}) =>
  migrateCloudDatabase(cluster.db, {
    installer: INSTALLER,
    baseline: () => applyBaselineDdl(cluster.db as never, INSTALLER),
    migrations,
    ...options,
  });

const addPhoto = () =>
  pg.exec(`INSERT INTO common_data.records (user_id, id, type, created_at, updated_at, node_id,
      content_hash, object_storage_key, size_bytes, origin_app_id)
    VALUES ('u1', 'r1', 'image', 'c', 'u', 'n', 'h', 'common-data/u1/h', 1, 'photos')`);

/** A cloud before the upgrade that holds one photo. */
beforeEach(async () => {
  cluster.changesLeft = null;
  await dropAllUserSchemas(pg);
  await run(EARLIER, { allowBreaking: true, objectsMoved: ["0002_common_data"] });
  await addPhoto();
});

const photos = async () =>
  (await pg.query(`SELECT id, updated_at, live_since, live_since_as_of FROM common_data.records`))
    .rows;

it("comes with no question, leaves every photo as it was, and finishes after a stop anywhere", async () => {
  let stops = 0;
  for (; ; stops += 1) {
    cluster.changesLeft = stops;
    const stopped = await run(THROUGH).then(
      () => false,
      () => true,
    );
    cluster.changesLeft = null;
    if (!stopped) break;
  }
  expect(stops).toBeGreaterThan(1);
  expect((await run(THROUGH)).ran).toEqual([]);
  expect(await photos()).toEqual([
    { id: "r1", updated_at: "u", live_since: null, live_since_as_of: null },
  ]);
});

it("leaves 0007_library_views to arrive later, on a cloud that has this upgrade already", async () => {
  const VIEWS = "0007_library_views";
  await dropAllUserSchemas(pg);
  await run(
    THROUGH.filter((m) => m.id !== VIEWS),
    { allowBreaking: true, objectsMoved: ["0002_common_data"] },
  );
  await addPhoto();
  await pg.exec(`UPDATE common_data.records SET live_since = 'l', live_since_as_of = 'u'`);

  expect((await run(THROUGH)).ran).toEqual([VIEWS]);
  expect((await pg.query(`SELECT id FROM platform.library_views`)).rows).toEqual([]);
  expect(await photos()).toEqual([
    { id: "r1", updated_at: "u", live_since: "l", live_since_as_of: "u" },
  ]);
  expect((await run(THROUGH)).ran).toEqual([]);
});
