/**
 * The supervisor's two lifecycle promises, asserted directly.
 *
 * Both were failing quietly in ways the `/sync/*` e2e cannot see, because both
 * are about what happens to channels *other* than the one being observed.
 *
 *   - `stop()` cleared the timers and called it done. A tick's drain is a whole
 *     `sync()` with no `maxRounds`, so a drain in progress kept issuing requests
 *     and kept writing `sync_state` after the supervisor was nominally down —
 *     plausibly the leaking test process filed in `71a97ef`.
 *   - Every request carries this machine's device token, and a machine that
 *     is not signed in starts no engine at all rather than a loop of refusals.
 *
 * Assembled in-process rather than through a server subprocess: both cases are
 * about the supervisor's own control flow, and a subprocess would only let us
 * observe them through a status endpoint that reports the same thing either way.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  SYNC_PROTOCOL_VERSION,
  createDataRecord,
  createHLCClock,
  type CloudTokenSource,
} from "@starkeep/protocol-primitives";
import {
  MockDatabaseAdapter,
  MockObjectStorageAdapter,
  type RawDatabase,
} from "@starkeep/storage-adapter";
import { createChangeNotifier } from "../../../../packages/sync-engine/src/change-notifier.js";
import {
  desktopSyncFetch,
  createSyncSupervisor,
  DRIVE_APP_ID,
  type AppRegistryEntry,
  type SyncSupervisor,
} from "../../sync-supervisor.js";
import type {
  AppSyncableApplier,
  AppSyncableNamespaceStore,
  ScanCapableApplier,
  SyncStateStore,
  Watermarks,
} from "../../../../packages/sync-engine/src/types.js";
import type { StarkeepSdk } from "../../../../packages/sdk/src/types.js";

/** Just enough registry and sync state for an engine to be built. */
function registryDb(rows: Array<{ appId: string }>): RawDatabase {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE platform_app_registry (
      app_id TEXT PRIMARY KEY, name TEXT, version TEXT, tier TEXT,
      manifest TEXT, status TEXT, hmac_secret TEXT,
      installed_at TEXT, updated_at TEXT
    )`);
  // The per-app sync-state store prepares its statements against this at
  // construction, so an engine cannot even be built without it.
  db.exec(`
    CREATE TABLE sync_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    )`);
  for (const row of rows) {
    db.prepare(
      `INSERT INTO platform_app_registry
         (app_id, name, version, tier, manifest, status, hmac_secret, installed_at, updated_at)
       VALUES (?, ?, '1.0.0', 'community', '{}', 'active', ?, '2026-08-04', '2026-08-04')`,
    ).run(row.appId, row.appId, null);
  }
  return db as unknown as RawDatabase;
}

/**
 * Answer the sync version check at once, as a cloud on this version does. A
 * round waits for the check, and these tests observe rounds.
 */
function answersHealth(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.url !== "/health") return false;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "ok", syncProtocolVersion: SYNC_PROTOCOL_VERSION }));
  return true;
}

const emptyNamespaces: AppSyncableNamespaceStore = { get: () => null, list: () => [] };

const noopApplier = {
  async apply() {},
  async scanSince() {
    return { rows: [], hasMore: false, truncated: {} };
  },
  async getNodeWatermarks() {
    return {};
  },
  async bucketDigest() {
    return [];
  },
} as unknown as AppSyncableApplier & ScanCapableApplier;

function memorySyncState(): SyncStateStore {
  const maps: Record<string, Watermarks> = { own: {}, peer: {}, repair: {}, inbound: {} };
  return {
    async getWatermarks() {
      return maps["own"]!;
    },
    async setWatermarks(w) {
      maps["own"] = w;
    },
    async getPeerWatermarks() {
      return maps["peer"]!;
    },
    async setPeerWatermarks(w) {
      maps["peer"] = w;
    },
    async getRepairFloors() {
      return maps["repair"]!;
    },
    async setRepairFloors(w) {
      maps["repair"] = w;
    },
    async getInboundFloors() {
      return maps["inbound"]!;
    },
    async setInboundFloors(w) {
      maps["inbound"] = w;
    },
    async getByteWatermarks() {
      return maps["bytes"] ?? null;
    },
    async setByteWatermarks(w) {
      maps["bytes"] = w;
    },
    async getPeerByteWatermarks() {
      return maps["peerBytes"] ?? null;
    },
    async setPeerByteWatermarks(w) {
      maps["peerBytes"] = w;
    },
    async getHlcClockState() {
      return null;
    },
    async setHlcClockState() {},
  };
}

let supervisor: SyncSupervisor | null = null;

afterEach(async () => {
  await supervisor?.stop();
  supervisor = null;
});

async function build(options: {
  readonly apps: Array<{ appId: string }>;
  readonly exchangeIntervalMs?: number;
  readonly cloudUrl?: string;
  /**
   * What the registry reports as installed, if it has to change during a test.
   * Defaults to `apps` — the registry row itself stays put, because an
   * uninstall the supervisor is meant to notice is a change in what is
   * *listed*, not a row disappearing out from under a signer.
   */
  readonly installed?: () => Array<{ appId: string }>;
  /** This machine's sign-in. Defaults to a signed-in machine; null is one nobody has signed in. */
  readonly tokens?: CloudTokenSource | null;
  /** Whether somebody is signed in, if it has to change during a test. */
  readonly signedIn?: () => boolean;
  /** Whether the account has common data. Defaults to yes. */
  readonly librarySyncs?: () => boolean;
  /** Writes to the local store before any engine starts. */
  readonly seed?: (db: MockDatabaseAdapter) => Promise<unknown>;
}) {
  const databaseAdapter = new MockDatabaseAdapter();
  const localObjectStorage = new MockObjectStorageAdapter();
  await databaseAdapter.init();
  await options.seed?.(databaseAdapter);
  await localObjectStorage.init();
  const localDb = registryDb([{ appId: DRIVE_APP_ID }, ...options.apps]);
  const listInstalledApps = (): AppRegistryEntry[] =>
    (options.installed ? options.installed() : options.apps).map((a) => ({
      appId: a.appId,
      status: "active",
    }));

  const sdk = {
    clock: createHLCClock({ nodeId: "L" }),
    changeNotifier: createChangeNotifier(),
  } as unknown as StarkeepSdk;

  return createSyncSupervisor({
    sdk,
    databaseAdapter,
    localObjectStorage,
    localDb,
    // Nothing listens here. Every exchange fails, which is exactly the steady
    // state these cases care about — the question is which engines exist and
    // whether they are still running, not whether they succeed.
    cloudUrl: options.cloudUrl ?? "http://127.0.0.1:1",
    listInstalledApps,
    namespaceStore: emptyNamespaces,
    appApplier: noopApplier,
    underlyingSyncStateStore: memorySyncState(),
    exchangeIntervalMs: options.exchangeIntervalMs ?? 600_000,
    nudgeDebounceMs: 5,
    getTokenSource: () => {
      if (options.signedIn?.() === false) return null;
      return options.tokens === undefined ? testTokens : options.tokens;
    },
    ...(options.librarySyncs ? { librarySyncs: options.librarySyncs } : {}),
  });
}

/** A signed-in test machine's token source. */
const testTokens: CloudTokenSource = { current: async () => "id-token-test" };

describe("a machine that is not signed in", () => {
  it("starts no channel, rather than a loop of refused requests", async () => {
    supervisor = await build({ apps: [{ appId: "aaa-app" }], tokens: null });
    supervisor.start();
    expect(supervisor.status().perApp).toEqual([]);
    supervisor.rescan();
    expect(supervisor.status().perApp).toEqual([]);
  });
});

describe("stop() during a drain", () => {
  it("waits for the round in flight instead of leaving it running", async () => {
    // Test 17. Observed at the cloud rather than at the supervisor, because
    // "nothing is still running" is a claim about requests that have not come
    // back yet — and the old `stop()`, which only cleared timers, would leave
    // one in flight and resolve anyway.
    let inFlight = 0;
    let served = 0;
    const server = createServer((req, res) => {
      if (answersHealth(req, res)) return;
      inFlight += 1;
      // Slow enough that stop() lands while a round is genuinely mid-request.
      setTimeout(() => {
        served += 1;
        inFlight -= 1;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "nope" }));
      }, 120);
      req.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      supervisor = await build({
        apps: [{ appId: "aaa-app" }],
        exchangeIntervalMs: 5,
        cloudUrl: `http://127.0.0.1:${port}`,
      });
      supervisor.start();
      // Wait for a request to be on the wire. A slow runner can take longer
      // than any fixed delay to send the first one.
      await vi.waitFor(
        () =>
          expect(inFlight, "a round should be in flight for this to mean anything").toBeGreaterThan(
            0,
          ),
        { timeout: 10_000, interval: 2 },
      );

      await supervisor.stop();

      expect(inFlight, "stop() resolved with a round still on the wire").toBe(0);
      expect(supervisor.status().syncPaused).toBe(true);
      expect(supervisor.status().perApp).toEqual([]);

      // And nothing rearms: no further requests after it returned.
      const settled = served;
      await new Promise((r) => setTimeout(r, 120));
      expect(served, "a stopped supervisor kept exchanging").toBe(settled);
      supervisor = null;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});

