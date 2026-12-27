/**
 * Reading and saving the name of each person (STA-463) against the cloud's own
 * schema on PGlite, as the installer's Postgres role with its real grants, and
 * the name beside the account's apps.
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
/** Runs once at the next COMMIT, which the database then refuses, as DSQL refuses an overlapping save. */
let meanwhile: (() => Promise<unknown>) | null = null;
let sent: string[] = [];

const query = async (text: string, values?: unknown[]): Promise<QueryResult> => {
  sent.push(text);
  if (text === "COMMIT" && meanwhile) {
    const other = meanwhile;
    meanwhile = null;
    await cluster.pg.query("ROLLBACK");
    await other();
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
    end: async () => {},
  }),
}));

const { readAccountApps, saveAccountApps } = await import("../../src/account-apps");
const { readAccountNames, saveAccountName } = await import("../../src/account-names");

const CLOUD = {
  hostname: "cluster.example",
  region: "us-east-2",
  stackPrefix: "sktest",
  credentials: { accessKeyId: "a", secretAccessKey: "s", sessionToken: "t" },
};
const saveName = (user: string, name: string) => saveAccountName(CLOUD, user, name);
const saveApps = (user: string, choice: "all" | string[]) =>
  saveAccountApps(CLOUD, user, choice, ["photos", "probe"]);
const nameOf = async (user: string) => (await readAccountNames(CLOUD)).get(user);
const appsOf = async (user: string) => (await readAccountApps(CLOUD)).get(user);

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
  meanwhile = null;
  await cluster.pg.exec(`
    DELETE FROM platform.accounts;
    DELETE FROM platform.app_entitlements;
  `);
  sent = [];
});

describe("a person's name", () => {
  it("is absent until an admin saves one, reads back as typed, and clears", async () => {
    expect(await readAccountNames(CLOUD)).toEqual(new Map());
    await saveName("u1", "  Sam O'Neil ");
    await saveName("u2", "Sam O'Neil");
    expect(await readAccountNames(CLOUD)).toEqual(
      new Map([
        ["u1", "Sam O'Neil"],
        ["u2", "Sam O'Neil"],
      ]),
    );
    await saveName("u1", "");
    expect(await readAccountNames(CLOUD)).toEqual(new Map([["u2", "Sam O'Neil"]]));
  });

  it("keeps markup, other scripts, joiners and 100 characters as typed", async () => {
    for (const name of [
      `<img src=x onerror="alert(1)"> & 'co'`,
      "'); DROP TABLE platform.accounts; --",
      "علی‌رضا",
      "José 王小明 👩‍👧",
      "👋".repeat(100),
    ]) {
      await saveName("u1", name);
      expect(await nameOf("u1")).toBe(name);
    }
  });

  it("is refused with a line break, a hidden character or more than 100 characters, and the old one stays (ACCESS-618)", async () => {
    await saveName("u1", "Sam");
    sent = [];
    const hidden = "A name cannot have line breaks or hidden characters.";
    for (const [name, message] of [
      ["Sam\nadmin", hidden],
      ["Sam\r\nadmin", hidden],
      ["Sam\u2028admin", hidden],
      ["Sam\u0000", hidden],
      ["Sam\u001b[31m", hidden],
      ["Sam\tNeil", hidden],
      ["Sam\u0085Neil", hidden],
      // Each turns the reading direction of the text after it.
      ["Sam \u202egnp.exe", hidden],
      ["Sam \u2067Neil", hidden],
      ["Sam\u200f", hidden],
      ["Sam\u061c", hidden],
      ["Sam\u200bNeil", hidden],
      ["Sam \ud83d", hidden],
      // Nothing of these shows, so the person would seem to have no name.
      ["\u200d", hidden],
      ["\u200c \ufe0f", hidden],
      ["\u3164", hidden],
      ["\u2800\u2800", hidden],
      ["x".repeat(101), "A name can have at most 100 characters."],
    ] as const)
      await expect(saveName("u1", name), JSON.stringify(name)).rejects.toMatchObject({
        name: "UserInputError",
        message,
      });
    expect(sent).toEqual([]);
    expect(await nameOf("u1")).toBe("Sam");
  });

  it("is the later one of two that admins save at the same moment", async () => {
    for (const before of ["", "Sam"]) {
      await saveName("u1", before);
      meanwhile = () => saveName("u1", "Kim");
      await saveName("u1", "Ana");
      expect(await nameOf("u1")).toBe("Ana");
    }
  });
});

describe("a person's name beside the account's apps", () => {
  it("never changes the apps, and a save of the apps keeps the name (ACCESS-619)", async () => {
    // A name on an account that nobody limited leaves it every app.
    await saveName("u1", "Sam");
    expect(await appsOf("u1")).toBe("all");
    for (const choice of [["photos"], [], ["photos", "probe"], "all"] as const) {
      await saveApps("u1", choice === "all" ? choice : [...choice]);
      expect(await nameOf("u1")).toBe("Sam");
      await saveName("u1", "Sam Neil");
      await saveName("u1", "");
      expect(await appsOf("u1")).toEqual(choice);
      await saveName("u1", "Sam");
    }
  });

  it("lands together with a save of the apps at the same moment, whichever the database refuses first (ACCESS-619)", async () => {
    // With and without a row that both saves find.
    for (const before of [async () => {}, () => saveApps("u1", ["probe"])]) {
      await cluster.pg.exec(`DELETE FROM platform.accounts; DELETE FROM platform.app_entitlements`);
      await before();
      meanwhile = () => saveApps("u1", ["photos"]);
      await saveName("u1", "Sam");
      expect([await nameOf("u1"), await appsOf("u1")]).toEqual(["Sam", ["photos"]]);

      await cluster.pg.exec(`DELETE FROM platform.accounts; DELETE FROM platform.app_entitlements`);
      await before();
      meanwhile = () => saveName("u1", "Kim");
      await saveApps("u1", ["photos"]);
      expect([await nameOf("u1"), await appsOf("u1")]).toEqual(["Kim", ["photos"]]);
    }
  });
});

// Last, because it takes the column away.
describe("a cloud from before the names", () => {
  it("names the update command for a read and for a save, and still answers the apps (ACCESS-622)", async () => {
    await saveApps("u1", ["photos"]);
    await cluster.pg.exec(`
      RESET ROLE;
      ALTER TABLE platform.accounts DROP COLUMN display_name;
      SET ROLE ${INSTALLER};
    `);
    for (const act of [() => readAccountNames(CLOUD), () => saveName("u1", "Sam")])
      await expect(act()).rejects.toMatchObject({
        name: "UserRefusal",
        message: expect.stringContaining("Run `starkeep update --platform`."),
      });
    expect(await appsOf("u1")).toEqual(["photos"]);
    await saveApps("u1", "all");
    expect(await appsOf("u1")).toBe("all");
  });
});
