/**
 * A browser copy's change notices (STA-353): the leader's worker asks the ticket route through the
 * browser branch, connects to the testkit's fake notice broker and asks the
 * leader for a round on each notice. The page runs as one visible tab, and a
 * common record that the fake cloud receives stands in for a row another
 * device changed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openOfflineData, type OfflineData } from "../../src/browser/client.js";
import { DICE_MANIFEST } from "./fixture.js";

const workerUrl = new URL("../../src/browser/worker.ts", import.meta.url);
const open: OfflineData[] = [];

/** How many rounds that a worker asked for have ended: a catch-up's, or a notice's. */
let askedRoundsEnded = 0;

class CountingWorker extends Worker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options);
    const post = this.postMessage.bind(this);
    this.postMessage = ((message: { type?: string }) => {
      if (message?.type === "round-done") askedRoundsEnded += 1;
      post(message);
    }) as Worker["postMessage"];
  }
}
globalThis.Worker = CountingWorker;

/** The fake broker listens on loopback without TLS. */
const NOTICE_BROKER_URL = "ws://{endpoint}/mqtt";

async function client(roundEveryMs: number): Promise<OfflineData> {
  const c = await openOfflineData({
    manifest: DICE_MANIFEST,
    basePath: "/apps/dice",
    proxyPath: "api/local-data",
    workerUrl,
    roundEveryMs,
    noticeBrokerUrl: NOTICE_BROKER_URL,
    // No start-up delay, so each test connects at once.
    noticeRandom: 0,
  });
  open.push(c);
  return c;
}

