/**
 * A computer whose account has a chosen app and no common data (STA-634), end
 * to end against the fake cloud, which decides by the app as the real one does.
 *
 * The pool's tokens live shorter here than the margin of the computer's refresh,
 * so each request brings the account's groups of the moment. The idle timer runs
 * every second. Both stand for the fifteen minutes that the scenarios name.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signedFetch } from "@starkeep/app-client";
import { serializeHLC } from "@starkeep/protocol-primitives";
import {
  FAKE_CLOUD_ACCOUNT,
  startFakeCloud,
  startFakeNoticeBroker,
  startLocalDataServer,
  type FakeCloud,
  type FakeNoticeBroker,
  type LocalDataServer,
} from "@starkeep/testkit";
import {
  createRecordWithBytes,
  eventually,
  installApp,
  listRecords,
  testAppManifest,
  type InstalledApp,
} from "../helpers.js";

const DRIVE = "starkeep-drive";
const APP = "testapp";
const { email: EMAIL } = FAKE_CLOUD_ACCOUNT;
const STAYS_HERE = { syncs: false, reason: "no-common-data" };
const MANIFEST = testAppManifest({ targets: ["local", "cloud"] });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface SyncStatus {
  library?: { syncs: boolean; reason?: string };
  lastError: string | null;
  noticeChannels: string[];
  perApp: Array<{ appId: string; lastError: string | null }>;
}

/** A computer that a person signed in to `cloud`, with the app installed. */
async function computerOf(
  cloud: FakeCloud,
  options: { env?: Record<string, string>; pullIntervalMs?: number } = {},
) {
  const { env = {}, pullIntervalMs = 1_000 } = options;
  const boot = {
    env: { STARKEEP_COGNITO_ENDPOINT: cloud.cognitoEndpoint, ...env },
  };
  let server: LocalDataServer = await startLocalDataServer({
    ...boot,
    config: { apiGatewayUrl: cloud.url, pullIntervalMs, pushDebounceMs: 50 },
  });
  const installed = await installApp(server, MANIFEST);
  const ask: InstalledApp["fetch"] = (path, init) =>
    signedFetch(
      { appId: APP, hmacSecret: installed.hmacSecret, dataServerUrl: server.url },
      path,
      init,
    );
  const app: InstalledApp = { ...installed, fetch: ask };
  const get = async (path: string) =>
    (await (await fetch(`${server.url}${path}`)).json()) as Record<string, unknown>;
  return {
    app,
    url: () => server.url,
    status: async () => (await (await ask("/sync/status")).json()) as SyncStatus,
    signIn: () => get("/auth/status"),
    addPhoto: async (name: string) =>
      (await createRecordWithBytes(app, { bytes: `bytes of ${name}`, fileName: name })).record.id,
    photos: async () => (await listRecords(app)).map((one) => one.id),
    addTask: async (body: string) => {
      const res = await ask("/app-data/db/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row: { note_id: body, body } }),
      });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
    },
    tasks: async () => {
      const { rows } = (await (await ask("/app-data/db/notes")).json()) as {
        rows: Array<{ body: string }>;
      };
      return rows.map((row) => row.body);
    },
    /** Stops the server and starts it on the same data. */
    restart: async () => {
      await server.stopKeepData();
      server = await startLocalDataServer({ ...boot, starkeepDir: server.starkeepDir });
    },
    logs: () => server.logs(),
    close: async () => {
      await server.stop();
      await rm(server.starkeepDir, { recursive: true, force: true });
    },
  };
}
type Computer = Awaited<ReturnType<typeof computerOf>>;

async function cloudWithoutCommonData(): Promise<FakeCloud> {
  const cloud = await startFakeCloud();
  cloud.installApp(MANIFEST);
  cloud.pool.idTokenSeconds = 60;
  cloud.pool.setCommonData(EMAIL, false);
  cloud.setAccountApps([APP]);
  return cloud;
}

const cloudPhotos = async (cloud: FakeCloud) => (await cloud.commonRecords()).map((one) => one.id);
const cloudTasks = (cloud: FakeCloud) => cloud.appRows(APP, "notes").map((row) => row["body"]);
/** The task as a browser writes it, straight into the cloud's table. */
function addInBrowser(cloud: FakeCloud, body: string): void {
  const at = serializeHLC({ wallTime: Date.now(), counter: 0, nodeId: "browser" });
  cloud.db
    .prepare(
      `INSERT INTO "${APP}_syncable_notes" (note_id, body, updated_at, node_id) VALUES (?, ?, ?, ?)`,
    )
    .run(body, body, at, "browser");
}
const drivesExchanges = (cloud: FakeCloud) =>
  cloud.exchangeLog.filter((one) => one.appId === DRIVE).length;
