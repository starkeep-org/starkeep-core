/**
 * Change notices on a computer (STA-353), end to end on one machine: two
 * local data servers signed in to one fake cloud that offers notices through
 * the aedes-backed fake broker, and a third against a cloud without them.
 *
 * The idle timer runs every second here, so a channel that kept its timer
 * shows up in the cloud's exchange log at once.
 */
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LOCAL_TABLES,
  NOTICE_TIMING,
  SYNC_PROTOCOL_VERSION,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import { appSyncableTableName } from "@starkeep/storage-sqlite";
import {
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
  testAppManifest,
  type InstalledApp,
} from "../helpers.js";

const KEY = "integration-ticket-key";
const PREFIX = "sktest";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Computer {
  server: LocalDataServer;
  app: InstalledApp;
}

/** Tells a group's setup which step begins, and which server the step waits for. */
type AtStep = (step: string, server?: LocalDataServer) => void;

/**
 * Runs a group's setup, and fails ten seconds before the hook's own limit with
 * the steps, their times and the server's log. Some waits have no limit of
 * their own, such as a request that nobody answers, and the hook's message
 * names no step.
 */
async function setUp(hookLimitMs: number, run: (at: AtStep) => Promise<void>): Promise<void> {
  const steps: { step: string; since: number }[] = [];
  let server: LocalDataServer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const now = Date.now();
      const times = steps.map(
        ({ step, since }, i) => `  ${step}: ${(steps[i + 1]?.since ?? now) - since} ms`,
      );
      reject(
        new Error(
          `the setup stopped at "${steps.at(-1)?.step}"\n${times.join("\n")}\n` +
            `--- the server's log ---\n${server?.logs().slice(-4_000) ?? "no server runs yet"}`,
        ),
      );
    }, hookLimitMs - 10_000);
  });
  try {
    await Promise.race([
      run((step, at) => {
        steps.push({ step, since: Date.now() });
        server = at ?? server;
      }),
      limit,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A local data server on `cloud`, with notices through `broker` when given. */
async function computer(
  cloud: FakeCloud,
  broker: FakeNoticeBroker | null,
  at: AtStep,
  nodeId?: string,
): Promise<Computer> {
  at("the server starts and signs in");
  const server = await startLocalDataServer({
    config: {
      apiGatewayUrl: cloud.url,
      pullIntervalMs: 1_000,
      pushDebounceMs: 50,
      ...(nodeId ? { nodeId } : {}),
    },
    ...(broker ? { env: { STARKEEP_NOTICE_BROKER_URL: broker.url } } : {}),
  });
  at("the app installs", server);
  const manifest = testAppManifest();
  const app = await installApp(server, manifest);
  cloud.installApp(manifest);
  return { server, app };
}

async function recordIds(app: InstalledApp): Promise<string[]> {
  const res = await app.fetch("/data/records?limit=1000");
  const body = (await res.json()) as { records: Array<{ id: string }> };
  return body.records.map((r) => r.id);
}

const driveExchanges = (cloud: FakeCloud) =>
  cloud.exchangeLog.filter((e) => e.appId === "starkeep-drive");

interface SyncStatus {
  updateRequired: string | null;
  /** The channels the computer's open notice connection covers. */
  noticeChannels: string[];
  perApp: Array<{ appId: string; lastExchangeAt: string | null; lastError: string | null }>;
}

async function syncStatus(app: InstalledApp): Promise<SyncStatus> {
  return (await (await app.fetch("/sync/status")).json()) as SyncStatus;
}

/** Presses "Sync now", and tells whether every channel finished. */
async function syncNow(app: InstalledApp): Promise<boolean> {
  const res = await app.fetch("/sync/now", { method: "POST" });
  expect(res.status).toBe(200);
  return ((await res.json()) as { complete: boolean }).complete;
}

async function lastErrorOf(app: InstalledApp, appId: string): Promise<string | null | undefined> {
  return (await syncStatus(app)).perApp.find((e) => e.appId === appId)?.lastError;
}

const CHANNELS = ["starkeep-drive", "testapp"];

/**
 * Waits until a computer's notice connection covers both channels and the
 * catch-up of that connection has run, so only a notice, a renewal or a
 * channel's own timer starts a later exchange.
 *
 * An open connection alone says too little. The random start-up delay can end
 * before the app's install. That connection covers Drive's channel only, and
 * the computer renews it two seconds later for the app's channel, with one
 * more catch-up three seconds after that.
 */
async function noticesSettled({ app, server }: Computer, at: AtStep): Promise<void> {
  at("the notice connection covers both channels", server);
  // The catch-up runs a fixed time after the connection covers its channels,
  // so it ends later than that time after the last look that found one
  // uncovered. A timer's exchange from before the coverage ends earlier.
  let lastUncovered = Date.now();
  await eventually(
    async () => {
      const asked = Date.now();
      const covered = (await syncStatus(app)).noticeChannels.sort();
      if (covered.length < CHANNELS.length) lastUncovered = asked;
      expect(covered).toEqual(CHANNELS);
    },
    { timeoutMs: 30_000 },
  );
  at("the catch-up of the notice connection runs");
  await eventually(async () => {
    const { perApp } = await syncStatus(app);
    for (const channel of CHANNELS) {
      const last = perApp.find((e) => e.appId === channel)?.lastExchangeAt;
      expect(Date.parse(last ?? "")).toBeGreaterThanOrEqual(
        lastUncovered + NOTICE_TIMING.catchUpAfterSubackMs,
      );
    }
  });
}

/**
 * Waits until a computer's notice connection covers both channels again, and
 * fails once the computer's current reconnect window has passed, with ten
 * seconds for a slow runner. The computer draws each wait at random from a
 * window that doubles with each failure, and its log tells the failures. So a
 * computer that the broker refused once has sixty seconds, not thirty.
 */
async function reconnectsInItsWindow({ server, app }: Computer): Promise<void> {
  let failures = 0;
  let deadline = 0;
  for (;;) {
    const { noticeChannels } = await syncStatus(app);
    if (noticeChannels.length === CHANNELS.length) return;
    const logged =
      server.logs().match(/\[notices\] the notice connection (closed|could not open)/g)?.length ??
      0;
    if (logged !== failures) {
      failures = logged;
      deadline = Date.now() + NOTICE_TIMING.firstReconnectJitterMs * 2 ** (failures - 1) + 10_000;
    }
    if (Date.now() > deadline) {
      throw new Error(`no notice connection in the window after ${failures} failure(s)`);
    }
    await sleep(500);
  }
}

describe("two computers with change notices", () => {
  let cloud: FakeCloud;
  let broker: FakeNoticeBroker;
  let first: Computer;
  let second: Computer;

  beforeAll(
    () =>
      setUp(90_000, async (at) => {
        at("the broker and the cloud start");
        broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
        cloud = await startFakeCloud();
        // Sixty-second tickets renew about every thirty seconds.
        cloud.setPush({ broker, key: KEY, prefix: PREFIX, ticketSeconds: 60 });
        first = await computer(cloud, broker, at);
        await noticesSettled(first, at);
        second = await computer(cloud, broker, at);
        await noticesSettled(second, at);
      }),
    90_000,
  );

  afterAll(async () => {
    await first?.server.stop();
    await second?.server.stop();
    await cloud?.close();
    await broker?.close();
  });

  it("asks for a ticket naming the channels each computer syncs, and reports them covered", async () => {
    expect(cloud.ticketRequests.length).toBeGreaterThanOrEqual(2);
    for (const channels of cloud.ticketRequests) expect(channels).toContain("starkeep-drive");
    expect((await syncStatus(first.app)).noticeChannels.sort()).toEqual(CHANNELS);
  });

  it("makes no timed exchange while the notice connection holds (SYNC-401)", async () => {
    cloud.clearExchangeLog();
    await sleep(4_000);
    expect(cloud.exchangeLog).toEqual([]);
  });

  it("shows a change from one computer on the other within a few seconds (SYNC-402)", async () => {
    const { record } = await createRecordWithBytes(first.app, { type: "image/jpeg" });
    const id = record.id;
    await eventually(async () => expect(await recordIds(second.app)).toContain(id), {
      timeoutMs: 10_000,
    });
  });

  it("asks for a channel the moment the cloud announces a change there (SYNC-403)", async () => {
    await sleep(1_000);
    cloud.clearExchangeLog();
    await cloud.publishNotice("starkeep-drive", "rows");
    await eventually(() => expect(driveExchanges(cloud).length).toBeGreaterThanOrEqual(2), {
      timeoutMs: 5_000,
    });
  });

  it("drains once more a few seconds after a bytes notice's drain (SYNC-404)", async () => {
    await sleep(1_000);
    cloud.clearExchangeLog();
    await cloud.publishNotice("starkeep-drive", "bytes");
    await eventually(() => expect(driveExchanges(cloud).length).toBeGreaterThanOrEqual(2), {
      timeoutMs: 5_000,
    });
    const afterNotice = driveExchanges(cloud).length;
    await eventually(
      () => expect(driveExchanges(cloud).length).toBeGreaterThanOrEqual(afterNotice + 2),
      { timeoutMs: 12_000 },
    );
  });

  it("brings a change whose notice was lost at the next renewal (SYNC-405)", async () => {
    cloud.setPush({ broker, key: KEY, prefix: PREFIX, ticketSeconds: 60, dropNotices: true });
    try {
      const { record } = await createRecordWithBytes(first.app, { type: "image/jpeg" });
      const id = record.id;
      await sleep(3_000);
      // No notice and no timer: the change waits for the renewal's catch-up.
      expect(await recordIds(second.app)).not.toContain(id);
      await eventually(async () => expect(await recordIds(second.app)).toContain(id), {
        timeoutMs: 45_000,
        intervalMs: 500,
      });
    } finally {
      cloud.setPush({ broker, key: KEY, prefix: PREFIX, ticketSeconds: 60 });
    }
  }, 60_000);

  it("returns to the timer when the notice service drops every connection (SYNC-406)", async () => {
    broker.setRefuseConnects(true);
    try {
      broker.dropAll();
      await sleep(500);
      cloud.clearExchangeLog();
      // Both computers' channels run on the one-second timer again.
      await eventually(() => expect(driveExchanges(cloud).length).toBeGreaterThanOrEqual(4), {
        timeoutMs: 6_000,
      });
    } finally {
      broker.setRefuseConnects(false);
    }
    // Each computer by itself: one computer's renewal holds two connections
    // for a moment, so a count of two can hide a computer without one.
    await Promise.all([reconnectsInItsWindow(first), reconnectsInItsWindow(second)]);
    expect(broker.connectedCount()).toBeGreaterThanOrEqual(2);
    // Room for a computer that the broker refused twice: a window of 120 seconds.
  }, 150_000);
});

describe("a computer and a notice of its own change (R3)", () => {
  const NODE = "own-node";
  let cloud: FakeCloud;
  let broker: FakeNoticeBroker;
  let only: Computer;

  beforeAll(
    () =>
      setUp(90_000, async (at) => {
        at("the broker and the cloud start");
        broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
        cloud = await startFakeCloud();
        // Fifteen-minute tickets, so no renewal's catch-up lands in the test.
        cloud.setPush({ broker, key: KEY, prefix: PREFIX, ticketSeconds: 900 });
        only = await computer(cloud, broker, at, NODE);
        await noticesSettled(only, at);
      }),
    90_000,
  );

  afterAll(async () => {
    await only?.server.stop();
    await cloud?.close();
    await broker?.close();
  });

  it("skips a notice that names this computer as the origin, and asks on another's", async () => {
    cloud.clearExchangeLog();
    await cloud.publishNotice("starkeep-drive", "rows", NODE);
    await sleep(3_000);
    expect(driveExchanges(cloud)).toEqual([]);
    await cloud.publishNotice("starkeep-drive", "rows", "another-node");
    await eventually(() => expect(driveExchanges(cloud).length).toBeGreaterThanOrEqual(1), {
      timeoutMs: 5_000,
    });
  }, 30_000);
});

describe("a computer whose notice connection holds on fifteen-minute tickets", () => {
  let cloud: FakeCloud;
  let broker: FakeNoticeBroker;
  let only: Computer;

  beforeAll(
    () =>
      setUp(90_000, async (at) => {
        at("the broker and the cloud start");
        broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
        cloud = await startFakeCloud();
        // No renewal's catch-up lands in these tests, so only a notice or a
        // channel's own timer starts an exchange.
        cloud.setPush({ broker, key: KEY, prefix: PREFIX, ticketSeconds: 900 });
        only = await computer(cloud, broker, at);
        await noticesSettled(only, at);
      }),
    90_000,
  );

  afterAll(async () => {
    await only?.server.stop();
    await cloud?.close();
    await broker?.close();
  });

  it("asks once more after an exchange during which a notice arrived", async () => {
    // The running exchange may have read its tables before the change, and
    // this computer keeps no timer while its notice connection holds.
    cloud.latency.exchangeDelayMs = 1_500;
    try {
      cloud.clearExchangeLog();
      await cloud.publishNotice("starkeep-drive", "rows");
      await sleep(700);
      expect(driveExchanges(cloud)).toEqual([]);
      await cloud.publishNotice("starkeep-drive", "rows");
      await eventually(() => expect(driveExchanges(cloud)).toHaveLength(2), { timeoutMs: 6_000 });
      await sleep(2_500);
      expect(driveExchanges(cloud)).toHaveLength(2);
    } finally {
      cloud.latency.exchangeDelayMs = 0;
    }
  }, 30_000);

  it("backs off on its timer while one channel's exchanges fail, and waits for notices again once one succeeds (SYNC-027)", async () => {
    const attempts = () =>
      cloud.appRequestLog.filter((line) => line === "POST /apps/testapp/sync/exchange").length;
    cloud.failures.exchangesOn.add("testapp");
    let failed: number;
    try {
      const before = attempts();
      cloud.clearExchangeLog();
      await cloud.publishNotice("testapp", "rows", "another-node");
      // One exchange on the notice, then the timer's retries after two and
      // six seconds, with no further notice.
      await eventually(() => expect(attempts() - before).toBeGreaterThanOrEqual(3), {
        timeoutMs: 12_000,
        intervalMs: 250,
      });
      failed = attempts();
      // The other channel keeps waiting for its notices meanwhile.
      expect(driveExchanges(cloud)).toEqual([]);
    } finally {
      cloud.failures.exchangesOn.delete("testapp");
    }
    // The next retry succeeds, and the channel leaves its timer.
    await eventually(
      () => expect(cloud.exchangeLog.some((e) => e.appId === "testapp")).toBe(true),
      { timeoutMs: 20_000, intervalMs: 250 },
    );
    await sleep(1_000);
    const settled = attempts();
    expect(settled).toBeGreaterThan(failed);
    await sleep(4_000);
    expect(attempts()).toBe(settled);
  }, 60_000);

  it("tries again on its timer after the cloud could not read an app's table", async () => {
    const exchanges = () => cloud.exchangeLog.filter((e) => e.appId === "testapp").length;
    const lastError = async () =>
      (await syncStatus(only.app)).perApp.find((e) => e.appId === "testapp")?.lastError;
    cloud.clearExchangeLog();
    cloud.failures.unreadableTablesOf.add("testapp");
    try {
      const res = await only.app.fetch("/app-data/db/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row: { note_id: "unread", body: "hi" } }),
      });
      expect(res.status).toBeLessThan(300);
      // One sync takes three rounds: the pull, the shipment and its repeat.
      await eventually(() => expect(exchanges()).toBeGreaterThanOrEqual(3), { timeoutMs: 5_000 });
      await eventually(async () => expect(await lastError()).toMatch(/could not read/), {
        timeoutMs: 5_000,
      });
    } finally {
      cloud.failures.unreadableTablesOf.delete("testapp");
    }
    // No notice comes, and the computer still finds out that the cloud reads again.
    await eventually(async () => expect(await lastError()).toBeNull(), { timeoutMs: 20_000 });
  }, 60_000);

  it('tries again on its timer after "Sync now" met an app\'s table that the cloud could not read', async () => {
    const testapp = async () =>
      (await syncStatus(only.app)).perApp.find((e) => e.appId === "testapp");
    await eventually(async () => expect((await testapp())?.lastError).toBeNull(), {
      timeoutMs: 20_000,
    });
    // The channel has left its timer, so nothing but "Sync now" asks.
    await sleep(2_500);
    cloud.clearExchangeLog();
    await sleep(2_500);
    expect(cloud.exchangeLog).toEqual([]);

    cloud.failures.unreadableTablesOf.add("testapp");
    try {
      const res = await only.app.fetch("/sync/now", { method: "POST" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { complete: boolean }).complete).toBe(false);
      expect((await testapp())?.lastError).toMatch(/could not read/);
    } finally {
      cloud.failures.unreadableTablesOf.delete("testapp");
    }
    await eventually(async () => expect((await testapp())?.lastError).toBeNull(), {
      timeoutMs: 20_000,
    });
  }, 60_000);

  it("sends new rows beside a repair that the cloud refuses, and ends the repair on its timer", async () => {
    const add = async (note_id: string) => {
      const res = await only.app.fetch("/app-data/db/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row: { note_id, body: "hi" } }),
      });
      expect(res.status).toBeLessThan(300);
    };
    const inCloud = () => cloud.appRows("testapp", "notes").map((row) => row["note_id"]);
    await add("lost");
    await add("later");
    await eventually(() => expect(inCloud()).toEqual(expect.arrayContaining(["lost", "later"])));
    await eventually(async () => expect(await lastErrorOf(only.app, "testapp")).toBeNull());

    cloud.db.exec(
      `DELETE FROM "${appSyncableTableName("testapp", "notes")}" WHERE note_id = 'lost'`,
    );
    cloud.failures.refusedRows.add("lost");
    try {
      expect((await only.app.fetch("/sync/verify", { method: "POST" })).status).toBe(200);
      await add("new");
      await eventually(() => expect(inCloud()).toContain("new"), { timeoutMs: 5_000 });
      await eventually(
        async () =>
          expect(await lastErrorOf(only.app, "testapp")).toMatch(/did not take a repair: .*403/),
        { timeoutMs: 5_000 },
      );

      // No notice comes, and the timer brings the second and the third try.
      await eventually(async () => expect(await lastErrorOf(only.app, "testapp")).toBeNull(), {
        timeoutMs: 20_000,
      });
      expect(cloud.failures.refusedPushes).toBe(3);
      await sleep(2_500);
      expect(cloud.failures.refusedPushes).toBe(3);
      expect(inCloud()).not.toContain("lost");
    } finally {
      cloud.failures.refusedRows.clear();
    }
  }, 60_000);

  it("tries a repair again that the cloud refused during a check", async () => {
    const add = async (note_id: string) => {
      const res = await only.app.fetch("/app-data/db/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row: { note_id, body: "hi" } }),
      });
      expect(res.status).toBeLessThan(300);
    };
    const check = async () => {
      const res = await only.app.fetch("/sync/verify", { method: "POST" });
      const { channels } = (await res.json()) as {
        channels: { appId: string; result: Record<string, unknown> | null }[];
      };
      return channels.find((c) => c.appId === "testapp")!.result!;
    };
    const inCloud = () => cloud.appRows("testapp", "notes").map((row) => row["note_id"]);
    // An earlier test ends with a row that the cloud still lacks.
    await check();
    expect(await syncNow(only.app)).toBe(true);
    await add("lost-2");
    await add("later-2");
    await eventually(() =>
      expect(inCloud()).toEqual(expect.arrayContaining(["lost-2", "later-2"])),
    );
    await eventually(async () => expect(await lastErrorOf(only.app, "testapp")).toBeNull());

    cloud.db.exec(
      `DELETE FROM "${appSyncableTableName("testapp", "notes")}" WHERE note_id = 'lost-2'`,
    );
    cloud.failures.refusedRows.add("lost-2");
    cloud.failures.refusedPushes = 0;
    try {
      expect(await check()).toMatchObject({ settled: true, missingAtPeer: 1 });
      // The second check meets the repair on its way, so it syncs first.
      const second = await check();
      expect(second).toMatchObject({ settled: false, missingAtPeer: 0 });
      expect(second).not.toHaveProperty("lastSync");
      expect(await lastErrorOf(only.app, "testapp")).toMatch(/did not take a repair: .*403/);

      // No notice comes, and the timer brings the second and the third try.
      await eventually(async () => expect(await lastErrorOf(only.app, "testapp")).toBeNull(), {
        timeoutMs: 20_000,
      });
      expect(cloud.failures.refusedPushes).toBe(3);
    } finally {
      cloud.failures.refusedRows.clear();
    }
  }, 60_000);

  it("fetches a lost row right after the check that found it, without a notice", async () => {
    const add = async (note_id: string) => {
      const res = await only.app.fetch("/app-data/db/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row: { note_id, body: "hi" } }),
      });
      expect(res.status).toBeLessThan(300);
    };
    const table = `"${appSyncableTableName("testapp", "notes")}"`;
    // An earlier test ends with a row that the cloud still lacks. The counts
    // would hide the loss here behind that one.
    cloud.failures.refusedRows.clear();
    expect((await only.app.fetch("/sync/verify", { method: "POST" })).status).toBe(200);
    expect(await syncNow(only.app)).toBe(true);
    await add("lost-here");
    await add("kept-here");
    await eventually(() =>
      expect(cloud.appRows("testapp", "notes").map((row) => row["note_id"])).toEqual(
        expect.arrayContaining(["lost-here", "kept-here"]),
      ),
    );
    // Nothing is on its way any more, so only the check can start an exchange.
    expect(await syncNow(only.app)).toBe(true);
    await sleep(500);
    const local = new DatabaseSync(join(only.server.starkeepDir, "data.db"));
    try {
      local.exec(`DELETE FROM ${table} WHERE note_id = 'lost-here'`);
      const res = await only.app.fetch("/sync/verify", { method: "POST" });
      expect(await res.json()).toMatchObject({
        channels: expect.arrayContaining([
          { appId: "testapp", error: null, result: expect.objectContaining({ missingLocally: 1 }) },
        ]),
      });
      await eventually(
        () =>
          expect(
            local.prepare(`SELECT note_id FROM ${table} WHERE note_id = 'lost-here'`).all(),
          ).toHaveLength(1),
        { timeoutMs: 5_000 },
      );
    } finally {
      local.close();
    }
  }, 30_000);

  it("starts no sync after a check that found nothing missing", async () => {
    expect(await syncNow(only.app)).toBe(true);
    await sleep(1_000);
    const res = await only.app.fetch("/sync/verify", { method: "POST" });
    const { channels } = (await res.json()) as {
      channels: { result: { missingLocally: number } }[];
    };
    expect(channels.map(({ result }) => result.missingLocally)).toEqual(channels.map(() => 0));
    cloud.clearExchangeLog();
    // Longer than a requested sync waits.
    await sleep(1_500);
    expect(cloud.exchangeLog).toEqual([]);
  }, 30_000);

  it("asks the cloud for an app's rows right after an update of the app", async () => {
    await sleep(500);
    cloud.clearExchangeLog();
    only.app = await installApp(only.server, testAppManifest({ version: "1.1.0" }));
    await eventually(() => expect(cloud.exchangeLog.map((e) => e.appId)).toContain("testapp"), {
      timeoutMs: 5_000,
    });
  }, 30_000);

  it("syncs the channels after one whose repair the cloud refuses", async () => {
    const inCloud = async (id: string) => (await cloud.adapter.get(id as StarkeepId)) !== null;
    const { record: lost } = await createRecordWithBytes(only.app, { type: "image/jpeg" });
    const { record: later } = await createRecordWithBytes(only.app, { type: "image/jpeg" });
    await eventually(async () => expect(await inCloud(later.id)).toBe(true));
    await eventually(async () => expect(await lastErrorOf(only.app, "starkeep-drive")).toBeNull());

    cloud.db.exec(`DELETE FROM "${LOCAL_TABLES.records}" WHERE id = '${lost.id}'`);
    cloud.failures.refusedRows.add(lost.id);
    cloud.failures.refusedPushes = 0;
    try {
      expect((await only.app.fetch("/sync/verify", { method: "POST" })).status).toBe(200);
      cloud.clearExchangeLog();
      // Drive's channel goes first in "Sync now", and the app's channel follows.
      expect(await syncNow(only.app)).toBe(false);
      expect(cloud.failures.refusedPushes).toBe(1);
      expect(await lastErrorOf(only.app, "starkeep-drive")).toMatch(/403/);
      expect(await lastErrorOf(only.app, "testapp")).toBeNull();
      const order = cloud.exchangeLog.map((e) => e.appId);
      expect(order.lastIndexOf("testapp")).toBeGreaterThan(order.indexOf("starkeep-drive"));

      // Drive's own new photo goes out beside the refused repair.
      const { record: added } = await createRecordWithBytes(only.app, { type: "image/jpeg" });
      await eventually(async () => expect(await inCloud(added.id)).toBe(true), {
        timeoutMs: 5_000,
      });
      await eventually(
        async () => expect(await lastErrorOf(only.app, "starkeep-drive")).toBeNull(),
        { timeoutMs: 20_000 },
      );
      expect(cloud.failures.refusedPushes).toBe(3);
      expect(await inCloud(lost.id)).toBe(false);
    } finally {
      cloud.failures.refusedRows.clear();
    }
  }, 60_000);

  it('waits for notices again once "Sync now" succeeds after a failed one', async () => {
    cloud.failures.exchangesOn.add("testapp");
    try {
      // Pressed three times during one failure.
      await Promise.all([1, 2, 3].map(() => syncNow(only.app)));
      expect(await lastErrorOf(only.app, "testapp")).not.toBeNull();
    } finally {
      cloud.failures.exchangesOn.delete("testapp");
    }
    expect(await syncNow(only.app)).toBe(true);
    await sleep(200);
    cloud.clearExchangeLog();
    await sleep(5_000);
    expect(cloud.exchangeLog).toEqual([]);
  }, 30_000);

  it('starts no timer beside an exchange that waited for a failed "Sync now" and succeeded', async () => {
    cloud.failures.unreadableTablesOf.add("testapp");
    cloud.latency.exchangeDelayMs = 500;
    try {
      cloud.clearExchangeLog();
      const pressed = syncNow(only.app);
      // Drive's channel goes first, so the app's exchange runs after its entry.
      await eventually(() => expect(driveExchanges(cloud)).toHaveLength(1), { intervalMs: 20 });
      await sleep(100);
      await cloud.publishNotice("testapp", "rows", "another-node");
      expect(await pressed).toBe(false);
      cloud.failures.unreadableTablesOf.delete("testapp");
      cloud.clearExchangeLog();
      await eventually(async () => expect(await lastErrorOf(only.app, "testapp")).toBeNull());
      await sleep(5_000);
      expect(cloud.exchangeLog).toHaveLength(1);
    } finally {
      cloud.failures.unreadableTablesOf.delete("testapp");
      cloud.latency.exchangeDelayMs = 0;
    }
  }, 30_000);

  it('retries an exchange that failed while "Sync now" waited for uploads', async () => {
    cloud.latency.presignDelayMs = 4_000;
    try {
      await createRecordWithBytes(only.app, { type: "image/jpeg" });
      await sleep(300);
      cloud.clearExchangeLog();
      let waiting = true;
      const pressed = syncNow(only.app).finally(() => (waiting = false));
      await eventually(() => expect(driveExchanges(cloud)).not.toEqual([]), { intervalMs: 20 });
      await sleep(400);
      cloud.failures.exchangesOn.add("starkeep-drive");
      await cloud.publishNotice("starkeep-drive", "rows", "another-node");
      await eventually(
        async () => expect(await lastErrorOf(only.app, "starkeep-drive")).not.toBeNull(),
        { intervalMs: 50 },
      );
      expect(waiting).toBe(true);
      await pressed;
      expect(await lastErrorOf(only.app, "starkeep-drive")).not.toBeNull();
    } finally {
      cloud.failures.exchangesOn.delete("starkeep-drive");
      cloud.latency.presignDelayMs = 0;
    }
    // No notice comes again, so only the channel's timer brings the change.
    await eventually(async () => expect(await lastErrorOf(only.app, "starkeep-drive")).toBeNull(), {
      timeoutMs: 20_000,
    });
  }, 60_000);

  it('resumes on its timer once the cloud updates, after "Sync now" found it older (SYNC-076)', async () => {
    cloud.platform.syncProtocolVersion = SYNC_PROTOCOL_VERSION - 1;
    try {
      expect(await syncNow(only.app)).toBe(false);
      expect((await syncStatus(only.app)).updateRequired).toBe("cloud");
    } finally {
      cloud.platform.syncProtocolVersion = SYNC_PROTOCOL_VERSION;
    }
    // The closed gate asks the cloud's health once a minute.
    await eventually(async () => expect((await syncStatus(only.app)).updateRequired).toBeNull(), {
      timeoutMs: 75_000,
      intervalMs: 500,
    });
  }, 90_000);

  it("holds the drains of a burst of bytes notices, and fetches once the burst's gap ends (SYNC-423)", async () => {
    await sleep(8_000);
    cloud.clearExchangeLog();
    await cloud.publishNotice("starkeep-drive", "bytes");
    await eventually(() => expect(driveExchanges(cloud).length).toBeGreaterThanOrEqual(1), {
      timeoutMs: 3_000,
      intervalMs: 100,
    });
    await sleep(800);
    const afterFirst = driveExchanges(cloud).length;
    // Five more bytes notices a second apart, as the cloud's throttle sends
    // them during an import: the computer drains none of them at once.
    for (let i = 0; i < 5; i += 1) {
      await sleep(1_000);
      await cloud.publishNotice("starkeep-drive", "bytes");
    }
    await sleep(500);
    expect(driveExchanges(cloud).length).toBe(afterFirst);
    // The held drain comes ten seconds after the first one.
    await eventually(() => expect(driveExchanges(cloud).length).toBeGreaterThan(afterFirst), {
      timeoutMs: 8_000,
      intervalMs: 250,
    });
  }, 40_000);

  it("resumes on its timer once an older cloud updates, without a notice (SYNC-076)", async () => {
    cloud.platform.syncProtocolVersion = SYNC_PROTOCOL_VERSION - 1;
    try {
      await cloud.publishNotice("starkeep-drive", "rows", "another-node");
      await eventually(
        async () => expect((await syncStatus(only.app)).updateRequired).toBe("cloud"),
        {
          timeoutMs: 10_000,
        },
      );
    } finally {
      cloud.platform.syncProtocolVersion = SYNC_PROTOCOL_VERSION;
    }
    cloud.clearExchangeLog();
    // The closed gate asks the cloud's health once a minute; the channel's
    // timer, not a notice or a renewal, brings the next exchange.
    await eventually(() => expect(driveExchanges(cloud).length).toBeGreaterThanOrEqual(1), {
      timeoutMs: 75_000,
      intervalMs: 500,
    });
    expect((await syncStatus(only.app)).updateRequired).toBeNull();
    // Open again, the covered channel waits for notices instead of its timer.
    await sleep(1_500);
    cloud.clearExchangeLog();
    await sleep(3_000);
    expect(driveExchanges(cloud)).toEqual([]);
  }, 120_000);
});

