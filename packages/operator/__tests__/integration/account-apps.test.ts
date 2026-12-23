/**
 * Reading and saving each account's apps (STA-351) against the cloud's own
 * schema on PGlite, as the installer's Postgres role with its real grants.
 */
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

let cluster: DsqlOnPglite;
/** How many of the next COMMITs the database refuses, as DSQL refuses an overlapping save. */
let conflicts = 0;
/** Runs once, right before the next COMMIT that is refused. */
let meanwhile: (() => Promise<unknown>) | null = null;
let sent: string[] = [];
let ended = 0;

const query = async (text: string, values?: unknown[]): Promise<QueryResult> => {
  sent.push(text);
  if (text === "COMMIT" && conflicts > 0) {
    conflicts -= 1;
    await cluster.pg.query("ROLLBACK");
    await meanwhile?.();
    meanwhile = null;
    throw Object.assign(new Error("change conflicts with another transaction, (OC000)"), {
      code: "40001",
    });
  }
  return (await cluster.pg.query(text, values)) as unknown as QueryResult;
};

vi.mock("../../src/installer-db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/installer-db")>()),
  installerPool: async () => ({
    query,
    connect: async () => ({ query, release: () => {} }),
    end: async () => void (ended += 1),
  }),
}));

const { installedCloudApps, readAccountApps, saveAccountApps } =
  await import("../../src/account-apps");

const CLOUD = {
  hostname: "cluster.example",
  region: "us-east-2",
  stackPrefix: "sktest",
  credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" },
};
const INSTALLED = ["photos", "planner", "probe"];
const save = (user: string, choice: "all" | string[], installed = INSTALLED) =>
  saveAccountApps(CLOUD, user, choice, installed);
const stored = async (user: string) => (await readAccountApps(CLOUD)).get(user);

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
  await cluster.pg.exec(`SET ROLE ${INSTALLER}`);
});
afterAll(() => cluster.close());

beforeEach(async () => {
  conflicts = 0;
  meanwhile = null;
  await cluster.pg.exec(`
    DELETE FROM platform.accounts;
    DELETE FROM platform.app_entitlements;
  `);
  sent = [];
  ended = 0;
});

describe("an account's stored choice", () => {
  it("is absent until an operator saves one", async () => {
    expect(await readAccountApps(CLOUD)).toEqual(new Map());
  });

  it("reads back as saved: a list, no app, and every app again", async () => {
    await save("u1", ["probe", "photos"]);
    expect(await stored("u1")).toEqual(["photos", "probe"]);
    await save("u1", ["planner"]);
    expect(await stored("u1")).toEqual(["planner"]);
    await save("u1", []);
    expect(await stored("u1")).toEqual([]);
    await save("u1", "all");
    expect(await stored("u1")).toBe("all");
    expect((await cluster.pg.query("SELECT * FROM platform.app_entitlements")).rows).toEqual([]);
  });

  it("leaves every other account's choice alone", async () => {
    await save("u1", ["photos"]);
    await save("u2", ["photos", "planner"]);
    await save("u1", []);
    await save("u3", "all");
    expect(await readAccountApps(CLOUD)).toEqual(
      new Map<string, unknown>([
        ["u1", []],
        ["u2", ["photos", "planner"]],
        ["u3", "all"],
      ]),
    );
  });

  it("takes an app named twice as one", async () => {
    await save("u1", ["photos", "photos"]);
    expect(await stored("u1")).toEqual(["photos"]);
  });

  it("[APP-LIFE-325] keeps an app that was uninstalled with its data kept", async () => {
    await save("u1", ["photos", "planner"]);
    await save("u1", ["photos", "probe"], ["photos", "probe"]);
    expect(await stored("u1")).toEqual(["photos", "planner", "probe"]);
    await save("u1", [], ["photos", "probe"]);
    expect(await stored("u1")).toEqual(["planner"]);
  });

  it("[ACCESS-277] refuses an app that is not installed, and changes nothing", async () => {
    await expect(save("u1", ["photos", "notes"])).rejects.toMatchObject({
      name: "UserInputError",
      message: "No app called notes is installed in the cloud.",
    });
    expect(sent).toEqual([]);
  });
});

describe("two saves at once", () => {
  it("lets the last save win, whole, after DSQL refuses it once", async () => {
    await save("u1", ["photos"]);
    conflicts = 1;
    meanwhile = () =>
      cluster.pg.exec(`
        DELETE FROM platform.app_entitlements;
        INSERT INTO platform.app_entitlements VALUES ('u1', 'planner');
      `);
    await save("u1", ["probe"]);
    expect(await stored("u1")).toEqual(["probe"]);
  });

  it("fails after a second refusal, and leaves the stored choice whole", async () => {
    await save("u1", ["photos"]);
    ended = 0;
    conflicts = 2;
    await expect(save("u1", ["probe"])).rejects.toThrow("OC000");
    expect(await stored("u1")).toEqual(["photos"]);
    expect(ended).toBe(2);
  });
});

describe("the apps an operator can choose", () => {
  const register = (id: string, name: string | null, web: boolean, mobile: boolean) =>
    cluster.pg.query(
      `INSERT INTO platform.app_registry (app_id, version, name, web_app, mobile_app)
       VALUES ($1, '1.0.0', $2, $3, $4)`,
      [id, name, web, mobile],
    );

  it("[APP-LIFE-322] are the installed ones by name, phone-only ones included, without the platform's own", async () => {
    await cluster.pg.exec("RESET ROLE");
    try {
      await register("probe", "Probe", true, false);
      await register("photos", "Photos", false, true);
      await register("nameless", null, true, false);
      await register("starkeep-drive", "Drive", true, false);
      await register("cloud-data-server", "Cloud data server", false, false);
      await cluster.pg.exec(`
        INSERT INTO platform.access_grants (app_id, type_id, access, metadata_write)
        VALUES ('photos', 'image/jpeg', 'readwrite', true), ('photos', 'image/png', 'read', false)
      `);
    } finally {
      await cluster.pg.exec(`SET ROLE ${INSTALLER}`);
    }
    expect(await installedCloudApps(CLOUD)).toEqual([
      { id: "nameless", name: "nameless", usesCommonData: false },
      { id: "photos", name: "Photos", usesCommonData: true },
      { id: "probe", name: "Probe", usesCommonData: false },
    ]);
  });
});

// Last, because it takes the tables away.
describe("a cloud from before the tables", () => {
  it("names the update command for a read and for a save", async () => {
    await cluster.pg.exec(`
      RESET ROLE;
      DROP TABLE platform.app_entitlements;
      DROP TABLE platform.accounts;
      SET ROLE ${INSTALLER};
    `);
    for (const act of [() => readAccountApps(CLOUD), () => save("u1", ["photos"])])
      await expect(act()).rejects.toMatchObject({
        name: "UserRefusal",
        message: expect.stringContaining("Run `starkeep update --platform`."),
      });
  });
});
