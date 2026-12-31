/**
 * The cloud install registry and its surface columns, against real SQL.
 *
 * The broker admits a mobile app's attested key only while the app's
 * `platform.app_mobile_identities` row exists, and admin-web and the CLI read
 * `platform.app_registry.mobile_app`. `registerApp` and `removeSurfaces` write
 * the two in one transaction so they always agree; this suite holds them to
 * that after every step of an install's life. The orchestrator tests mock the
 * whole registry, so nothing else runs these statements.
 *
 * The second half runs schema init's fill of `web_app` and `mobile_app` over a
 * registry that predates the columns.
 *
 * `pg` is module-mocked onto one PGlite, and the DSQL token signer is mocked.
 * Schema init runs for real, migrations included, except for what only DSQL
 * has: the mock answers the IAM role mappings with no rows and drops `ASYNC`.
 * A registry from before the ledger sits in the `shared` schema, where the
 * baseline finds it and `0002_common_data` moves it.
 *
 * See `~/projects/starkeep/findings-test-coverage-mobile-private-channel-2026-10-27.md`,
 * problems 2 and 3.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { AppManifest } from "@starkeep/admin-manifest";
import { dropAllUserSchemas } from "../../../storage-aurora-dsql/__tests__/pglite-reset";

const state = vi.hoisted(() => ({
  pg: null as unknown as import("@electric-sql/pglite").PGlite,
}));

vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    async getDbConnectAuthToken() {
      return "fake-token";
    }
    async getDbConnectAdminAuthToken() {
      return "fake-admin-token";
    }
  },
}));

vi.mock("pg", () => {
  async function query(text: string, values?: unknown[]) {
    if (/AWS IAM|sys\.iam_pg_role_mappings/.test(text)) {
      return { rows: [], rowCount: 0, command: "SELECT" };
    }
    const result = await state.pg.query(text.replace(/\bINDEX ASYNC\b/g, "INDEX"), values);
    return {
      rows: result.rows,
      rowCount: result.affectedRows ?? result.rows.length,
      command: text.trim().split(/\s+/)[0]!.toUpperCase(),
    };
  }
  class FakePool {
    async query(text: string, values?: unknown[]) {
      return query(text, values);
    }
    async connect() {
      return { query, release() {} };
    }
    async end() {}
    on() {
      return this;
    }
  }
  // createDsqlPool subclasses pg.Client; FakePool never constructs one.
  return { default: { Pool: FakePool, Client: class {} }, Pool: FakePool };
});

import { CLOUD_MIGRATIONS } from "../../src/dsql-migrations";
import { initializeCloudSchema } from "../../src/dsql-schema-init";
import { createDsqlRegistry, type Registry } from "../../src/registry";
import { manifestForUninstall } from "../../src/app-cli-config";

const connection = {
  hostname: "fake.dsql.us-east-1.on.aws",
  region: "us-east-1",
  stackPrefix: "starkeep",
  credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
};

/**
 * Schema init, up to this build's newest migration unless `migrations` names
 * fewer. `allowBreaking` stands for `starkeep update --platform`, and
 * `objectsMoved` for its copy of the files.
 */
async function initSchema(migrations = CLOUD_MIGRATIONS): Promise<void> {
  await initializeCloudSchema({
    ...connection,
    accountId: "123456789012",
    migrate: { migrations, allowBreaking: true, objectsMoved: ["0002_common_data"] },
  });
}

const RELEASE_1 = CLOUD_MIGRATIONS.slice(0, 1);

/**
 * Release 1's schema with the registry tables in `tables` as an earlier build
 * left them, and no ledger, as every cloud before release 1 was.
 */
async function createOldRegistry(tables: string): Promise<void> {
  await initSchema(RELEASE_1);
  const names = [...tables.matchAll(/CREATE TABLE (\S+)/g)].map((m) => m[1]);
  await state.pg.exec(`DROP SCHEMA platform CASCADE; DROP TABLE ${names.join(", ")}; ${tables}`);
}