const shortly = { timeoutMs: 15_000 };

describe("a computer whose account may use an app and has no common data", () => {
  let cloud: FakeCloud;
  let computer: Computer;
  let early: string;
  let later: string;

  beforeAll(async () => {
    cloud = await cloudWithoutCommonData();
    addInBrowser(cloud, "Buy milk");
    computer = await computerOf(cloud);
  }, 60_000);
  afterAll(async () => {
    await computer?.close();
    await cloud?.close();
  });

  it("is signed in, and says that the library stays here (ACCESS-1132, SHARED-1148)", async () => {
    await eventually(async () => {
      expect(await computer.signIn()).toMatchObject({
        state: "signed-in",
        email: EMAIL,
        library: STAYS_HERE,
      });
      expect(await computer.status()).toMatchObject({ library: STAYS_HERE, lastError: null });
    }, shortly);
    expect((await computer.status()).perApp.map(({ appId }) => appId)).toEqual([APP]);
  });

  it("syncs the app both ways, also what the person added without a connection (ACCESS-1141)", async () => {
    await eventually(async () => expect(await computer.tasks()).toEqual(["Buy milk"]), shortly);
    await cloud.setReachable(false);
    await computer.addTask("Call Ann");
    await sleep(300);
    await cloud.setReachable(true);
    await eventually(() => expect(cloudTasks(cloud)).toContain("Call Ann"), {
      timeoutMs: 40_000,
    });
  }, 60_000);

  it("takes an app's photo in and keeps it here (SHARED-1147)", async () => {
    early = await computer.addPhoto("early.jpg");
    await computer.addTask("after the photo");
    await eventually(() => expect(cloudTasks(cloud)).toContain("after the photo"), shortly);
    expect(await computer.photos()).toEqual([early]);
    expect(await cloudPhotos(cloud)).toEqual([]);
    expect(drivesExchanges(cloud)).toBe(0);
    expect(cloud.blobPutLog).toEqual([]);
  });

  it("takes a photo of a watched folder in and keeps it here (LDS-1146)", async () => {
    const folder = await mkdtemp(join(tmpdir(), "starkeep-watch-"));
    try {
      await writeFile(join(folder, "watched.jpg"), "bytes of a watched photo");
      const res = await fetch(`${computer.url()}/watches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ directoryPath: folder, recursive: true }),
      });
      const { watch } = (await res.json()) as { watch: { id: string; syncedFiles: number } };
      expect(watch.syncedFiles).toBe(1);
      expect(await computer.photos()).toHaveLength(2);
      expect(await cloudPhotos(cloud)).toEqual([]);
      await fetch(`${computer.url()}/watches/${watch.id}`, { method: "DELETE" });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("sends the library once the account gets common data, without a restart (ACCESS-1134)", async () => {
    cloud.pool.setCommonData(EMAIL, true);
    await eventually(async () => {
      expect(await cloudPhotos(cloud)).toContain(early);
      expect(cloud.blobPutLog.length).toBeGreaterThan(0);
      expect(await computer.status()).toMatchObject({ library: { syncs: true }, lastError: null });
    }, shortly);
    await computer.addTask("beside the library");
    await eventually(() => expect(cloudTasks(cloud)).toContain("beside the library"), shortly);
  });

  it("keeps each file here after common data goes, and the app goes on (ACCESS-008, ACCESS-1130, ACCESS-1135)", async () => {
    cloud.pool.setCommonData(EMAIL, false);
    later = await computer.addPhoto("later.jpg");
    await computer.addTask("after the loss");
    await eventually(async () => {
      expect(cloudTasks(cloud)).toContain("after the loss");
      expect((await computer.status()).library).toEqual(STAYS_HERE);
    }, shortly);
    expect(await cloudPhotos(cloud)).not.toContain(later);
    expect(await computer.photos()).toEqual(expect.arrayContaining([early, later]));
    expect((await computer.status()).lastError).toBeNull();
    const refused = await computer.app.fetch("/cloud/data/records");
    expect(refused.status).toBe(403);
  });

  it("frees no original then, and says why (RESIDENCY-1142)", async () => {
    const res = await fetch(`${computer.url()}/residency/free-up-space`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bytes: 1e9, scope: "originals" }),
    });
    expect(await res.json()).toMatchObject({
      removed: [],
      freedBytes: 0,
      cloudReachable: false,
      library: STAYS_HERE,
    });
    for (const id of [early, later]) {
      const { url } = (await (await computer.app.fetch(`/data/records/${id}/file-url`)).json()) as {
        url: string;
      };
      expect(await (await fetch(url)).text()).toMatch(/^bytes of /);
    }
  });

  it("still keeps the library here after a restart without a connection", async () => {
    await cloud.setReachable(false);
    cloud.pool.reachable = false;
    await computer.restart();
    expect((await computer.status()).library).toEqual(STAYS_HERE);
    cloud.clearExchangeLog();
    await cloud.setReachable(true);
    cloud.pool.reachable = true;
    await eventually(() => expect(cloud.exchangeLog.some((one) => one.appId === APP)).toBe(true), {
      timeoutMs: 40_000,
    });
    expect(drivesExchanges(cloud)).toBe(0);
  }, 90_000);

  it("keeps a task while the account has neither, and sends it once the app is back (ACCESS-1139)", async () => {
    cloud.setAccountApps([]);
    await computer.addTask("without any right");
    await sleep(2_500);
    expect(cloudTasks(cloud)).not.toContain("without any right");
    expect(await computer.tasks()).toContain("without any right");
    expect(await computer.signIn()).toMatchObject({ state: "signed-in" });

    cloud.setAccountApps([APP]);
    await eventually(() => expect(cloudTasks(cloud)).toContain("without any right"), {
      timeoutMs: 40_000,
    });
  }, 60_000);

  it("sends what the person added in between once common data is back (ACCESS-009)", async () => {
    cloud.pool.setCommonData(EMAIL, true);
    await eventually(async () => expect(await cloudPhotos(cloud)).toContain(later), {
      timeoutMs: 40_000,
    });
  }, 60_000);

  it("still syncs the library after a restart without a connection then", async () => {
    await cloud.setReachable(false);
    cloud.pool.reachable = false;
    await computer.restart();
    const { library, perApp } = await computer.status();
    expect(library).toEqual({ syncs: true });
    expect(perApp.map(({ appId }) => appId)).toContain(DRIVE);
  }, 60_000);
});

describe("the change notices of an account without common data", () => {
  const KEY = "account-ticket-key";
  const PREFIX = "sktest";
  let cloud: FakeCloud;
  let broker: FakeNoticeBroker;
  let computer: Computer;

  beforeAll(async () => {
    broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
    cloud = await cloudWithoutCommonData();
    cloud.setPush({ broker, key: KEY, prefix: PREFIX });
    computer = await computerOf(cloud, { env: { STARKEEP_NOTICE_BROKER_URL: broker.url } });
  }, 60_000);
  afterAll(async () => {
    await computer?.close();
    await cloud?.close();
    await broker?.close();
  });

  it("cover the app alone", async () => {
    await eventually(
      async () => expect((await computer.status()).noticeChannels).toEqual([APP]),
      shortly,
    );
  });

  it("cover nothing without an app, and ask for no ticket again and again", async () => {
    cloud.setAccountApps([]);
    await computer.restart();
    await eventually(() => expect(cloud.ticketRequests.length).toBeGreaterThan(1), shortly);
    const before = cloud.ticketRequests.length;
    await sleep(4_000);
    expect(cloud.ticketRequests.length - before).toBeLessThanOrEqual(1);
    expect((await computer.status()).noticeChannels).toEqual([]);
    expect(await computer.signIn()).toMatchObject({ state: "signed-in" });
  }, 60_000);

  it("cover the app again soon after it came back", async () => {
    cloud.setAccountApps([APP]);
    await eventually(async () => expect((await computer.status()).noticeChannels).toEqual([APP]), {
      timeoutMs: 40_000,
    });
  }, 60_000);

  it("cover the library once the account gets common data", async () => {
    cloud.pool.setCommonData(EMAIL, true);
    await computer.app.fetch("/sync/now", { method: "POST" });
    await eventually(
      async () =>
        expect([...(await computer.status()).noticeChannels].sort()).toEqual([DRIVE, APP]),
      shortly,
    );
  });
});
