/**
 * Change notices on a computer (STA-353), end to end on one machine: two
 * local data servers signed in to one fake cloud that offers notices through
 * the aedes-backed fake broker, and a third against a cloud without them.
 *
 * The idle timer runs every second here, so a channel that kept its timer
 * shows up in the cloud's exchange log at once.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SYNC_PROTOCOL_VERSION } from "@starkeep/protocol-primitives";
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

/** A local data server on `cloud`, with notices through `broker` when given. */
async function computer(cloud: FakeCloud, broker: FakeNoticeBroker | null, nodeId?: string) {
  const server = await startLocalDataServer({
    config: {
      apiGatewayUrl: cloud.url,
      pullIntervalMs: 1_000,
      pushDebounceMs: 50,
      ...(nodeId ? { nodeId } : {}),
    },
    ...(broker ? { env: { STARKEEP_NOTICE_BROKER_URL: broker.url } } : {}),
  });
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

async function updateRequired(app: InstalledApp): Promise<string | null> {
  const res = await app.fetch("/sync/status");
  return ((await res.json()) as { updateRequired: string | null }).updateRequired;
}

describe("two computers with change notices", () => {
  let cloud: FakeCloud;
  let broker: FakeNoticeBroker;
  let first: { server: LocalDataServer; app: InstalledApp };
  let second: { server: LocalDataServer; app: InstalledApp };

  beforeAll(async () => {
    broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
    cloud = await startFakeCloud();
    // Sixty-second tickets renew about every thirty seconds.
    cloud.setPush({ broker, key: KEY, prefix: PREFIX, ticketSeconds: 60 });
    first = await computer(cloud, broker);
    second = await computer(cloud, broker);
    // Each computer connects within ten seconds of start-up and runs its
    // catch-up three seconds after SUBACK.
    await eventually(() => expect(broker.connectedCount()).toBe(2), { timeoutMs: 30_000 });
    await sleep(3_500);
  }, 90_000);

  afterAll(async () => {
    await first?.server.stop();
    await second?.server.stop();
    await cloud?.close();
    await broker?.close();
  });

  it("asks for a ticket naming the channels each computer syncs, and reports them covered", async () => {
    expect(cloud.ticketRequests.length).toBeGreaterThanOrEqual(2);
    for (const channels of cloud.ticketRequests) expect(channels).toContain("starkeep-drive");
    const status = (await (await first.app.fetch("/sync/status")).json()) as {
      noticeChannels: string[];
    };
    expect(status.noticeChannels.sort()).toEqual(["starkeep-drive", "testapp"]);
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
    // The computers reconnect within the first reconnect's thirty seconds.
    await eventually(() => expect(broker.connectedCount()).toBe(2), {
      timeoutMs: 40_000,
      intervalMs: 500,
    });
  }, 60_000);
});

describe("a computer and a notice of its own change (R3)", () => {
  const NODE = "own-node";
  let cloud: FakeCloud;
  let broker: FakeNoticeBroker;
  let only: { server: LocalDataServer; app: InstalledApp };

  beforeAll(async () => {
    broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
    cloud = await startFakeCloud();
    // Fifteen-minute tickets, so no renewal's catch-up lands in the test.
    cloud.setPush({ broker, key: KEY, prefix: PREFIX, ticketSeconds: 900 });
    only = await computer(cloud, broker, NODE);
    await eventually(() => expect(broker.connectedCount()).toBe(1), { timeoutMs: 30_000 });
    await sleep(3_500);
  }, 90_000);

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
  let only: { server: LocalDataServer; app: InstalledApp };

  beforeAll(async () => {
    broker = await startFakeNoticeBroker({ key: KEY, prefix: PREFIX });
    cloud = await startFakeCloud();
    // No renewal's catch-up lands in these tests, so only a notice or a
    // channel's own timer starts an exchange.
    cloud.setPush({ broker, key: KEY, prefix: PREFIX, ticketSeconds: 900 });
    only = await computer(cloud, broker);
    await eventually(() => expect(broker.connectedCount()).toBe(1), { timeoutMs: 30_000 });
    await sleep(3_500);
  }, 90_000);

  afterAll(async () => {
    await only?.server.stop();
    await cloud?.close();
    await broker?.close();
  });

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
      await eventually(async () => expect(await updateRequired(only.app)).toBe("cloud"), {
        timeoutMs: 10_000,
      });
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
    expect(await updateRequired(only.app)).toBeNull();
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
  let only: { server: LocalDataServer; app: InstalledApp };

  beforeAll(async () => {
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
    only = await computer(cloud, broker);
  }, 60_000);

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
