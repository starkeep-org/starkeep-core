/**
 * A machine's sign-in over its life, against the fake cloud and its fake pool:
 * data written before the first sign-in, sign-out and sign-in again, a session
 * the pool ends, and a start with the pool out of reach.
 *
 * `device-sign-in.test.ts` covers the first sign-in itself. The stale pool
 * ids, the account with no data library and the sign-out the pool did not hear
 * started as `it.fails` in the 2026-10-18 test-gap review. See
 * `~/projects/starkeep/assessment-failing-tests-device-sign-in-2026-10-18.md`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ACCOUNT_APPS_UNAVAILABLE_MESSAGE } from "@starkeep/protocol-primitives";
import {
  adminPasswordSignIn,
  FAKE_CLOUD_USER_ID,
  startFakeCloud,
  startLocalDataServer,
  type FakeCloud,
  type LocalDataServer,
} from "@starkeep/testkit";
import {
  builtinAppCreds,
  createRecordWithBytes,
  eventually,
  installApp,
  testAppManifest,
  type InstalledApp,
} from "../helpers.js";

const EMAIL = "member@example.com";
const PASSWORD = "Member-password-1";

async function post(server: LocalDataServer, path: string, body: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/**
 * Sign the machine in as the harness does: a password at the pool with AWS
 * credentials, then the refresh token to `/auth/login`.
 */
async function login(server: LocalDataServer, cloud: FakeCloud, email = EMAIL) {
  const refreshToken = await adminPasswordSignIn(cloud.cognitoEndpoint, {
    email,
    password: PASSWORD,
  });
  return post(server, "/auth/login", { refreshToken });
}

async function status(server: LocalDataServer): Promise<Record<string, unknown>> {
  return (await (await fetch(`${server.url}/auth/status`)).json()) as Record<string, unknown>;
}

async function storedRefreshToken(server: LocalDataServer): Promise<string | null> {
  const file = JSON.parse(
    await readFile(join(server.starkeepDir, "device-session.json"), "utf8"),
  ) as {
    session: { refreshToken: string } | null;
  };
  return file.session?.refreshToken ?? null;
}

async function cloudIds(cloud: FakeCloud): Promise<string[]> {
  return (await cloud.commonRecords()).map((r) => r.id);
}

/** Give a sync that should not happen every chance to happen, then look. */
async function settle(app: InstalledApp): Promise<void> {
  await app.fetch("/sync/now", { method: "POST" });
  await new Promise((r) => setTimeout(r, 1_500));
}

/** A machine that joined `cloud` by address, as a member's does: no pool ids, no key. */
function joinedMachine(
  cloud: FakeCloud,
  extra: Record<string, unknown> = {},
  env: Record<string, string> = {},
) {
  return startLocalDataServer({
    config: { apiGatewayUrl: cloud.url, pullIntervalMs: 600_000, pushDebounceMs: 50, ...extra },
    signIn: false,
    env: { STARKEEP_COGNITO_ENDPOINT: cloud.cognitoEndpoint, ...env },
  });
}

describe("a machine that has not joined a cloud", () => {
  let server: LocalDataServer;
  beforeAll(async () => {
    server = await startLocalDataServer({ config: {}, signIn: false });
  }, 60_000);
  afterAll(async () => server?.stop());

  it("says to join a cloud first, rather than failing somewhere later", async () => {
    const res = await post(server, "/auth/login", { refreshToken: "never-checked" });
    expect(res.status).toBe(503);
    expect(res.body["error"]).toMatch(/Join a cloud first/);
  });
});