/** Schema init stopped after the baseline's statements and before its ledger row. */
async function replayBaseline(): Promise<void> {
  await state.pg.exec(`DELETE FROM platform.schema_migrations`);
  await initSchema(RELEASE_1);
}

const photos: AppManifest = {
  id: "photos",
  name: "Photos",
  version: "0.1.0",
  infraRequirements: { compute: { enabled: true, handlers: [] } },
  mobile: {
    android: {
      package: "app.starkeep.photos",
      signingCertSha256: ["a".repeat(64)],
      callbackScheme: "starkeep-photos",
    },
  },
  // Only the fields the registry reads; the rest of a manifest plays no part.
} as unknown as AppManifest;

/** The same app after a release that stops shipping the Android build. */
const photosWithoutAndroid: AppManifest = { ...photos, version: "0.2.0", mobile: undefined };

// One PGlite per file: each test starts from an empty database with no
// `shared` schema, which the "predates" describes need to build an older one.
beforeAll(async () => {
  state.pg = new PGlite();
  await state.pg.waitReady;
});

beforeEach(async () => {
  await dropAllUserSchemas(state.pg);
});

afterAll(async () => {
  await state.pg.close();
});

interface Surfaces {
  web_app: boolean | null;
  mobile_app: boolean | null;
}

async function registryRow(appId: string): Promise<Surfaces | undefined> {
  const { rows } = await state.pg.query<Surfaces>(
    "SELECT web_app, mobile_app FROM platform.app_registry WHERE app_id = $1",
    [appId],
  );
  return rows[0];
}

async function identity(appId: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await state.pg.query<Record<string, unknown>>(
    "SELECT android_package, callback_scheme FROM platform.app_mobile_identities WHERE app_id = $1",
    [appId],
  );
  return rows[0];
}

/** The two must agree: the broker reads the identity, admin-web the column. */
async function expectSurfaces(appId: string, web: boolean, mobile: boolean): Promise<void> {
  expect(await registryRow(appId)).toEqual({ web_app: web, mobile_app: mobile });
  if (mobile) {
    expect(await identity(appId)).toEqual({
      android_package: "app.starkeep.photos",
      callback_scheme: "starkeep-photos",
    });
  } else {
    expect(await identity(appId)).toBeUndefined();
  }
}

