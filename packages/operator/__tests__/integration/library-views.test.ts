/**
 * What a cloud operator sees and ends of the views between members (STA-461),
 * against the cloud's own schema on PGlite, as the installer's Postgres role with
 * its real grants.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueryResult } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openDsqlOnPglite,
  type DsqlOnPglite,
} from "../../../admin-installer/__tests__/helpers/dsql-on-pglite";
import { appPgRole } from "../../../admin-installer/src/cloud-app-tables";
import { migrateCloudDatabase } from "../../../admin-installer/src/dsql-migrations";
import { applyBaselineDdl } from "../../../admin-installer/src/dsql-schema-init";
import { installerPgUser } from "../../src/installer-db";

const INSTALLER = installerPgUser("sktest");

// The list of apps reads the folders that the configuration here names.
const dir = mkdtempSync(join(tmpdir(), "operator-library-views-"));
process.env.STARKEEP_DIR = dir;

let cluster: DsqlOnPglite;
/** How many of the next statements the database refuses, as DSQL refuses the later of two writes. */
let conflicts = 0;
let opened = 0;
let ended = 0;

vi.mock("../../src/installer-db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/installer-db")>()),
  installerPool: async () => {
    opened += 1;
    return {
      query: async (text: string, values?: unknown[]): Promise<QueryResult> => {
        if (conflicts > 0) {
          conflicts -= 1;
          throw Object.assign(new Error("change conflicts with another transaction, (OC000)"), {
            code: "40001",
          });
        }
        return (await cluster.pg.query(text, values)) as unknown as QueryResult;
      },
      end: async () => void (ended += 1),
    };
  },
}));

const { endLibraryView, readLibraryViews } = await import("../../src/library-views");
const { listCloudApps } = await import("../../src/cloud-registry");
const { installerPool } = await import("../../src/installer-db");

const CLOUD = {
  hostname: "cluster.example",
  region: "us-east-2",
  stackPrefix: "sktest",
  credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" },
};

