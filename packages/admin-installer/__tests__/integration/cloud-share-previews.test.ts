/**
 * Migration `0011_public_share_previews` of the cloud database (STA-64), on
 * PGlite held to DSQL's rules with the real roles: a picture ends with its link
 * on every way to end one, and none arrives for a link that is gone.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";
import { openDsqlOnPglite, type DsqlOnPglite } from "../helpers/dsql-on-pglite";

const state = vi.hoisted(() => ({
  cluster: null as unknown as import("../helpers/dsql-on-pglite").DsqlOnPglite,
}));

vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    getDbConnectAdminAuthToken = async () => "fake-admin-token";
  },
}));

vi.mock("pg", () => {
  async function query(config: string | { text: string }, values?: unknown[]) {
    const text = typeof config === "string" ? config : config.text;
    if (/AWS IAM|sys\.iam_pg_role_mappings/.test(text)) {
      return { rows: [], rowCount: 0, command: "SELECT" };
    }
    const { rows, numAffectedRows } = await state.cluster.db.executeQuery({
      sql: text,
      parameters: values ?? [],
    } as never);
    const command = text.trim().split(/\s+/)[0]!.toUpperCase();
    return { rows, rowCount: Number(numAffectedRows ?? rows.length), command };
  }
  class FakePool {
    query = query;
    connect = async () => ({ query, release() {} });
    end = async () => {};
    on() {
      return this;
    }
  }
  return { default: { Pool: FakePool, Client: class {} }, Pool: FakePool };
});

import { appPgRole } from "../../src/cloud-app-tables";
import { runAppUninstallDdl } from "../../src/dsql-ddl";
import { CLOUD_MIGRATIONS, migrateCloudDatabase } from "../../src/dsql-migrations";
import { applyBaselineDdl, installerPgUser } from "../../src/dsql-schema-init";

const ID = "0011_public_share_previews";
const INSTALLER = installerPgUser("sktest");
const DRIVE = appPgRole("sktest", "starkeep-drive");
const PHOTOS = appPgRole("sktest", "photos");
const BEFORE = CLOUD_MIGRATIONS.filter((m) => m.id < ID);
const UP_TO_HERE = CLOUD_MIGRATIONS.filter((m) => m.id <= ID);

let cluster: DsqlOnPglite;
let pg: PGlite;

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  state.cluster = cluster;
  pg = cluster.pg;
  for (const role of [INSTALLER, DRIVE, PHOTOS, "manager_ddl", "user_data_owner"])
    await pg.exec(`CREATE ROLE ${role}`);
});
afterAll(() => cluster.close());
beforeEach(() => dropAllUserSchemas(pg));

const migrate = (migrations = UP_TO_HERE) =>
  migrateCloudDatabase(cluster.db, {
    migrations,
    installer: INSTALLER,
    baseline: () => applyBaselineDdl(cluster.db as never, INSTALLER),
  });

async function as<T>(role: string, fn: () => Promise<T>): Promise<T> {
  await pg.exec(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await pg.exec(`RESET ROLE`);
  }
}

const addLink = (id: string, appId = "photos") =>
  pg.query(
    `INSERT INTO public_sharing.public_shares
       (id, link_token, owner_user_id, app_id, source_kind, record_id, serves, title, item_id_salt, created_at_ms)
     VALUES ($1, 'token-' || $1, 'ada', $2, 'record', 'r', 'stand-in', 'Beach', 's', 1)`,
    [id, appId],
  );
const addPicture = (id: string, bytes = Buffer.alloc(600_000, id)) =>
  pg.query(
    `INSERT INTO public_sharing.public_share_previews
       (share_id, record_id, content_hash, format, width, height, version, bytes)
     VALUES ($1, 'r', 'h', 'jpeg', 1200, 900, 'v', $2)`,
    [id, bytes],
  );
const pictures = async () =>
  (
    await pg.query<{ id: string }>(
      `SELECT share_id AS id FROM public_sharing.public_share_previews ORDER BY 1`,
    )
  ).rows.map((row) => row.id);

describe("the picture of a public link in the cloud database", () => {
  it("comes to an up-to-date cloud, whose links stay without one", async () => {
    await migrate(BEFORE);
    await addLink("old");
    expect((await migrate()).ran).toEqual([ID]);
    expect(await pictures()).toEqual([]);
    await as(PHOTOS, () => addPicture("old"));
    expect(await pictures()).toEqual(["old"]);
  });

  // An older admin-web and an older installer delete the link's row alone.
  it.each([
    ["the app", PHOTOS],
    ["the operator's switch and the installer", INSTALLER],
  ])("ends with the link that %s deletes", async (_who, role) => {
    await migrate();
    for (const id of ["stopped", "stays"]) {
      await addLink(id);
      await addPicture(id);
    }
    await as(role, () => pg.query(`DELETE FROM public_sharing.public_shares WHERE id = 'stopped'`));
    expect(await pictures()).toEqual(["stays"]);
  });

  it("is refused for a link that is gone", async () => {
    await migrate();
    await expect(as(PHOTOS, () => addPicture("gone"))).rejects.toMatchObject({ code: "23503" });
  });

  it("ends with the app's removal, for 100 links with the largest pictures", async () => {
    await migrate();
    for (let i = 0; i < 100; i += 1) {
      await addLink(`photos-${i}`);
      await addPicture(`photos-${i}`);
    }
    await addLink("drive", "starkeep-drive");
    await addPicture("drive");
    cluster.seen.statements.length = 0;
    await runAppUninstallDdl(
      {
        hostname: "fake.dsql.us-east-1.on.aws",
        region: "us-east-1",
        stackPrefix: "sktest",
        accountId: "123456789012",
        credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
      },
      "photos",
      "Photos",
      [],
      false,
    );
    expect(await pictures()).toEqual(["drive"]);
    const deletes = cluster.seen.statements.filter((s) =>
      s.startsWith('delete from "public_sharing"."public_shares"'),
    );
    expect(deletes).toHaveLength(10);
  });
});