describe("one machine's sign-in, from first sign-in to a session the pool ends", () => {
  let cloud: FakeCloud;
  let server: LocalDataServer;
  let drive: InstalledApp;
  let whileSignedOut: string;

  beforeAll(async () => {
    cloud = await startFakeCloud();
    cloud.pool.addUser(EMAIL, PASSWORD, { sub: FAKE_CLOUD_USER_ID });
    server = await joinedMachine(cloud);
    drive = await builtinAppCreds(server, "starkeep-drive");
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await cloud?.close();
    // The restart below hands the dir back in, and the harness deletes only
    // dirs it made itself.
    if (server) await rm(server.starkeepDir, { recursive: true, force: true });
  });

  it(
    "carries what was written before the first sign-in to the cloud, under the user's segment",
    { timeout: 30_000 },
    async () => {
      // Local-first: the person used the machine before signing in. Those
      // records live under the `local` segment until the library binds.
      const { record } = await createRecordWithBytes(drive, {
        bytes: "before-sign-in",
        fileName: "early.jpg",
      });
      await settle(drive);
      expect(await cloudIds(cloud)).not.toContain(record.id);

      const res = await login(server, cloud);
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      await eventually(
        async () => {
          const synced = (await cloud.commonRecords()).find((r) => r.id === record.id);
          expect(synced, "the early record has not reached the cloud").toBeDefined();
          expect(synced!.objectStorageKey).toMatch(
            new RegExp(`^common-data/${FAKE_CLOUD_USER_ID}/`),
          );
        },
        { timeoutMs: 20_000 },
      );
    },
  );

  it("reads the cloud for the Drive UI with the device token alone", async () => {
    const res = await drive.fetch("/cloud/data/types");
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it("replaces the session on a second sign-in, and revokes the old refresh token at the pool", async () => {
    const before = await storedRefreshToken(server);
    expect(before).toBeTruthy();

    const res = await login(server, cloud);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const after = await storedRefreshToken(server);
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    await eventually(() => expect(cloud.pool.revoked.has(before!)).toBe(true));
  });

  it(
    "stops syncing once signed out: a new record stays on the machine",
    { timeout: 30_000 },
    async () => {
      const res = await post(server, "/auth/sign-out", {});
      expect(res.status).toBe(200);

      const { record } = await createRecordWithBytes(drive, {
        bytes: "while-signed-out",
        fileName: "later.jpg",
      });
      whileSignedOut = record.id;
      await settle(drive);
      expect(await cloudIds(cloud)).not.toContain(whileSignedOut);
    },
  );

  it(
    "resumes sync on the next sign-in, and carries what was written meanwhile",
    { timeout: 30_000 },
    async () => {
      const res = await login(server, cloud);
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      await eventually(
        async () => {
          await drive.fetch("/sync/now", { method: "POST" });
          expect(await cloudIds(cloud)).toContain(whileSignedOut);
        },
        { timeoutMs: 20_000 },
      );
    },
  );

  it(
    "shows signed out after a restart once the pool ended the session, and syncs nothing",
    { timeout: 60_000 },
    async () => {
      // An admin signed the person out everywhere, or disabled the account. The
      // machine learns of it the next time it asks the pool for a token; a
      // restart asks at once.
      cloud.pool.signOutEverywhere(EMAIL);
      await server.stopKeepData();
      server = await startLocalDataServer({
        starkeepDir: server.starkeepDir,
        signIn: false,
        env: { STARKEEP_COGNITO_ENDPOINT: cloud.cognitoEndpoint },
      });
      drive = await builtinAppCreds(server, "starkeep-drive");

      await eventually(
        async () => expect(await status(server)).toMatchObject({ state: "signed-out" }),
        {
          timeoutMs: 20_000,
        },
      );
      // The library stays bound to its user.
      expect(await status(server)).toMatchObject({ libraryUserId: FAKE_CLOUD_USER_ID });

      const { record } = await createRecordWithBytes(drive, {
        bytes: "after-pool-ended",
        fileName: "ended.jpg",
      });
      await settle(drive);
      expect(await cloudIds(cloud)).not.toContain(record.id);
    },
  );
});

describe("a signed-in machine that starts while the pool is out of reach", () => {
  let cloud: FakeCloud;
  let server: LocalDataServer;

  beforeAll(async () => {
    cloud = await startFakeCloud();
    cloud.pool.addUser(EMAIL, PASSWORD, { sub: FAKE_CLOUD_USER_ID });
    server = await joinedMachine(cloud);
    await builtinAppCreds(server, "starkeep-drive");
    const res = await login(server, cloud);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await cloud?.close();
    if (server) await rm(server.starkeepDir, { recursive: true, force: true });
  });

  it(
    "stays signed in and keeps its session, rather than signing itself out",
    { timeout: 60_000 },
    async () => {
      const token = await storedRefreshToken(server);
      await server.stopKeepData();
      // Nothing listens on port 9: every call to the pool fails to connect.
      server = await startLocalDataServer({
        starkeepDir: server.starkeepDir,
        signIn: false,
        env: { STARKEEP_COGNITO_ENDPOINT: "http://127.0.0.1:9/" },
      });

      await eventually(async () =>
        expect(await status(server)).toMatchObject({
          state: "signed-in",
          email: EMAIL,
          libraryUserId: FAKE_CLOUD_USER_ID,
        }),
      );
      expect(await storedRefreshToken(server)).toBe(token);
    },
  );
});

describe("a machine that joined a different cloud than the one its config names", () => {
  let cloud: FakeCloud;
  let server: LocalDataServer;

  beforeAll(async () => {
    cloud = await startFakeCloud();
    cloud.pool.addUser(EMAIL, PASSWORD, { sub: FAKE_CLOUD_USER_ID });
    // The operator's own cloud left its pool ids behind; "Join" changed only
    // the address.
    server = await joinedMachine(cloud, {
      userPoolId: "us-east-1_OldPool99",
      deviceUserPoolClientId: "oldcloudclient000000000001",
    });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await cloud?.close();
    if (server) await rm(server.starkeepDir, { recursive: true, force: true });
  });

  it("signs in to the pool of the cloud it joined", async () => {
    // The joined cloud's `/auth/config` names the pool, not the config file.
    const res = await login(server, cloud);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});

describe("an account without common data at the sign-in", () => {
  let cloud: FakeCloud;
  let server: LocalDataServer;
  const ROUTE = "GET /apps/starkeep-drive/account";

  beforeAll(async () => {
    cloud = await startFakeCloud();
    cloud.installApp(testAppManifest());
    // An admin without data: in `starkeep-admins`, not in `starkeep-users`.
    cloud.pool.addUser(EMAIL, PASSWORD, { sub: FAKE_CLOUD_USER_ID, groups: ["starkeep-admins"] });
    server = await joinedMachine(cloud);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await cloud?.close();
    if (server) await rm(server.starkeepDir, { recursive: true, force: true });
  });

  interface Refusal {
    readonly when: string;
    readonly answer: () => void;
    readonly status: number;
    readonly text: string;
  }
  const NOTHING =
    "This account has no apps and no library to sync. An admin can add them in admin-web's Users section.";
  const REFUSALS: Refusal[] = [
    {
      when: "an account without a chosen app (ACCESS-006)",
      answer: () => cloud.setAccountApps([]),
      status: 403,
      text: NOTHING,
    },
    {
      when: "an account with all apps, which count for none (ACCESS-006)",
      answer: () => cloud.setAccountApps("all"),
      status: 403,
      text: NOTHING,
    },
    {
      when: "a cloud that cannot read the apps (ACCESS-1136)",
      answer: () => (cloud.failures.account = 503),
      status: 503,
      text: ACCOUNT_APPS_UNAVAILABLE_MESSAGE,
    },
    {
      when: "a cloud that does not accept the token",
      answer: () => (cloud.failures.account = 401),
      status: 401,
      text: "The cloud did not accept this sign-in. Sign in again.",
    },
    {
      when: "a cloud in the middle of its update (ACCESS-1137)",
      answer: () => (cloud.failures.account = 403),
      status: 502,
      text: "The cloud needs an update before this account can use a computer.",
    },
    {
      when: "a cloud from before this feature (ACCESS-1137)",
      answer: () => (cloud.platform.computersNeedCommonData = true),
      status: 502,
      text: "The cloud needs an update before this account can use a computer.",
    },
  ];

  it.each(REFUSALS)("refuses $when and binds nothing", async ({ answer, status: code, text }) => {
    cloud.setAccountApps(["testapp"]);
    answer();
    const revoked = cloud.pool.revoked.size;
    try {
      expect(await login(server, cloud)).toEqual({ status: code, body: { error: text } });
    } finally {
      cloud.failures.account = null;
      cloud.platform.computersNeedCommonData = false;
    }
    expect(await status(server)).toMatchObject({ state: "signed-out", libraryUserId: null });
    expect(await storedRefreshToken(server).catch(() => null)).toBeNull();
    // The sign-in the refusal threw away is ended at the pool too.
    expect(cloud.pool.revoked.size).toBe(revoked + 1);
  });

  it("signs an account with common data in and asks for no apps, although the cloud cannot tell them", async () => {
    cloud.failures.account = 503;
    cloud.pool.setCommonData(EMAIL, true);
    cloud.setAccountApps("all");
    cloud.appRequestLog.length = 0;
    try {
      expect((await login(server, cloud)).status).toBe(200);
    } finally {
      cloud.failures.account = null;
    }
    expect(await status(server)).toMatchObject({
      state: "signed-in",
      libraryUserId: FAKE_CLOUD_USER_ID,
      library: { syncs: true },
    });
    expect(cloud.appRequestLog).not.toContain(ROUTE);
  });

  it("asks for them once at the sign-in of an account with an app alone (ACCESS-1132)", async () => {
    cloud.pool.setCommonData(EMAIL, false);
    cloud.setAccountApps(["testapp"]);
    cloud.appRequestLog.length = 0;
    expect((await login(server, cloud)).status).toBe(200);
    expect(await status(server)).toMatchObject({
      state: "signed-in",
      library: { syncs: false, reason: "no-common-data" },
    });
    expect(cloud.appRequestLog.filter((one) => one === ROUTE)).toHaveLength(1);
  });

  it("starts and stops the library at a second sign-in, before the next token", async () => {
    const app = await installApp(server, testAppManifest({ targets: ["local", "cloud"] }));
    const channels = async () => {
      const { perApp } = (await (await app.fetch("/sync/status")).json()) as {
        perApp: Array<{ appId: string }>;
      };
      return perApp.map(({ appId }) => appId).sort();
    };
    expect(await channels()).toEqual(["testapp"]);
    for (const [holds, expected] of [
      [true, ["starkeep-drive", "testapp"]],
      [false, ["testapp"]],
    ] as const) {
      cloud.pool.setCommonData(EMAIL, holds);
      expect((await login(server, cloud)).status).toBe(200);
      expect(await channels()).toEqual(expected);
    }
  });
});

describe("a sign-out the pool did not hear", () => {
  let cloud: FakeCloud;
  let server: LocalDataServer;

  beforeAll(async () => {
    cloud = await startFakeCloud();
    cloud.pool.addUser(EMAIL, PASSWORD, { sub: FAKE_CLOUD_USER_ID });
    server = await joinedMachine(cloud);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    await cloud?.close();
    if (server) await rm(server.starkeepDir, { recursive: true, force: true });
  });

  async function pendingOnDisk(): Promise<unknown> {
    const file = JSON.parse(
      await readFile(join(server.starkeepDir, "device-session.json"), "utf8"),
    ) as {
      pendingRevocation: unknown;
    };
    return file.pendingRevocation;
  }

  it("is finished by the next sign-in, so a second offline sign-out cannot overwrite it", async () => {
    expect((await login(server, cloud)).status).toBe(200);
    const first = await storedRefreshToken(server);

    cloud.pool.reachable = false;
    expect((await post(server, "/auth/sign-out", {})).body).toMatchObject({
      revocation: "pending",
    });
    // The waiting token names the pool that issued it.
    expect(await pendingOnDisk()).toEqual({
      refreshToken: first,
      auth: expect.objectContaining({
        deviceClientId: expect.any(String),
        userPoolId: expect.any(String),
      }),
    });

    cloud.pool.reachable = true;
    expect((await login(server, cloud)).status).toBe(200);
    expect(cloud.pool.revoked.has(first!)).toBe(true);
    expect(await pendingOnDisk()).toBeNull();

    const second = await storedRefreshToken(server);
    cloud.pool.reachable = false;
    expect((await post(server, "/auth/sign-out", {})).body).toMatchObject({
      revocation: "pending",
    });
    expect(await pendingOnDisk()).toMatchObject({ refreshToken: second });
  });

  it("is finished at the next start once the pool answers", { timeout: 60_000 }, async () => {
    const waiting = ((await pendingOnDisk()) as { refreshToken: string }).refreshToken;
    cloud.pool.reachable = true;
    await server.stopKeepData();
    server = await startLocalDataServer({
      starkeepDir: server.starkeepDir,
      signIn: false,
      env: { STARKEEP_COGNITO_ENDPOINT: cloud.cognitoEndpoint },
    });

    await eventually(() => expect(cloud.pool.revoked.has(waiting)).toBe(true));
    await eventually(async () => expect(await pendingOnDisk()).toBeNull());
  });
});