describe.each([
  ["a cloud that offers no notices", "none"],
  ["a cloud whose ticket route answers 404", "no-ticket"],
  ["a notice service that refuses the connection", "refused"],
] as const)("a computer with %s", (_label, situation) => {
  let cloud: FakeCloud;
  let broker: FakeNoticeBroker | null = null;
  let only: Computer;

  beforeAll(
    () =>
      setUp(60_000, async (at) => {
        at("the broker and the cloud start");
        cloud = await startFakeCloud();
        if (situation !== "none") {
          broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
          cloud.setPush({
            broker,
            key: KEY,
            prefix: PREFIX,
            ticketNotFound: situation === "no-ticket",
          });
          broker.setRefuseConnects(situation === "refused");
        }
        only = await computer(cloud, broker, at);
      }),
    60_000,
  );

  afterAll(async () => {
    await only?.server.stop();
    await cloud?.close();
    await broker?.close();
  });

  it("keeps asking on its timer (SYNC-010, SYNC-400, SYNC-408)", async () => {
    // Past the notice connection's start-up delay of up to ten seconds.
    await sleep(11_000);
    cloud.clearExchangeLog();
    await sleep(3_500);
    // One exchange a second on each channel, with room for a slow runner.
    expect(driveExchanges(cloud).length).toBeGreaterThanOrEqual(2);
    if (situation === "none") expect(cloud.ticketRequests).toEqual([]);
    if (situation === "refused") expect(broker!.connectedCount()).toBe(0);
  }, 30_000);
});