describe("the registry's surfaces", () => {
  let registry: Registry;

  beforeEach(async () => {
    await initSchema();
    registry = createDsqlRegistry(connection);
  });

  afterEach(async () => {
    await registry.close();
  });

  it("adds the mobile app to an installed web app, and removes each in turn", async () => {
    await registry.registerApp(photos, "photos", ["web"]);
    await expectSurfaces("photos", true, false);

    await registry.registerApp(photos, "photos", ["mobile"]);
    await expectSurfaces("photos", true, true);

    await registry.removeSurfaces("photos", ["web"]);
    await expectSurfaces("photos", false, true);

    await registry.removeSurfaces("photos", ["mobile"]);
    await expectSurfaces("photos", false, false);
    // The row, which stands for the data side, stays.
    expect((await registry.listInstalledApps()).map((a) => a.appId)).toEqual(["photos"]);
  });

  it("stores the page of an app's public links with an install, and keeps it when an install brings none", async () => {
    const page = async () =>
      (
        await state.pg.query<{ page: string }>(
          "SELECT page FROM platform.public_link_pages WHERE app_id = 'photos'",
        )
      ).rows[0]?.page;
    const install = (...html: string[]) =>
      registry.registerApp(photos, "photos", ["web"], null, null, ...html);
    await install();
    expect(await page()).toBeUndefined();
    await install("<title>1</title>");
    await install("<title>2</title>");
    expect(await page()).toBe("<title>2</title>");
    await registry.registerApp(photos, "photos", ["mobile"]);
    expect(await page()).toBe("<title>2</title>");
    // An older installer deletes the app's row alone.
    await state.pg.exec("DELETE FROM platform.app_registry WHERE app_id = 'photos'");
    expect(await page()).toBeUndefined();
  });

  // Admin compares the commit with the app folder's to tell whether the cloud
  // web app runs the folder's code. Only a web install deploys that code.
  it("records the web install's source commit, and keeps it through a mobile registration", async () => {
    const commit = async () =>
      (
        await state.pg.query<{ web_source_hash: string | null }>(
          "SELECT web_source_hash FROM platform.app_registry WHERE app_id = $1",
          ["photos"],
        )
      ).rows[0]?.web_source_hash;

    await registry.registerApp(photos, "photos", ["web"], "abc");
    expect(await commit()).toBe("abc");
    await registry.registerApp(photos, "photos", ["mobile"], "def");
    expect(await commit()).toBe("abc");
    await registry.registerApp(photos, "photos", ["web"], "def");
    expect(await commit()).toBe("def");
    await registry.registerApp(photos, "photos", ["web"]);
    expect(await commit()).toBeNull();
  });

  it("removing the mobile app leaves the web app installed", async () => {
    await registry.registerApp(photos, "photos", ["web", "mobile"]);
    await registry.removeSurfaces("photos", ["mobile"]);
    await expectSurfaces("photos", true, false);
  });

  it("reinstalling with a manifest that drops the Android build removes the mobile app", async () => {
    await registry.registerApp(photos, "photos", ["web", "mobile"]);
    await registry.registerApp(photosWithoutAndroid, "photos", ["web"]);
    await expectSurfaces("photos", true, false);
    expect((await registry.listInstalledApps())[0]).toMatchObject({
      version: "0.2.0",
      webApp: true,
      mobileApp: false,
    });
  });

  it("reinstalling with a manifest that offers no web app removes the web app", async () => {
    const webLess = (publicSite?: { bundleDir: string }): AppManifest => ({
      ...photos,
      infraRequirements: {
        ...photos.infraRequirements,
        compute: { ...photos.infraRequirements.compute, enabled: false },
        publicSite,
      },
    });
    await registry.registerApp(photos, "photos", ["web", "mobile"]);
    // A site alone still counts as a web app.
    await registry.registerApp(webLess({ bundleDir: "site" }), "photos", ["mobile"]);
    await expectSurfaces("photos", true, true);
    await registry.registerApp(webLess(), "photos", ["mobile"]);
    await expectSurfaces("photos", false, true);
  });

  it("refuses the mobile app for a manifest with no mobile build, and writes nothing", async () => {
    await expect(registry.registerApp(photosWithoutAndroid, "photos", ["mobile"])).rejects.toThrow(
      /declares no mobile build/,
    );
    expect(await registryRow("photos")).toBeUndefined();
  });

  it("registers an app with neither surface, as Drive is", async () => {
    await registry.registerApp(
      { ...photosWithoutAndroid, id: "starkeep-drive" },
      "starkeep-drive",
      [],
    );
    await expectSurfaces("starkeep-drive", false, false);
  });

  it("reports both surfaces from listInstalledApps", async () => {
    await registry.registerApp(photos, "photos", ["mobile"]);
    expect(await registry.listInstalledApps()).toEqual([
      expect.objectContaining({ appId: "photos", name: "Photos", webApp: false, mobileApp: true }),
    ]);
  });

  it("records the address choice and the own address, lists them, and keeps them through a reinstall (STA-95)", async () => {
    await registry.registerApp(photos, "photos", ["web"]);
    expect(await registry.recordedAddress("photos")).toEqual({
      choice: null,
      ownAddress: null,
      webApp: true,
    });
    await registry.recordAddressChoice("photos", "own");
    await registry.recordOwnAddress("photos", "photos.cloud.example.com");
    await registry.registerApp(photos, "photos", ["web"]);
    expect(await registry.recordedAddress("photos")).toEqual({
      choice: "own",
      ownAddress: "photos.cloud.example.com",
      webApp: true,
    });
    expect(await registry.listInstalledApps()).toEqual([
      expect.objectContaining({
        appId: "photos",
        addressChoice: "own",
        ownAddress: "photos.cloud.example.com",
      }),
    ]);
    await registry.recordAddressChoice("photos", null);
    expect((await registry.recordedAddress("photos"))?.choice).toBeNull();
    expect(await registry.recordedAddress("dice")).toBeNull();
  });

  it("marks a web app that is only a public site, in the listing and the recorded address (SITES-039)", async () => {
    const siteOnly: AppManifest = {
      ...photos,
      infraRequirements: {
        ...photos.infraRequirements,
        compute: { ...photos.infraRequirements.compute, enabled: false },
        publicSite: { bundleDir: "site" },
      },
    };
    await registry.registerApp(siteOnly, "photos", ["web"]);
    expect(await registry.recordedAddress("photos")).toEqual({
      choice: null,
      ownAddress: null,
      siteOnly: true,
      webApp: true,
    });
    expect((await registry.listInstalledApps())[0]).toMatchObject({ siteOnly: true });
    // A reinstall that adds compute gives the app pages again.
    await registry.registerApp(photos, "photos", ["web"]);
    expect(await registry.recordedAddress("photos")).toEqual({
      choice: null,
      ownAddress: null,
      webApp: true,
    });
    expect((await registry.listInstalledApps())[0]!.siteOnly).toBeUndefined();
  });

  // STA-409: the edge's address map comes from the registry, moves included.
  describe("an app's last move", () => {
    const DICE = "dice.cloud.example.com";
    const dice = { ...photos, id: "dice", name: "Dice" } as AppManifest;
    const at = new Date("2026-12-01T10:00:00Z");
    const later = new Date("2026-12-05T10:00:00Z");
    const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

    beforeEach(async () => {
      await registry.registerApp(dice, "dice", ["web"]);
      await registry.registerApp(photos, "photos", ["mobile"]);
    });

    it("lists only web apps, with no move before the first", async () => {
      expect(await registry.ownAddressRows()).toEqual([
        { appId: "dice", ownAddress: null, movedAt: null },
      ]);
    });

    it("records a first address with no move, and a change with the move's time", async () => {
      await registry.recordOwnAddress("dice", DICE);
      expect((await registry.ownAddressRows())[0]).toEqual({
        appId: "dice",
        ownAddress: DICE,
        movedAt: null,
      });
      await registry.recordOwnAddress("dice", DICE, at);
      expect((await registry.ownAddressRows())[0]!.movedAt).toBeNull();
      await registry.recordOwnAddress("dice", null, at);
      expect((await registry.ownAddressRows())[0]).toEqual({
        appId: "dice",
        ownAddress: null,
        movedAt: seconds(at),
      });
    });

    it("writes the sync's address only over the choice and address it read", async () => {
      await registry.recordAddressChoice("dice", "own");
      const read = { choice: "own" as const, ownAddress: null };
      expect(await registry.recordSyncedAddress("dice", read, DICE, at)).toBe(true);
      expect((await registry.ownAddressRows())[0]).toMatchObject({
        ownAddress: DICE,
        movedAt: seconds(at),
      });
      // A move that landed meanwhile wins: the sync's stale read writes nothing.
      expect(await registry.recordSyncedAddress("dice", read, null, later)).toBe(false);
      await registry.recordAddressChoice("dice", "shared");
      expect(
        await registry.recordSyncedAddress(
          "dice",
          { choice: "own", ownAddress: DICE },
          null,
          later,
        ),
      ).toBe(false);
      expect((await registry.ownAddressRows())[0]).toMatchObject({
        ownAddress: DICE,
        movedAt: seconds(at),
      });
      expect(await registry.recordSyncedAddress("ghost", read, DICE, at)).toBe(false);
    });

    it("keeps a carried move unless the row holds a later one", async () => {
      await registry.recordCarriedMove("dice", at);
      expect((await registry.ownAddressRows())[0]!.movedAt).toBe(seconds(at));
      await registry.recordCarriedMove("dice", new Date("2026-11-01T00:00:00Z"));
      expect((await registry.ownAddressRows())[0]!.movedAt).toBe(seconds(at));
      await registry.recordCarriedMove("dice", later);
      expect((await registry.ownAddressRows())[0]!.movedAt).toBe(seconds(later));
    });
  });

  it("clears both step ledgers for one app and keeps another app's", async () => {
    await registry.recordStep("photos", "install", "install_compute_stack", "done");
    await registry.recordStep("photos", "uninstall", "uninstall_compute_stack", "done");
    await registry.recordStep("notes", "install", "install_compute_stack", "done");
    await registry.clearSteps("photos");
    expect(await registry.getCompletedSteps("photos", "install")).toEqual(new Set());
    expect(await registry.getCompletedSteps("photos", "uninstall")).toEqual(new Set());
    expect(await registry.getCompletedSteps("notes", "install")).toEqual(
      new Set(["install_compute_stack"]),
    );
  });

  // SITES-037
  it("clears one operation's ledger alone and keeps the other's", async () => {
    await registry.recordStep("photos", "install", "create_iam_exec_role", "done");
    await registry.recordStep("photos", "uninstall", "remove_mobile_callback", "done");
    await registry.clearSteps("photos", "uninstall");
    expect(await registry.getCompletedSteps("photos", "install")).toEqual(
      new Set(["create_iam_exec_role"]),
    );
    expect(await registry.getCompletedSteps("photos", "uninstall")).toEqual(new Set());
  });

  it("deletes the row, the identity and the ledger on a full uninstall", async () => {
    await registry.registerApp(photos, "photos", ["web", "mobile"]);
    await registry.recordStep("photos", "install", "register_app", "done");
    await registry.deleteAppRegistryEntry("photos");
    expect(await registryRow("photos")).toBeUndefined();
    expect(await identity("photos")).toBeUndefined();
    expect(await registry.getCompletedSteps("photos", "install")).toEqual(new Set());
  });
});