async function until(check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * A copy whose connection's catch-up round ended, three seconds after SUBACK
 * or later on a slow machine. The default timer of ten minutes leaves only a
 * notice or a write to start the next round.
 */
async function caughtUp(roundEveryMs = 600_000): Promise<OfflineData> {
  const before = askedRoundsEnded;
  const c = await client(roundEveryMs);
  await until(() => c.status === "offline-ready");
  await until(() => askedRoundsEnded > before);
  return c;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function post(path: string, body: unknown): Promise<void> {
  const res = await fetch(`/__stand-in-cloud/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
}

/** Offer change notices, or not; `ticketStatus` answers the ticket route instead of the fake cloud. */
async function push(
  on: boolean,
  over: { ticketSeconds?: number; ticketStatus?: number } = {},
): Promise<void> {
  await post("push", { on, ...over });
}

async function brokerState(): Promise<{ connected: number; connects: number }> {
  const res = await fetch("/__stand-in-cloud/notices");
  return (await res.json()) as { connected: number; connects: number };
}

/** A common record in the cloud, as another device's upload leaves it, with no notice. */
async function seeded(): Promise<string> {
  const res = await fetch("/__stand-in-cloud/record", { method: "POST" });
  return ((await res.json()) as { id: string }).id;
}

/** What the stand-in cloud saw since `since`: exchanges, key registrations and ticket requests. */
async function seen(since: number): Promise<Array<{ path: string; channel: string | null }>> {
  const res = await fetch("/__stand-in-cloud/exchanges");
  const body = (await res.json()) as {
    seen: Array<{ at: number; path: string; channel: string | null }>;
  };
  return body.seen.filter((e) => e.at >= since);
}

/** The exchanges on each channel and the ticket requests since `since`. */
async function counts(since: number): Promise<{ app: number; drive: number; tickets: number }> {
  const all = await seen(since);
  const exchanges = all.filter((e) => e.path.endsWith("/sync/exchange"));
  return {
    app: exchanges.filter((e) => e.channel === null).length,
    drive: exchanges.filter((e) => e.channel === "starkeep-drive").length,
    tickets: all.filter((e) => e.path.endsWith("/push/ticket")).length,
  };
}

const shows = (c: OfflineData, recordId: string) => async () =>
  (await c.fetch(`data/records/${recordId}`)).status === 200;

/** Make the page's tab hidden or visible, as switching tabs does. */
function tabVisible(visible: boolean): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (visible ? "visible" : "hidden"),
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(async () => {
  tabVisible(true);
  await push(true);
});

afterEach(async () => {
  for (const c of open.splice(0)) {
    try {
      if (c.status === "offline-ready") await c.signOut({ discardPending: true });
    } finally {
      c.close();
    }
  }
  await fetch("/__stand-in-cloud/signed-in", {
    method: "POST",
    body: JSON.stringify({ signedIn: true }),
  });
  await push(false);
  tabVisible(true);
});

describe("an offline copy with change notices", () => {
  it("shows a record another device added within seconds of its notice, with no round on the timer (SYNC-409)", async () => {
    const c = await caughtUp();
    const recordId = await seeded();
    await sleep(1_000);
    expect(await shows(c, recordId)()).toBe(false);
    await post("notice", { channel: "starkeep-drive", kind: "rows" });
    await until(shows(c, recordId), 5_000);
  });

  it("runs a round on a bytes notice, and one more a few seconds later", async () => {
    await caughtUp();
    const since = Date.now();
    await post("notice", { channel: "starkeep-drive", kind: "bytes" });
    await until(async () => (await counts(since)).drive >= 1, 5_000);
    // The trailing round follows seven seconds after the first ends.
    await until(async () => (await counts(since)).drive >= 2, 12_000);
  });

  it("runs no round for the notice of its own change", async () => {
    const c = await caughtUp();
    const asked = askedRoundsEnded;
    const since = Date.now();
    const res = await c.fetch("app-data/db/scores", {
      method: "POST",
      body: JSON.stringify({ row: { id: `own-${crypto.randomUUID()}`, points: 1 } }),
    });
    expect(res.status).toBeLessThan(300);
    // The round two seconds after the write sends the row, and the cloud's
    // notice for it names this copy as its origin.
    await until(() => c.pendingChanges() === 0, 10_000);
    await sleep(2_000);
    // Every round exchanges once on Drive's channel, so a round for the
    // notice would show as a second Drive exchange. The app's channel may
    // take more than one exchange in the round that sends the row.
    expect((await counts(since)).drive).toBe(1);
    expect(askedRoundsEnded).toBe(asked);
  });

  it("asks for changes only once per channel per ticket renewal while idle (SYNC-410)", async () => {
    // Tickets of eight seconds renew about every four; a timer of half a
    // second would run some twenty rounds in the ten seconds.
    await push(true, { ticketSeconds: 8 });
    await caughtUp(500);
    const since = Date.now();
    await sleep(10_000);
    const { app, drive, tickets } = await counts(since);
    expect(tickets).toBeGreaterThanOrEqual(2);
    // One catch-up per ticket, and one more for a ticket asked just before.
    expect(app).toBeLessThanOrEqual(tickets + 1);
    expect(drive).toBeLessThanOrEqual(tickets + 1);
  });

  it("closes its notice connection while no tab shows, and opens it again when one shows", async () => {
    const c = await client(500);
    await until(() => c.status === "offline-ready");
    await until(async () => (await brokerState()).connected === 1);
    tabVisible(false);
    // The copy counts as hidden one round and five seconds after its last visible tab.
    await until(async () => (await brokerState()).connected === 0, 10_000);
    const recordId = await seeded();
    tabVisible(true);
    await until(async () => (await brokerState()).connected === 1, 10_000);
    // The new connection's catch-up brings what changed while hidden.
    await until(shows(c, recordId), 10_000);
  });

  it("brings a change within a round when the round its notice asked for fails (SYNC-426)", async () => {
    const c = await caughtUp(500);
    const recordId = await seeded();
    const asked = askedRoundsEnded;
    // A throttled cloud answers the notice's round with a 503.
    await post("fail-exchanges", { count: 1 });
    await post("notice", { channel: "starkeep-drive", kind: "rows" });
    await until(() => askedRoundsEnded > asked, 5_000);
    await until(shows(c, recordId), 5_000);
  });

  it("runs one more round after a round during which a notice arrived", async () => {
    // Ten minutes between rounds on the timer, so only the notice asks.
    const c = await caughtUp();
    await post("hold-exchanges", { ms: 2_000 });
    const since = Date.now();
    try {
      const slow = c.sync();
      await until(async () => (await counts(since)).drive >= 1);
      await post("notice", { channel: "starkeep-drive", kind: "rows" });
      await slow;
      expect((await counts(since)).drive).toBe(1);
    } finally {
      await post("hold-exchanges", { ms: 0 });
    }
    await until(async () => (await counts(since)).drive === 2, 5_000);
  });

  it("sends a change made while a slow round runs within a round (SYNC-427)", async () => {
    const c = await caughtUp(500);
    await post("hold-exchanges", { ms: 4_000 });
    try {
      const since = Date.now();
      const slow = c.sync();
      // The round exchanged on the app's channel before the write, and still
      // waits on Drive's when the write asks for its own round.
      await until(async () => (await counts(since)).drive >= 1);
      const res = await c.fetch("app-data/db/scores", {
        method: "POST",
        body: JSON.stringify({ row: { id: `slow-${crypto.randomUUID()}`, points: 1 } }),
      });
      expect(res.status).toBeLessThan(300);
      await slow;
    } finally {
      await post("hold-exchanges", { ms: 0 });
    }
    expect(c.pendingChanges()).toBe(1);
    await until(() => c.pendingChanges() === 0, 5_000);
  });

  it("opens its notice connection at once in a visible tab that takes the copy over", async () => {
    // Longer than the wait below, so only the takeover opens the connection.
    const roundEveryMs = 6_000;
    const first = await client(roundEveryMs);
    await until(() => first.status === "offline-ready");
    await until(async () => (await brokerState()).connected === 1);
    const second = await client(roundEveryMs);
    await until(() => second.status === "offline-ready");
    // Past the time a copy with no visible tab keeps its connection.
    await sleep(roundEveryMs + 6_000);
    first.close();
    const { connects } = await brokerState();
    await until(async () => (await brokerState()).connects > connects, 4_000);
  });

  it("registers its key once when the first round and the first ticket request need it at the same time", async () => {
    const since = Date.now();
    await post("hold-keys", { ms: 1_000 });
    try {
      await caughtUp();
    } finally {
      await post("hold-keys", { ms: 0 });
    }
    const registrations = (await seen(since)).filter((e) => e.path.endsWith("/browser-key"));
    expect(registrations).toHaveLength(1);
  });
});

describe("an offline copy without change notices (SYNC-068)", () => {
  /** Opens a copy against the cloud `push` set up, and expects its rounds and one ticket request. */
  async function expectRoundsWithoutNotices(): Promise<void> {
    const since = Date.now();
    const c = await client(500);
    await until(() => c.status === "offline-ready");
    expect(await c.sync()).toBe("complete");
    const recordId = await seeded();
    await until(shows(c, recordId), 5_000);
    await sleep(2_000);
    expect((await counts(since)).tickets).toBe(1);
    expect((await brokerState()).connected).toBe(0);
  }

  it("keeps its rounds when a cloud that offers none answers 404 on the ticket route, and asks again only later", async () => {
    await push(false);
    await expectRoundsWithoutNotices();
  });

  it("keeps its rounds when a cloud from before notices answers 403 on the ticket route, and asks again only later", async () => {
    await push(true, { ticketStatus: 403 });
    await expectRoundsWithoutNotices();
  });
});