/** One row as the cloud data server writes it. Without a viewer, the row is a waiting link. */
async function row(id: string, owner: string, viewer: string | null, app = "photos") {
  await cluster.pg.exec("RESET ROLE");
  await cluster.pg.query(
    `INSERT INTO platform.library_views
       (id, owner_user_id, owner_email, app_id, viewer_user_id, viewer_email, code_hash, created_at_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
    [
      id,
      `sub-${owner}`,
      `${owner}@example.com`,
      app,
      viewer && `sub-${viewer}`,
      viewer && `${viewer}@example.com`,
      viewer ? null : `hash-${id}`,
    ],
  );
  await cluster.pg.exec(`SET ROLE ${INSTALLER}`);
}
const idsLeft = async () =>
  (
    await cluster.pg.query<{ id: string }>("SELECT id FROM platform.library_views ORDER BY id")
  ).rows.map((r) => r.id);

beforeAll(async () => {
  cluster = await openDsqlOnPglite();
  for (const role of [
    INSTALLER,
    appPgRole("sktest", "starkeep-drive"),
    "manager_ddl",
    "user_data_owner",
  ])
    await cluster.pg.exec(`CREATE ROLE ${role}`);
  await migrateCloudDatabase(cluster.db, {
    installer: INSTALLER,
    baseline: () => applyBaselineDdl(cluster.db as never, INSTALLER),
  });
  await cluster.pg.exec(`
    INSERT INTO platform.app_registry (app_id, name, version, manifest, installed_at)
    VALUES ('photos', 'Photos', '1.0.0', '{}', now())
  `);
});
afterAll(async () => {
  await cluster.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  conflicts = 0;
  await cluster.pg.exec("RESET ROLE");
  await cluster.pg.exec("DELETE FROM platform.library_views");
  await cluster.pg.exec(`SET ROLE ${INSTALLER}`);
  opened = ended = 0;
});

describe("the views that a cloud operator sees", () => {
  it("name both people and the app, and leave a waiting link out (ACCESS-598)", async () => {
    await row("v2", "bob", "ada");
    await row("v1", "ada", "bob");
    await row("v3", "ada", "bob", "gone-app");
    await row("link", "ada", null);
    expect(await readLibraryViews(CLOUD)).toEqual([
      {
        id: "v1",
        ownerEmail: "ada@example.com",
        viewerEmail: "bob@example.com",
        app: { id: "photos", name: "Photos" },
      },
      {
        id: "v3",
        ownerEmail: "ada@example.com",
        viewerEmail: "bob@example.com",
        app: { id: "gone-app", name: "gone-app" },
      },
      {
        id: "v2",
        ownerEmail: "bob@example.com",
        viewerEmail: "ada@example.com",
        app: { id: "photos", name: "Photos" },
      },
    ]);
    expect(ended).toBe(opened);
  });

  it("show two rows of one pair as one view", async () => {
    await row("v1", "ada", "bob");
    await row("v2", "ada", "bob");
    expect((await readLibraryViews(CLOUD)).map((v) => v.id)).toEqual(["v1"]);
  });
});

describe("ending a view", () => {
  it("ends every row of the same two people and app, and no other", async () => {
    await row("v1", "ada", "bob");
    await row("v2", "ada", "bob");
    await row("other-app", "ada", "bob", "planner");
    await row("other-way", "bob", "ada");
    await row("other-viewer", "ada", "cyd");
    await row("link", "ada", null);
    expect(await endLibraryView(CLOUD, "v1")).toEqual({
      ownerEmail: "ada@example.com",
      viewerEmail: "bob@example.com",
    });
    expect(await idsLeft()).toEqual(["link", "other-app", "other-viewer", "other-way"]);
    expect(await endLibraryView(CLOUD, "v1")).toBeNull();
    expect(ended).toBe(opened);
  });

  it("ends nothing for the ID of a waiting link, which is no view", async () => {
    await row("link", "ada", null);
    expect(await endLibraryView(CLOUD, "link")).toBeNull();
    expect(await idsLeft()).toEqual(["link"]);
  });

  it("tries again when another write came first", async () => {
    await row("v1", "ada", "bob");
    conflicts = 1;
    expect(await endLibraryView(CLOUD, "v1")).not.toBeNull();
    await row("v1", "ada", "bob");
    conflicts = 2;
    await expect(endLibraryView(CLOUD, "v1")).rejects.toThrow("OC000");
  });
});

it("a cloud from before the views holds none", async () => {
  await cluster.pg.exec("RESET ROLE");
  await cluster.pg.exec("ALTER TABLE platform.library_views RENAME TO library_views_away");
  await cluster.pg.exec(`SET ROLE ${INSTALLER}`);
  try {
    expect(await readLibraryViews(CLOUD)).toEqual([]);
    expect(await endLibraryView(CLOUD, "v1")).toBeNull();
  } finally {
    await cluster.pg.exec("RESET ROLE");
    await cluster.pg.exec("ALTER TABLE platform.library_views_away RENAME TO library_views");
  }
});

// ACCESS-645
it("the list of the cloud's apps marks each app that somebody views a library in", async () => {
  await cluster.pg.exec(`
    RESET ROLE;
    INSERT INTO platform.app_registry (app_id, name, version, manifest, installed_at)
    VALUES ('notes', 'Notes', '1.0.0', '{}', now()), ('dice', 'Dice', '1.0.0', '{}', now());
    SET ROLE ${INSTALLER};
  `);
  const marked = async () =>
    (await listCloudApps(await installerPool(CLOUD), {})).flatMap((a) =>
      a.hasViews ? a.appId : [],
    );
  try {
    expect(await marked()).toEqual([]);
    await row("v1", "ada", "bob");
    await row("v2", "bob", "ada");
    // Nobody views a library through a link that waits.
    await row("link", "ada", null, "notes");
    expect(await marked()).toEqual(["photos"]);
    // A cloud from before the views has no such table.
    await cluster.pg.exec("RESET ROLE");
    await cluster.pg.exec("ALTER TABLE platform.library_views RENAME TO library_views_away");
    await cluster.pg.exec(`SET ROLE ${INSTALLER}`);
    expect(await marked()).toEqual([]);
  } finally {
    await cluster.pg.exec("RESET ROLE");
    await cluster.pg.exec(
      "ALTER TABLE IF EXISTS platform.library_views_away RENAME TO library_views",
    );
    await cluster.pg.exec("DELETE FROM platform.app_registry WHERE app_id <> 'photos'");
  }
});