describe("schema init on a registry that predates the surface columns", () => {
  /** The three tables as an earlier schema init left them. */
  const OLD_REGISTRY = `
      CREATE TABLE shared.app_registry (
        app_id text PRIMARY KEY,
        version text NOT NULL,
        name text,
        installed_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE shared.app_install_steps (
        app_id text NOT NULL,
        operation text NOT NULL,
        step text NOT NULL,
        status text NOT NULL,
        error text,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (app_id, operation, step)
      );
      CREATE TABLE shared.app_mobile_identities (
        app_id text PRIMARY KEY,
        android_package text NOT NULL,
        android_cert_digests text NOT NULL,
        callback_scheme text NOT NULL
      );
    `;

  async function surfacesByApp(): Promise<Record<string, Surfaces>> {
    const { rows } = await state.pg.query<Surfaces & { app_id: string }>(
      "SELECT app_id, web_app, mobile_app FROM platform.app_registry ORDER BY app_id",
    );
    return Object.fromEntries(rows.map(({ app_id, ...s }) => [app_id, s]));
  }

  beforeEach(async () => {
    await createOldRegistry(OLD_REGISTRY);
    await state.pg.exec(`
      INSERT INTO shared.app_registry (app_id, version) VALUES
        ('photos', '1'), ('notes', '1'), ('photos-mobile-only', '1'),
        ('half-installed', '1'), ('starkeep-drive', '1');
      INSERT INTO shared.app_install_steps (app_id, operation, step, status) VALUES
        ('photos', 'install', 'install_compute_stack', 'done'),
        ('notes', 'install', 'install_compute_stack', 'done'),
        ('half-installed', 'install', 'install_compute_stack', 'failed'),
        ('starkeep-drive', 'uninstall', 'install_compute_stack', 'done'),
        ('starkeep-drive', 'install', 'register_app', 'done');
      INSERT INTO shared.app_mobile_identities (app_id, android_package, android_cert_digests, callback_scheme) VALUES
        ('photos', 'app.starkeep.photos', '[]', 'starkeep-photos'),
        ('photos-mobile-only', 'app.starkeep.photos', '[]', 'starkeep-photos');
    `);
  });

  it("fills web_app from a completed compute stack and mobile_app from an identity row", async () => {
    await initSchema();
    expect(await surfacesByApp()).toEqual({
      photos: { web_app: true, mobile_app: true },
      notes: { web_app: true, mobile_app: false },
      "photos-mobile-only": { web_app: false, mobile_app: true },
      // A failed stack is no web app, and neither is a step of another operation.
      "half-installed": { web_app: false, mobile_app: false },
      "starkeep-drive": { web_app: false, mobile_app: false },
    });
  });

  it("leaves filled values alone on a later run", async () => {
    await initSchema(RELEASE_1);
    await state.pg.exec(`
      UPDATE shared.app_registry SET web_app = false, mobile_app = false WHERE app_id = 'photos';
      DELETE FROM shared.app_mobile_identities WHERE app_id = 'photos';
    `);
    // The compute-stack step is still in the ledger; a second fill would set
    // web_app back to true.
    await replayBaseline();
    await initSchema();
    expect((await surfacesByApp())["photos"]).toEqual({ web_app: false, mobile_app: false });
  });

  it("lets the registry write the filled table", async () => {
    await initSchema();
    const registry = createDsqlRegistry(connection);
    try {
      await registry.registerApp(photos, "notes", ["mobile"]);
      expect((await surfacesByApp())["notes"]).toEqual({ web_app: true, mobile_app: true });
    } finally {
      await registry.close();
    }
  });
});