describe("a cloud that has never answered its health check", () => {
  it("gets no round, and the failed check shows as the sync error until the cloud answers", async () => {
    let up = false;
    const requests: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      if (up && answersHealth(req, res)) return;
      if (req.url !== "/health") requests.push(req.url ?? "");
      res.writeHead(up ? 500 : 503).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const failed = "The cloud did not answer its health check: HTTP 503.";
    try {
      supervisor = await build({
        apps: [{ appId: "aaa-app" }],
        exchangeIntervalMs: 5,
        cloudUrl: `http://127.0.0.1:${port}`,
      });
      supervisor.start();
      await vi.waitFor(() => expect(supervisor!.status().lastError).toBe(failed), {
        timeout: 10_000,
        interval: 2,
      });
      expect(await supervisor.exchangeAll()).toMatchObject({ complete: false });
      await supervisor.resume();
      expect(supervisor.status()).toMatchObject({ lastError: failed, updateRequired: null });
      expect(requests).toEqual([]);

      up = true;
      supervisor.kick();
      await vi.waitFor(() => expect(requests).not.toEqual([]), { timeout: 10_000, interval: 2 });
    } finally {
      await supervisor?.stop();
      supervisor = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});

describe("a cloud that answers and keeps no row", () => {
  it("gets the rows twice for each sync, and the status names the changes until it keeps them", async () => {
    let keeps = false;
    let position = {};
    let pushes = 0;
    let requests = 0;
    const server = createServer((req, res) => {
      if (answersHealth(req, res)) return;
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests += 1;
        const rows = (JSON.parse(body || "{}").records ?? []) as Array<{ updatedAt: object }>;
        if (rows.length > 0) pushes += 1;
        if (keeps && rows.length > 0) position = { L: rows.at(-1)!.updatedAt };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            records: [],
            labels: [],
            appSyncableRows: [],
            responderWatermarks: position,
            responderByteWatermarks: {},
            // It always has more to send, as beside a file that never downloads.
            hasMore: !keeps,
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const waiting = "Some changes on this computer do not reach the cloud.";
    try {
      supervisor = await build({
        apps: [],
        cloudUrl: `http://127.0.0.1:${port}`,
        seed: (db) =>
          db.put(
            createDataRecord(
              {
                type: "@test/note",
                originAppId: "aaa-app",
                contentHash: "sha256:note",
                objectStorageKey: "",
                mimeType: "application/octet-stream",
                sizeBytes: 0,
              },
              createHLCClock({ nodeId: "L" }),
            ),
          ),
      });
      supervisor.start();
      await vi.waitFor(() => expect(supervisor!.status().lastError).toBe(waiting), {
        timeout: 10_000,
        interval: 2,
      });
      // One round that pulls, and two that push.
      expect({ pushes, requests }).toEqual({ pushes: 2, requests: 3 });
      // The rest of the channel works, so the computer does not back off.
      expect(supervisor.status().backoffMs).toBe(600_000);
      expect(supervisor.status().lastExchangeAt).not.toBeNull();

      expect(await supervisor.exchangeAll()).toMatchObject({ shipped: 2, complete: false });
      expect({ pushes, requests }).toEqual({ pushes: 4, requests: 6 });
      expect(supervisor.status().lastError).toBe(waiting);

      keeps = true;
      expect(await supervisor.exchangeAll()).toMatchObject({ complete: true });
      expect(supervisor.status()).toMatchObject({ lastError: null });
    } finally {
      await supervisor?.stop();
      supervisor = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});

describe("rescan() dropping an app during its drain", () => {
  it("stops that app's channel and leaves the others running", async () => {
    // N8.3. `stop()` had this covered through `paused`; `rescan()` did not.
    // Clearing an entry's timers stops the *next* tick and says nothing about
    // the drain running right now — and a tick's drain is a whole `sync()` with
    // no `maxRounds`. So uninstalling an app left its `sync()` issuing requests
    // against a channel that no longer existed and writing `sync_state` rows
    // for an app that was gone.
    //
    // Observed at the cloud, like the `stop()` case above and for the same
    // reason: "nothing is still running for this app" is a claim about requests,
    // and the supervisor's own status reports the entry as absent either way.
    const requests: string[] = [];
    const server = createServer((req, res) => {
      if (answersHealth(req, res)) return;
      requests.push(req.url ?? "");
      setTimeout(() => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "nope" }));
      }, 40);
      req.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const forApp = (appId: string) => requests.filter((u) => u.includes(`/apps/${appId}/`)).length;

    let installed = [{ appId: "aaa-app" }, { appId: "bbb-app" }];
    try {
      supervisor = await build({
        apps: [{ appId: "aaa-app" }, { appId: "bbb-app" }],
        installed: () => installed,
        exchangeIntervalMs: 5,
        cloudUrl: `http://127.0.0.1:${port}`,
      });
      supervisor.start();
      await vi.waitFor(
        () =>
          expect(
            forApp("bbb-app"),
            "the dropped app must be busy for this to mean anything",
          ).toBeGreaterThan(0),
        { timeout: 10_000, interval: 2 },
      );

      // Uninstall, the way a registry-change handler does it.
      installed = [{ appId: "aaa-app" }];
      supervisor.rescan();
      expect(supervisor.status().perApp.map((p) => p.appId)).not.toContain("bbb-app");

      // One round may still be on the wire when rescan returns — it is
      // synchronous by contract and cannot await the drain. What it must do is
      // make that drain the *last* one.
      await new Promise((r) => setTimeout(r, 120));
      const settled = forApp("bbb-app");
      await new Promise((r) => setTimeout(r, 200));
      expect(forApp("bbb-app"), "the uninstalled app kept draining").toBe(settled);

      // …and the app that is still installed is unaffected, so this is a
      // targeted stop rather than everything grinding to a halt. Polled rather
      // than slept on: every exchange here fails, so the survivor's backoff is
      // growing and a fixed window would be racing it.
      const others = forApp("aaa-app");
      const deadline = Date.now() + 5_000;
      while (forApp("aaa-app") === others && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(forApp("aaa-app"), "the surviving app stopped syncing too").toBeGreaterThan(others);
      // The dropped one made no progress across that whole window either.
      expect(forApp("bbb-app")).toBe(settled);
    } finally {
      await supervisor?.stop();
      supervisor = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});

describe("the timer of an app dropped during its drain", () => {
  it("does not start again once that drain ends", async () => {
    const intervalMs = 54_321;
    const held: Array<() => void> = [];
    const server = createServer((req, res) => {
      if (answersHealth(req, res)) return;
      req.resume();
      const refuse = () => res.writeHead(500, { "Content-Type": "application/json" }).end("{}");
      if ((req.url ?? "").includes("/apps/bbb-app/")) held.push(refuse);
      else refuse();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    let installed = [{ appId: "bbb-app" }];
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      supervisor = await build({
        apps: installed,
        installed: () => installed,
        exchangeIntervalMs: intervalMs,
        cloudUrl: `http://127.0.0.1:${port}`,
      });
      supervisor.start();
      // Drive's channel has failed and waits on its timer, and the app's drain runs.
      const idleTimers = () =>
        timers.mock.calls.filter(
          ([, ms]) => ms !== undefined && ms >= intervalMs && ms % intervalMs === 0,
        ).length;
      await vi.waitFor(
        () => {
          expect(held).toHaveLength(1);
          expect(supervisor!.status().perApp[0]!.lastError).not.toBeNull();
        },
        { timeout: 10_000, interval: 2 },
      );
      await new Promise((r) => setImmediate(r));
      const before = idleTimers();
      installed = [];
      supervisor.rescan();
      held[0]!();
      await supervisor.stopAppAndDrain("bbb-app");
      await new Promise((r) => setTimeout(r, 50));
      expect(idleTimers()).toBe(before);
    } finally {
      timers.mockRestore();
      await supervisor?.stop();
      supervisor = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});

describe("stopAppAndDrain()", () => {
  // Deleting an app's data clears its watermarks. A drain that `rescan()` left
  // running would write them back after the deletion, so the deletion waits on
  // this until nothing the app's engine started is still on the wire.
  it("resolves only after the drain rescan() left running has finished", async () => {
    let bbbInFlight = 0;
    const server = createServer((req, res) => {
      if (answersHealth(req, res)) return;
      const forBbb = (req.url ?? "").includes("/apps/bbb-app/");
      if (forBbb) bbbInFlight += 1;
      setTimeout(() => {
        if (forBbb) bbbInFlight -= 1;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "nope" }));
      }, 150);
      req.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    let installed = [{ appId: "bbb-app" }];
    try {
      supervisor = await build({
        apps: [{ appId: "bbb-app" }],
        installed: () => installed,
        exchangeIntervalMs: 5,
        cloudUrl: `http://127.0.0.1:${port}`,
      });
      supervisor.start();
      const deadline = Date.now() + 5_000;
      while (bbbInFlight === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(bbbInFlight, "a round should be in flight for this to mean anything").toBeGreaterThan(
        0,
      );

      installed = [];
      supervisor.rescan();
      await supervisor.stopAppAndDrain("bbb-app");
      expect(bbbInFlight, "stopAppAndDrain resolved with a round still on the wire").toBe(0);
    } finally {
      await supervisor?.stop();
      supervisor = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it("resolves at once for an app with no engine", async () => {
    supervisor = await build({ apps: [] });
    supervisor.start();
    await supervisor.stopAppAndDrain("never-installed");
  });
});

describe("the library of an account that gets and loses common data (STA-634)", () => {
  const APP = "aaa-app";
  let hasCommonData = true;
  let installed = [{ appId: APP }];
  let signedIn = true;

  /** A cloud that holds each exchange until the test releases its channel. */
  async function holdingCloud() {
    const waiting: Array<{ channel: string; answer: () => void }> = [];
    const served: string[] = [];
    const inFlight: Record<string, number> = {};
    const peak: Record<string, number> = {};
    /** The channels whose exchanges wait for {@link release}. */
    const held = new Set<string>();
    const server = createServer((req, res) => {
      req.resume();
      if (answersHealth(req, res)) return;
      const channel = req.url!.split("/")[2]!;
      served.push(channel);
      inFlight[channel] = (inFlight[channel] ?? 0) + 1;
      peak[channel] = Math.max(peak[channel] ?? 0, inFlight[channel]);
      const answer = () => {
        inFlight[channel]! -= 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            records: [],
            labels: [],
            responderWatermarks: {},
            responderByteWatermarks: {},
            hasMore: false,
          }),
        );
      };
      if (held.has(channel)) waiting.push({ channel, answer });
      else answer();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return {
      url: `http://127.0.0.1:${port}`,
      held,
      peak,
      requests: (channel: string) => served.filter((one) => one === channel).length,
      release(channel: string) {
        held.delete(channel);
        for (const one of waiting.splice(0)) {
          if (one.channel === channel) one.answer();
          else waiting.push(one);
        }
      },
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }
  type HoldingCloud = Awaited<ReturnType<typeof holdingCloud>>;
  let cloud: HoldingCloud;

  const runs = () => supervisor!.status().perApp.map(({ appId }) => appId);
  const setCommonData = (holds: boolean) => {
    hasCommonData = holds;
    supervisor!.rescan();
  };
  const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 2 });
  const aMoment = () => new Promise((resolve) => setTimeout(resolve, 150));
  /** The library asks nothing further, once the round that ran has ended. */
  const sendsNoMore = async () => {
    const before = cloud.requests(DRIVE_APP_ID);
    await aMoment();
    expect(cloud.requests(DRIVE_APP_ID)).toBe(before);
  };

  async function start(initially: boolean) {
    cloud = await holdingCloud();
    hasCommonData = initially;
    installed = [{ appId: APP }];
    signedIn = true;
    supervisor = await build({
      signedIn: () => signedIn,
      apps: installed,
      installed: () => installed,
      cloudUrl: cloud.url,
      librarySyncs: () => hasCommonData,
    });
  }
  afterEach(async () => {
    for (const channel of [DRIVE_APP_ID, APP]) cloud.release(channel);
    await supervisor?.stop();
    supervisor = null;
    await cloud.close();
  });

  it("starts the apps alone without common data, and the library with it", async () => {
    await start(false);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(APP)).toBeGreaterThan(0));
    await aMoment();
    expect(runs()).toEqual([APP]);
    expect(cloud.requests(DRIVE_APP_ID)).toBe(0);
    expect(supervisor!.status()).toMatchObject({
      library: { syncs: false, reason: "no-common-data" },
      lastError: null,
    });
    expect(supervisor!.cloudReplicaProbe()).toBeNull();

    setCommonData(true);
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBeGreaterThan(0));
    expect(supervisor!.status().library).toEqual({ syncs: true });
    expect(supervisor!.cloudReplicaProbe()).not.toBeNull();
  });

  it("stops the library alone when common data goes", async () => {
    await start(true);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBeGreaterThan(0));
    setCommonData(false);
    expect(runs()).toEqual([APP]);
    expect(supervisor!.cloudReplicaProbe()).toBeNull();
    await aMoment();
    const before = cloud.requests(DRIVE_APP_ID);
    await supervisor!.exchangeAll();
    expect(cloud.requests(DRIVE_APP_ID)).toBe(before);
    expect(supervisor!.status().lastError).toBeNull();
  });

  it("starts the next engine only once the last round of the old one has ended", async () => {
    await start(true);
    cloud.held.add(DRIVE_APP_ID);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBe(1));
    for (const holds of [false, true, false, true]) setCommonData(holds);
    await aMoment();
    expect(runs()).toEqual([APP]);
    expect(cloud.requests(DRIVE_APP_ID)).toBe(1);
    expect((await supervisor!.exchangeAll()).complete).toBe(false);

    cloud.release(DRIVE_APP_ID);
    // The old round may send more requests of its own before it ends.
    await waitFor(() => expect(runs()).toEqual([APP, DRIVE_APP_ID]));
    const before = cloud.requests(DRIVE_APP_ID);
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBeGreaterThan(before));
    expect(cloud.peak[DRIVE_APP_ID]).toBe(1);
  });

  it("starts no engine after common data went again during the wait", async () => {
    await start(true);
    cloud.held.add(DRIVE_APP_ID);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBe(1));
    for (const holds of [false, true, false]) setCommonData(holds);
    cloud.release(DRIVE_APP_ID);
    await aMoment();
    expect(runs()).toEqual([APP]);
    await sendsNoMore();
  });

  it("stops for good while an engine waits for its start", async () => {
    await start(true);
    cloud.held.add(DRIVE_APP_ID);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBe(1));
    setCommonData(false);
    setCommonData(true);
    let stopped = false;
    const stopping = supervisor!.stop().then(() => (stopped = true));
    await aMoment();
    expect(stopped, "stop() left the last round of the old engine running").toBe(false);
    cloud.release(DRIVE_APP_ID);
    await stopping;
    expect(runs(), "an engine started after stop()").toEqual([]);
    await sendsNoMore();
  });

  it("starts one engine for a person who signs out and in again during the wait", async () => {
    await start(true);
    cloud.held.add(DRIVE_APP_ID);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBe(1));
    setCommonData(false);
    setCommonData(true);
    // As the server does it at a sign-out and at the next sign-in.
    signedIn = false;
    supervisor!.pause();
    const signInAgain = () => {
      signedIn = true;
      supervisor!.start();
      void supervisor!.resume();
    };
    signInAgain();
    await aMoment();
    expect(runs()).toEqual([APP]);

    signedIn = false;
    supervisor!.pause();
    cloud.release(DRIVE_APP_ID);
    await aMoment();
    expect(runs()).toEqual([APP]);
    signInAgain();
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBeGreaterThan(1));
    expect(runs()).toEqual([APP, DRIVE_APP_ID]);
    expect(cloud.peak[DRIVE_APP_ID]).toBe(1);
  });

  it("sends nothing of a library that comes back while sync is paused, until it resumes", async () => {
    await start(true);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(DRIVE_APP_ID)).toBeGreaterThan(0));
    await aMoment();
    supervisor!.pause();
    setCommonData(false);
    await aMoment();
    setCommonData(true);
    await sendsNoMore();
    const before = cloud.requests(DRIVE_APP_ID);
    await supervisor!.resume();
    expect(cloud.requests(DRIVE_APP_ID)).toBeGreaterThan(before);
  });

  it("owes nothing on a computer whose sync never started", async () => {
    await start(true);
    signedIn = false;
    supervisor!.start();
    expect(await supervisor!.exchangeAll()).toMatchObject({ complete: true });
    expect(await supervisor!.exchangeAll({ rowsFor: APP })).toMatchObject({ perApp: [] });
  });

  it("starts an app that comes back during its last round only once that round has ended", async () => {
    await start(false);
    cloud.held.add(APP);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(APP)).toBe(1));
    const setInstalled = (is: boolean) => {
      installed = is ? [{ appId: APP }] : [];
      supervisor!.rescan();
    };
    for (const is of [false, true, false, true]) setInstalled(is);
    await aMoment();
    expect(runs()).toEqual([]);
    expect(cloud.requests(APP)).toBe(1);
    expect((await supervisor!.exchangeAll()).complete).toBe(false);
    expect((await supervisor!.exchangeAll({ rowsFor: APP })).perApp).toEqual([
      { appId: DRIVE_APP_ID, rowsComplete: false },
      { appId: APP, rowsComplete: false },
    ]);

    cloud.release(APP);
    await waitFor(() => expect(runs()).toEqual([APP]));
    const before = cloud.requests(APP);
    await waitFor(() => expect(cloud.requests(APP)).toBeGreaterThan(before));
    expect(cloud.peak[APP]).toBe(1);
  });

  it("starts no app after stop(), although it waited for its last round", async () => {
    await start(false);
    cloud.held.add(APP);
    supervisor!.start();
    await waitFor(() => expect(cloud.requests(APP)).toBe(1));
    installed = [];
    supervisor!.rescan();
    installed = [{ appId: APP }];
    supervisor!.rescan();
    const stopping = supervisor!.stop();
    cloud.release(APP);
    await stopping;
    expect(runs()).toEqual([]);
  });

  it("answers a sync of the rows with an entry for common data that is never complete", async () => {
    await start(false);
    supervisor!.start();
    expect(await supervisor!.exchangeAll({ rowsFor: APP })).toMatchObject({
      perApp: [
        { appId: DRIVE_APP_ID, rowsComplete: false },
        { appId: APP, rowsComplete: true },
      ],
    });
    // The library's place is this computer alone, so a whole sync waits for nothing.
    expect((await supervisor!.exchangeAll()).complete).toBe(true);
  });
});

describe("the credential on outbound sync", () => {
  /**
   * Every data-plane call carries this machine's device token and nothing
   * else. The token names the person the machine syncs for, so no app secret
   * and no device signature travel.
   *
   * Observed at the wire rather than by reaching into `makeSignerFor`: what
   * matters is the header that arrives, and a signer asserted in isolation can
   * be correct while nothing calls it.
   */
  async function captureRequests() {
    const seen: Array<{
      method: string;
      url: string;
      headers: Record<string, string | string[] | undefined>;
      body: Buffer;
    }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers: { ...req.headers },
          body: Buffer.concat(chunks),
        });
        if (answersHealth(req, res)) return;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "nope" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return { seen, port, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it("sends the device token alone, on every channel", async () => {
    // The device-token branch is chosen by the token arriving with no app
    // signature, so a signed-in machine must send none.
    const cap = await captureRequests();
    const tokens: CloudTokenSource = { current: async () => "id-token-1" };
    try {
      supervisor = await build({
        apps: [{ appId: "aaa-app" }],
        exchangeIntervalMs: 5,
        cloudUrl: `http://127.0.0.1:${cap.port}`,
        tokens,
      });
      supervisor.start();
      const channels = () => new Set(cap.seen.map((r) => r.url.split("/")[2]));
      await vi.waitFor(
        () => {
          expect(channels()).toContain(DRIVE_APP_ID);
          expect(channels()).toContain("aaa-app");
        },
        { timeout: 10_000, interval: 2 },
      );

      // The sync version gate reads the cloud's root health, which is no
      // channel and asks for no credential (STA-295).
      const onChannels = cap.seen.filter((r) => r.url !== "/health");
      for (const { method, url, headers } of onChannels) {
        expect(headers["x-starkeep-user-token"], `${method} ${url}`).toBe("id-token-1");
        expect(headers["x-starkeep-app-sig"]).toBeUndefined();
      }
    } finally {
      await supervisor?.stop();
      supervisor = null;
      await cap.close();
    }
  }, 20_000);
});

it("disables redirect copies only for streamed desktop PUTs", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  try {
    const body = new ReadableStream();
    const headers = { "Content-Length": "3221225472", "x-amz-checksum-sha256": "signed" };
    const init = {
      method: "PUT",
      body,
      headers,
      duplex: "half",
      signal: new AbortController().signal,
    };
    await desktopSyncFetch("https://bucket.test/object", init);
    expect(fetchSpy).toHaveBeenCalledWith("https://bucket.test/object", {
      ...init,
      redirect: "error",
    });
    await desktopSyncFetch("https://channel.test/health");
    expect(fetchSpy).toHaveBeenLastCalledWith("https://channel.test/health", undefined);
  } finally {
    fetchSpy.mockRestore();
  }
});