describe("the stored manifest", () => {
  let registry: Registry;
  const noFolder = () => {
    throw new Error("the source folder is gone");
  };

  beforeEach(async () => {
    await initSchema();
    registry = createDsqlRegistry(connection);
  });

  afterEach(async () => {
    await registry.close();
  });

  it("is written at install and replaced by a reinstall", async () => {
    await registry.registerApp(photos, "photos", ["web"]);
    expect(await registry.storedManifest("photos")).toEqual(photos);
    await registry.registerApp(photosWithoutAndroid, "photos", ["web"]);
    expect((await registry.storedManifest("photos"))?.version).toBe("0.2.0");
    expect(await registry.storedManifest("not-installed")).toBeNull();
  });

  it("lets uninstall read the manifest with the source folder absent", async () => {
    await registry.registerApp(photos, "photos", ["web"]);
    expect(await manifestForUninstall(registry, "photos", noFolder)).toEqual({
      manifest: photos,
      from: "registry",
    });
  });

  it("sends uninstall to the source folder for a row that predates the stored manifest", async () => {
    await state.pg.exec(
      `INSERT INTO platform.app_registry (app_id, version) VALUES ('old-app', '1')`,
    );
    await expect(manifestForUninstall(registry, "old-app", noFolder)).rejects.toThrow(
      "the source folder is gone",
    );
  });
});

describe("schema init on a registry that predates the stored manifest", () => {
  it("adds the column, nullable, and keeps the rows", async () => {
    await createOldRegistry(`
      CREATE TABLE shared.app_registry (
        app_id text PRIMARY KEY,
        version text NOT NULL,
        name text,
        installed_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        web_app boolean NOT NULL DEFAULT false,
        mobile_app boolean NOT NULL DEFAULT false
      );
      INSERT INTO shared.app_registry (app_id, version) VALUES ('photos', '1');
    `);
    await initSchema(RELEASE_1);
    await replayBaseline();
    await initSchema();
    const { rows } = await state.pg.query<{ app_id: string; manifest: string | null }>(
      "SELECT app_id, manifest FROM platform.app_registry",
    );
    expect(rows).toEqual([{ app_id: "photos", manifest: null }]);
  });
});

describe("schema init on a fresh cluster", () => {
  it("creates both surface columns false by default, and the fill changes nothing", async () => {
    await initSchema(RELEASE_1);
    await state.pg.exec(`INSERT INTO shared.app_registry (app_id, version) VALUES ('photos', '1')`);
    await replayBaseline();
    await initSchema();
    expect(await registryRow("photos")).toEqual({ web_app: false, mobile_app: false });
    const { rows } = await state.pg.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = 'platform' AND table_name = 'app_registry'
          AND column_name IN ('web_app', 'mobile_app') ORDER BY column_name`,
    );
    expect(rows).toEqual([
      { column_name: "mobile_app", is_nullable: "NO" },
      { column_name: "web_app", is_nullable: "NO" },
    ]);
  });
});

describe("the recorded source commit", () => {
  let registry: Registry;
  beforeEach(async () => {
    await initSchema();
    registry = createDsqlRegistry(connection);
  });
  afterEach(async () => {
    await registry.close();
  });

  // The deploy guard reads what the last install recorded, whatever its surfaces.
  it("records each install's commit and whether it had changes, and reads it back", async () => {
    expect(await registry.deployedSource("photos")).toBeNull();
    await registry.registerApp(photos, "photos", [], null, {
      commit: "aaa",
      dirty: false,
      branch: "main",
    });
    expect(await registry.deployedSource("photos")).toEqual({
      commit: "aaa",
      dirty: false,
      branch: null,
    });
    await registry.registerApp(photos, "photos", ["mobile"], null, {
      commit: "bbb",
      dirty: true,
      branch: null,
    });
    expect(await registry.deployedSource("photos")).toMatchObject({ commit: "bbb", dirty: true });
    // An install from a folder outside git records no commit.
    await registry.registerApp(photos, "photos", ["web"], null, null);
    expect(await registry.deployedSource("photos")).toBeNull();
  });

  it("schema init adds the source columns to a registry that predates them, and keeps the rows", async () => {
    await registry.close();
    await dropAllUserSchemas(state.pg);
    await createOldRegistry(`
      CREATE TABLE shared.app_registry (
        app_id text PRIMARY KEY,
        version text NOT NULL,
        name text,
        installed_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        web_app boolean NOT NULL DEFAULT false,
        mobile_app boolean NOT NULL DEFAULT false,
        manifest text,
        web_source_hash text
      );
      INSERT INTO shared.app_registry (app_id, version) VALUES ('photos', '1');
    `);
    await initSchema(RELEASE_1);
    await replayBaseline();
    await initSchema();
    registry = createDsqlRegistry(connection);
    expect(await registry.deployedSource("photos")).toBeNull();
    await registry.registerApp(photos, "photos", [], null, {
      commit: "a",
      dirty: false,
      branch: null,
    });
    expect(await registry.deployedSource("photos")).toMatchObject({ commit: "a" });
  });
});

describe("migration 0004_own_address_moved_at", () => {
  it("adds the move column, and a cluster without it still lists the apps' addresses", async () => {
    await initSchema(CLOUD_MIGRATIONS.slice(0, 3));
    const registry = createDsqlRegistry(connection);
    try {
      await registry.registerApp(photos, "photos", ["web"]);
      await registry.recordOwnAddress("photos", "photos.cloud.example.com");
      expect(await registry.ownAddressRows()).toEqual([
        { appId: "photos", ownAddress: "photos.cloud.example.com", movedAt: null },
      ]);
      await initSchema();
      const { rows } = await state.pg.query<{ data_type: string; is_nullable: string }>(
        `SELECT data_type, is_nullable FROM information_schema.columns
         WHERE table_schema = 'platform' AND table_name = 'app_registry'
           AND column_name = 'own_address_moved_at'`,
      );
      expect(rows).toEqual([{ data_type: "timestamp with time zone", is_nullable: "YES" }]);
      expect(await registry.ownAddressRows()).toEqual([
        { appId: "photos", ownAddress: "photos.cloud.example.com", movedAt: null },
      ]);
    } finally {
      await registry.close();
    }
  });
});

describe("a cloud database on release 1", () => {
  it("answers every registry call with the command, not a database error (MIGRATE-031)", async () => {
    await initSchema(RELEASE_1);
    const registry = createDsqlRegistry(connection);
    const command =
      "The cloud database needs an upgrade before this checkout can use it. Run `starkeep update --platform`.";
    try {
      // An install and an uninstall each read their finished steps first.
      await expect(registry.getCompletedSteps("photos", "install")).rejects.toThrow(command);
      await expect(registry.registerApp(photos, "photos", ["web"])).rejects.toThrow(command);
      await expect(registry.listRetainedAppData()).rejects.toThrow(command);
    } finally {
      await registry.close();
    }
  });
});
