/**
 * Fake cloud responder for Tier-1 sync tests.
 *
 * Stands in for the real cloud-data-server: real exchange semantics (the same
 * in-process transport the engine test-suite trusts, over real SQLite + FS
 * storage) behind the same per-app HTTP surface the local-data-server's
 * supervisor talks to — `POST /apps/{appId}/sync/exchange` plus the
 * presign/file endpoints `HttpObjectStorageAdapter` expects. Auth is accepted
 * unconditionally; HMAC correctness is covered by the app-client/server
 * contract tests, not here.
 *
 * Channel split mirrors production:
 *   - `/apps/starkeep-drive/*` — common records only (syncCommonRecords=true),
 *     and `POST /apps/<app>/sync/exchange` with `X-Starkeep-Sync-Channel:
 *     starkeep-drive`, as a browser's offline copy sends it.
 *   - `/apps/<other>/*`        — that app's app-specific rows only.
 *
 * App-specific rows only apply if the app is "cloud-installed" first via
 * `installApp()` (which reuses the real installer against the cloud-side DB,
 * the honest analogue of the DSQL DDL step).
 *
 * Auth is accepted unconditionally *unless* a per-app secret is registered via
 * `setAppSecret(appId, secret)` — then every `/apps/{appId}/*` request (except
 * `/health`) is HMAC-verified exactly as the real cloud verifier does
 * (cloud-data-server/api-handler.ts → validateAppHmac), so a test can exercise
 * the LDS `/cloud/data/*` proxy and the sync signer against a real signature
 * check rather than a rubber stamp.
 */

import type { RawDatabase } from "@starkeep/storage-adapter";
import type { FakeSharedEntries } from "./fake-shared-entries.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHLCClock,
  appSyncableObjectKey,
  contentHashFromDataRecordObjectKey,
  AUTH_CONFIG_ROUTE,
  DEPLOYMENT_SETTINGS_ROUTE,
  DEVICE_ACCOUNT_ROUTE,
  SYNC_PROTOCOL_VERSION,
  isSyncClientRequest,
  SYNC_VERSION_HEADER,
  UPGRADING_BODY,
  UPGRADING_RETRY_AFTER_SECONDS,
  readSyncVersion,
  syncVersionRefusal,
  APP_NOT_ALLOWED,
  NO_COMMON_DATA,
  NO_COMMON_DATA_MESSAGE,
  appNotAllowedMessage,
  FIELD_HLCS_COLUMN,
  LOCAL_TABLES,
  type AnyRecord,
  type DeploymentSettings,
} from "@starkeep/protocol-primitives";
import { sha256HexToBase64 } from "@starkeep/storage-adapter";
import {
  FAKE_DATA_GROUP,
  createFakePool,
  FAKE_COGNITO_DOMAIN,
  FAKE_DEVICE_CLIENT_ID,
  FAKE_POOL_ID,
  FAKE_POOL_REGION,
  type FakePool,
} from "./fake-pool.js";
import { createAppSpecificFactory, stampUnstampedOriginals } from "@starkeep/common-data-api";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  SqliteDatabaseAdapter,
  SqliteAppSyncableNamespaceStore,
  SqliteAppSyncableApplier,
  appSyncableTableName,
  sqliteCompiler,
} from "@starkeep/storage-sqlite";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { FsObjectStorageAdapter } from "@starkeep/storage-fs";
import {
  createInProcessSyncTransport,
  createLibrarySettings,
  roomBeside,
  type SyncTransport,
  type SyncExchangeRequest,
} from "@starkeep/sync-engine";
import { installLocal, uninstallLocal, type InstallLocalResult } from "@starkeep/admin-installer";
import { canonicalSignedPath, APP_SIG_MAX_SKEW_MS } from "@starkeep/app-client";
import {
  MAX_TICKET_CHANNELS,
  PUSH_TICKET_ROUTE,
  TICKET_LIFETIME_SECONDS,
  buildChangeNotice,
  encodeChangeNotice,
  encodeNoticeTicket,
  isNoticeChannelId,
  noticeClientIdPrefix,
  noticeTopic,
  noticeTopicRoot,
} from "@starkeep/protocol-primitives";
import type { FakeNoticeBroker } from "./fake-notice-broker.js";
import { getFreePort } from "./local-data-server.js";

/** The largest reply that the function of the real cloud sends. */
const FUNCTION_REPLY_MAX_BYTES = 6 * 1024 * 1024;

export interface FakeCloudExchangeLogEntry {
  readonly appId: string;
  readonly at: number;
  /** Counts from the requester's payload (what the local side shipped up). */
  readonly inRecords: number;
  readonly inAppRows: number;
  /** Counts from the response (what the cloud shipped down). */
  readonly outRecords: number;
  readonly outAppRows: number;
  /** The changes in the part about shared entries, or null without the part. */
  readonly inSharedChanges: number | null;
}

/**
 * Artificial slowness, so a test can observe what happens *during* a sync.
 *
 * Without it every exchange completes within the same tick and a drain is
 * never in flight when anything else arrives — which makes the whole class of
 * "a nudge landed mid-drain" questions untestable, and those are exactly the
 * questions a supervisor that now runs multi-round drains has to answer.
 */
export interface FakeCloudLatency {
  /** Milliseconds to hold each /sync/exchange before answering it. */
  exchangeDelayMs: number;
  /** Milliseconds to hold each batch of upload presigns before answering it. */
  presignDelayMs: number;
}

export interface FakeCloudFailures {
  /** Fail this many upcoming /sync/exchange calls with a 500, then recover. */
  exchanges: number;
  /** While true, every /sync/exchange call fails with a 500. */
  allExchanges: boolean;
  /** Every /sync/exchange call on a channel this set names fails with a 500. */
  exchangesOn: Set<string>;
  /** The marks of these apps' tables do not read. An exchange still answers 200. */
  unreadableTablesOf: Set<string>;
  /** A push that holds a record or an app row with one of these values fails with a 403. */
  refusedRows: Set<string>;
  /** How many pushes `refusedRows` failed. */
  refusedPushes: number;
  /** Fail this many upcoming blob-download presigns (GET path) with a 500. */
  blobGets: number;
  /** Fail this many upcoming blob-upload presigns (PUT path) with a 500. */
  blobPuts: number;
  /** While true, the deployment-settings route answers 503. */
  deploymentSettings: boolean;
  /** The status that the route of a computer's account answers in place of the account. */
  account: number | null;
}

/**
 * What the fake cloud's platform reports (STA-295). Mutate to play a cloud on
 * another sync version, a cloud from before sync versions, or a cloud that its
 * operator's update holds upgrading.
 */
export interface FakeCloudPlatform {
  /**
   * The cloud's sync version, reported on both health routes. Sync exchanges
   * and file requests that name another version get 426. Null plays a cloud
   * from before sync versions: no health field and no refusal.
   */
  syncProtocolVersion: number | null;
  /** While true, every app route except health answers 503 "upgrading". */
  upgrading: boolean;
  /**
   * While true, the cloud is from before apps without common data (STA-634). It
   * refuses every request of a computer whose account has no common data, and
   * has no route for a computer's account.
   */
  computersNeedCommonData: boolean;
}

/**
 * The one user the fake cloud serves. Every key it builds carries this
 * segment, and its default account signs in as this user, so a local data
 * server that syncs with it binds its library to this user.
 */
export const FAKE_CLOUD_USER_ID = "test-user";

/**
 * The account every fake cloud's pool holds from the start, for
 * {@link FAKE_CLOUD_USER_ID}. The test harness signs a local data server in
 * with it whenever the server has a cloud, as a person signs a machine in.
 */
export const FAKE_CLOUD_ACCOUNT = {
  email: "owner@example.com",
  password: "Owner-password-1",
} as const;

export interface FakeCloud {
  url: string;
  port: number;
  /** Temp dir holding the cloud-side SQLite DB and blob store. */
  dir: string;
  /** Raw cloud-side DB handle for direct assertions. */
  db: RawDatabase;
  /** The cloud-side database, for seeding common records and reading their labels. */
  adapter: SqliteDatabaseAdapter;
  /**
   * "Cloud-install" an app: registers it and creates its syncable tables in
   * the cloud-side DB so its per-app channel applies incoming rows.
   */
  installApp(manifest: unknown): InstallLocalResult;
  uninstallApp(appId: string): void;
  /** All exchanges served, in order. */
  exchangeLog: FakeCloudExchangeLogEntry[];
  /** The key of every blob PUT the stand-in S3 stored, in order. */
  blobPutLog: string[];
  /** Every request on an app's routes except health, as `<method> <path>`, refused ones included. */
  appRequestLog: string[];
  clearExchangeLog(): void;
  /** Mutate to inject failures; counters self-decrement as they fire. */
  failures: FakeCloudFailures;
  /** Mutate to slow exchanges down; see {@link FakeCloudLatency}. */
  latency: FakeCloudLatency;
  /** Mutate to change the cloud's sync version or hold it upgrading; see {@link FakeCloudPlatform}. */
  platform: FakeCloudPlatform;
  /**
   * The most exchanges this app ever had in flight here at once.
   *
   * The direct observable for "did two drains run on one engine?": one engine
   * serializes its rounds, so anything above 1 means two overlapping loops were
   * driving the same channel — and therefore the same read-modify-write
   * watermark and floor rows.
   */
  peakConcurrentExchanges(appId: string): number;
  /**
   * Limit the apps {@link FAKE_CLOUD_USER_ID}'s account may use, as a cloud
   * operator does (STA-351). Every request for another app gets the real
   * cloud's 403, `APP_NOT_ALLOWED`. Drive's channel stays open, except on the
   * path of a refused app. `"all"`, the start value, lifts the limit, and counts
   * for no app of an account without common data (`pool.setCommonData`). The real
   * cloud keeps an answer for two minutes; this one obeys at once.
   */
  setAccountApps(apps: "all" | readonly string[]): void;
  /**
   * Register the per-app HMAC secret the cloud should verify against. Once set,
   * every `/apps/{appId}/*` request (except `/health`) must carry a valid
   * `X-Starkeep-App-{Id,Sig,Ts}` signature for that secret or it gets a 401 —
   * the same contract the real cloud verifier enforces. Registering a secret
   * that differs from the local registry's reproduces HMAC-secret drift.
   */
  setAppSecret(appId: string, hmacSecret: string): void;
  /**
   * Set the deployment's settings document, as admin-web writes the SSM
   * parameter. Null means none is set. The Drive channel's settings route and
   * the cloud's own stamps read it.
   */
  setDeploymentSettings(settings: DeploymentSettings | null): void;
  /**
   * Offer change notices through `broker` (STA-353): the settings answer a
   * `push` block, the ticket route issues tickets the broker verifies, and an
   * exchange that carried rows publishes one rows notice for its channel.
   * `null` turns the offer off again, and the ticket route answers 404.
   */
  setPush(push: FakeCloudPush | null): void;
  /**
   * Publishes a notice on one of the user's channels, as a cloud write or a
   * landed file does. `origin` names the node whose exchange made the change.
   */
  publishNotice(channelId: string, kind: "rows" | "bytes", origin?: string | null): Promise<void>;
  /** Every ticket request, as the channel list it asked for. */
  ticketRequests: string[][];
  /**
   * The fake user pool behind the device client. It holds
   * {@link FAKE_CLOUD_ACCOUNT} from the start; add more with `pool.addUser`. A
   * local data server reaches it when started with `STARKEEP_COGNITO_ENDPOINT`
   * set to {@link cognitoEndpoint}, which the harness does. The cloud answers
   * `/auth/config` with this pool, and accepts the ID tokens it issues alone,
   * as the real device-token branch does.
   */
  pool: FakePool;
  /** The fake pool's API endpoint. */
  cognitoEndpoint: string;
  /** The fake managed login page's token endpoint. */
  cognitoTokenEndpoint: string;
  /** Common records currently in the cloud DB. */
  commonRecords(): Promise<AnyRecord[]>;
  /** Rows in a cloud-side app-syncable table (empty if table absent). */
  appRows(appId: string, table: string): Array<Record<string, unknown>>;
  /**
   * Write an app-private file directly on the cloud side — as if the
   * cloud-served app had called the broker's presign → upload → register
   * flow. Puts the bytes into cloud storage and writes the `_starkeep_sync_records`
   * index row, so a subsequent exchange ships it down to a local server.
   */
  setAppFile(
    appId: string,
    subKey: string,
    bytes: Buffer | string,
    mimeType?: string,
  ): Promise<{ key: string }>;
  hasBlob(key: string): Promise<boolean>;
  /** The public shares an app's owner routes hold. */
  publicShares(appId: string): FakePublicShare[];
  /** While false, a computer meets a refused connection at the cloud's address. */
  setReachable(reachable: boolean): Promise<void>;
  close(): Promise<void>;
}

/** How the fake cloud offers change notices; see {@link FakeCloud.setPush}. */
export interface FakeCloudPush {
  broker: FakeNoticeBroker;
  /** The ticket key, the same the broker verifies with. */
  key: string;
  /** The deployment's prefix, the same the broker checks. */
  prefix: string;
  /** A ticket's life. Defaults to fifteen minutes. */
  ticketSeconds?: number;
  /** While true, exchanges publish no notice, as a notice service outage. */
  dropNotices?: boolean;
  /** While true, the settings offer notices but the ticket route answers 404. */
  ticketNotFound?: boolean;
}

/** A public share as the owner routes answer it. */
export interface FakePublicShare {
  id: string;
  linkToken: string;
  source: { kind: "label"; key: string; value: string } | { kind: "record"; recordId: string };
  serves: "stand-in" | "original";
  title: string;
  createdAtMs: number;
  expiresAtMs: number | null;
}

export interface FakeCloudOptions {
  /** The one person it serves. {@link FAKE_CLOUD_ACCOUNT} signs in as this person. */
  person?: { readonly id: string; readonly admin?: boolean };
  /** A fixed port, for a process that a person starts. */
  port?: number;
  /** The shared entries of its apps. Without them it answers as a cloud from before them. */
  sharedEntries?: FakeSharedEntries;
}

export async function startFakeCloud(options: FakeCloudOptions = {}): Promise<FakeCloud> {
  const { person = { id: FAKE_CLOUD_USER_ID }, sharedEntries } = options;
  const dir = await mkdtemp(join(tmpdir(), "starkeep-fake-cloud-"));
  const port = options.port ?? (await getFreePort());
  const url = `http://127.0.0.1:${port}`;

  const databaseAdapter = new SqliteDatabaseAdapter({
    path: join(dir, "cloud.db"),
    driver: nodeSqliteDriver,
  });
  await databaseAdapter.init();
  const db = databaseAdapter.getRawDatabase();
  const objectStorage = new FsObjectStorageAdapter({ basePath: join(dir, "objects") });
  await objectStorage.init();

  const clock = createHLCClock({ nodeId: `fake-cloud-${port}`, wallClockFunction: Date.now });
  // The deployment's settings, as the SSM parameter would hold them. The cloud
  // always knows the value: the document, or the defaults. See
  // `createLibrarySettings` in sync-engine.
  let deploymentSettings: DeploymentSettings | null = null;
  let push: FakeCloudPush | null = null;
  const ticketRequests: string[][] = [];

  async function publishNotice(
    channelId: string,
    kind: "rows" | "bytes",
    origin: string | null = null,
  ): Promise<void> {
    if (!push || push.dropNotices) return;
    await push.broker.publish(
      noticeTopic(push.prefix, person.id, channelId),
      encodeChangeNotice(buildChangeNotice(kind, null, origin)),
    );
  }
  const librarySettings = createLibrarySettings({
    read: async () => deploymentSettings,
    cloudConfigured: () => false,
  });
  const namespaceStore = new SqliteAppSyncableNamespaceStore(db);
  const applier = new SqliteAppSyncableApplier(db, namespaceStore);
  // Lets tests originate an app-private file write on the cloud side (as the
  // cloud-served app would via the broker), so it can sync down to a local.
  const appFactory = createAppSpecificFactory({
    namespace: namespaceStore,
    applier,
    fileStorage: objectStorage,
    clock,
    userId: () => person.id,
  });

  const exchangeLog: FakeCloudExchangeLogEntry[] = [];
  const blobPutLog: string[] = [];
  const appRequestLog: string[] = [];
  const latency: FakeCloudLatency = { exchangeDelayMs: 0, presignDelayMs: 0 };
  const inFlightExchanges = new Map<string, number>();
  const peakExchanges = new Map<string, number>();
  const failures: FakeCloudFailures = {
    exchanges: 0,
    allExchanges: false,
    exchangesOn: new Set(),
    unreadableTablesOf: new Set(),
    refusedRows: new Set(),
    refusedPushes: 0,
    blobGets: 0,
    blobPuts: 0,
    deploymentSettings: false,
    account: null,
  };
  const platform: FakeCloudPlatform = {
    syncProtocolVersion: SYNC_PROTOCOL_VERSION,
    upgrading: false,
    computersNeedCommonData: false,
  };
  const health = () =>
    platform.syncProtocolVersion === null
      ? { status: "ok" }
      : { status: "ok", syncProtocolVersion: platform.syncProtocolVersion };

  // Public shares, per app, for the owner's routes below.
  const publicShares = new Map<string, Map<string, FakePublicShare>>();
  const publicSharesFor = (appId: string): Map<string, FakePublicShare> => {
    let shares = publicShares.get(appId);
    if (!shares) publicShares.set(appId, (shares = new Map()));
    return shares;
  };

  // Per-app HMAC secrets. Empty by default (auth rubber-stamped); a test that
  // wants real signature checks registers the app's secret via setAppSecret.
  const appSecrets = new Map<string, string>();

  // The apps the account may use; null for every app.
  let accountApps: ReadonlySet<string> | null = null;

  /**
   * The code of the refusal of an app's own data to this person, or null. The
   * real cloud's `mayUseApp` decides by the same rule.
   */
  const appRefusal = (appId: string, commonData: boolean): string | null => {
    if (accountApps === null) return commonData ? null : NO_COMMON_DATA;
    return accountApps.has(appId) ? null : APP_NOT_ALLOWED;
  };
  /** Whether a path belongs to the app itself, as `asksFor` of the real cloud says. */
  const isAppsOwn = (appId: string, rest: string): boolean =>
    appId !== "starkeep-drive" && !rest.startsWith("/data/");
  /** What a computer asks on Drive's channel about its account, which needs no common data. */
  const ACCOUNT_ROUTES: ReadonlySet<string> = new Set([
    DEPLOYMENT_SETTINGS_ROUTE,
    PUSH_TICKET_ROUTE,
    DEVICE_ACCOUNT_ROUTE,
  ]);

  const pool = createFakePool();
  pool.addUser(FAKE_CLOUD_ACCOUNT.email, FAKE_CLOUD_ACCOUNT.password, { sub: person.id });

  /**
   * Mirror of the real cloud verifier (cloud-data-server/api-handler.ts →
   * validateAppHmac): recompute the HMAC over
   * `${appId}:${METHOD}:${signedPath}:${ts}:` ++ raw body and compare in
   * constant time, after a freshness check on the timestamp. The signed path is
   * the per-app sub-path (everything after `/apps/{appId}`), matching what the
   * LDS proxy and sync signer sign over.
   */
  function verifyAppHmac(
    appId: string,
    method: string,
    subPath: string,
    body: Buffer,
    headers: IncomingMessage["headers"],
    secret: string,
  ): boolean {
    const sig = headers["x-starkeep-app-sig"];
    const ts = headers["x-starkeep-app-ts"];
    if (typeof sig !== "string" || typeof ts !== "string") return false;
    const tsMs = Number(ts);
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > APP_SIG_MAX_SKEW_MS) {
      return false;
    }
    const prefix = Buffer.from(
      `${appId}:${method.toUpperCase()}:${canonicalSignedPath(subPath)}:${tsMs}:`,
      "utf8",
    );
    const input = Buffer.concat([prefix as unknown as Uint8Array, body as unknown as Uint8Array]);
    const expected = createHmac("sha256", secret)
      .update(input as unknown as Uint8Array)
      .digest("hex");
    const sigBuf = Buffer.from(sig, "hex");
    const expBuf = Buffer.from(expected, "hex");
    if (sigBuf.length !== expBuf.length) return false;
    return timingSafeEqual(sigBuf as unknown as Uint8Array, expBuf as unknown as Uint8Array);
  }

  /** All non-paginated common records currently in the cloud DB. */
  async function collectCommonRecords(): Promise<AnyRecord[]> {
    const all: AnyRecord[] = [];
    let cursor: string | undefined = undefined;
    for (;;) {
      const page: { records: AnyRecord[]; nextCursor: string | null; hasMore: boolean } =
        await databaseAdapter.query({
          limit: 500,
          ...(cursor !== undefined ? { cursor } : {}),
        });
      all.push(...page.records);
      if (!page.hasMore || page.nextCursor === null) return all;
      cursor = page.nextCursor;
    }
  }

  // One transport per channel, mirroring the production split: the Drive
  // channel carries common records and nothing app-specific; a per-app channel
  // carries only that app's rows.
  const transports = new Map<string, SyncTransport>();
  // The applier's own scans read the marks through `this`, so they fail too.
  const syncApplier: typeof applier = Object.create(applier);
  syncApplier.getNodeWatermarks = async (appId, table) => {
    if (failures.unreadableTablesOf.has(appId)) throw new Error("injected mark-read failure");
    return applier.getNodeWatermarks(appId, table);
  };

  function transportFor(appId: string): SyncTransport {
    let transport = transports.get(appId);
    if (transport) return transport;
    transport =
      appId === "starkeep-drive"
        ? createInProcessSyncTransport({
            databaseAdapter,
            clock,
            objectStorage,
            syncCommonRecords: true,
            // The real cloud's Drive channel: stamp what a node recorded
            // without knowing the deployment's value, so the reply carries
            // the stamp back.
            onApplied: async ({ records }) => {
              await librarySettings.refresh();
              await stampUnstampedOriginals(
                databaseAdapter,
                records,
                librarySettings.standards(),
                clock,
              );
            },
          })
        : createInProcessSyncTransport({
            databaseAdapter,
            clock,
            objectStorage,
            syncCommonRecords: false,
            appSyncableSource: {
              namespaces: {
                get: (id: string) => namespaceStore.get(id),
                list: () => {
                  const ns = namespaceStore.get(appId);
                  return ns ? [ns] : [];
                },
              },
              applier: syncApplier,
            },
          });
    transports.set(appId, transport);
    return transport;
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  // Presigned-URL stand-in: the "S3" the presign endpoints point at is this
  // same server, unauthenticated, under /__blob/.
  const blobUrl = (key: string) => `${url}/__blob/${encodeURIComponent(key)}`;

  const server: Server = createServer((req, res) => {
    void handle(req, res).catch((err: Error) => {
      sendJson(res, 500, { error: err.message });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = new URL(req.url ?? "/", url).pathname;

    if (pathname === "/health") {
      sendJson(res, 200, health());
      return;
    }

    // The discovery route a signed-out device reads, and the fake pool.
    if (pathname === AUTH_CONFIG_ROUTE && req.method === "GET") {
      sendJson(res, 200, {
        region: FAKE_POOL_REGION,
        userPoolId: FAKE_POOL_ID,
        deviceClientId: FAKE_DEVICE_CLIENT_ID,
        cognitoDomain: FAKE_COGNITO_DOMAIN,
      });
      return;
    }
    // The managed login page's token endpoint. A device reaches it through
    // `STARKEEP_COGNITO_TOKEN_ENDPOINT`, as it reaches the pool's API through
    // `STARKEEP_COGNITO_ENDPOINT`.
    if (pathname === "/oauth2/token" && req.method === "POST") {
      const answer = pool.redeemCode(new URLSearchParams((await readBody(req)).toString("utf8")));
      sendJson(res, answer.status, answer.body);
      return;
    }
    if (pathname === "/cognito/" && req.method === "POST") {
      const target = String(req.headers["x-amz-target"] ?? "").replace(
        "AWSCognitoIdentityProviderService.",
        "",
      );
      const answer = pool.handle(
        target,
        JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>,
      );
      res.writeHead(answer.status, { "Content-Type": "application/x-amz-json-1.1" });
      res.end(JSON.stringify(answer.body));
      return;
    }

    const blobMatch = pathname.match(/^\/__blob\/([^/]+)$/);
    if (blobMatch) {
      const key = decodeURIComponent(blobMatch[1]!);
      if (req.method === "PUT") {
        const bytes = await readBody(req);
        const contentType = req.headers["content-type"];
        // Enforce the pinned checksum the way S3 does — reject, don't store.
        // A content-addressed key MUST carry the header (the real presign binds
        // it into the signature, so omitting it is not a thing a client can get
        // away with), and the body must hash to it.
        const expected = contentHashFromDataRecordObjectKey(key);
        if (expected) {
          const supplied = req.headers["x-amz-checksum-sha256"];
          if (typeof supplied !== "string") {
            sendJson(res, 400, {
              error: `missing x-amz-checksum-sha256 for content-addressed key ${key}`,
            });
            return;
          }
          const actual = createHash("sha256")
            .update(bytes as unknown as Uint8Array)
            .digest("base64");
          if (actual !== supplied || supplied !== sha256HexToBase64(expected)) {
            sendJson(res, 400, {
              error: `BadDigest: body ${actual} vs declared ${supplied} for key ${key}`,
            });
            return;
          }
        }
        await objectStorage.put(key, bytes, {
          contentType: typeof contentType === "string" ? contentType : undefined,
          ...(expected ? { checksumSha256: sha256HexToBase64(expected) } : {}),
        });
        blobPutLog.push(key);
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const file = await objectStorage.get(key);
        if (!file) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": file.contentType ?? "application/octet-stream",
          "Content-Length": String(file.size),
        });
        res.end(Buffer.from(file.data));
        return;
      }
      res.writeHead(405);
      res.end();
      return;
    }

    const appMatch = pathname.match(/^\/apps\/([^/]+)(\/.*)$/);
    if (!appMatch) {
      sendJson(res, 404, { error: `no route: ${req.method} ${pathname}` });
      return;
    }
    const pathAppId = decodeURIComponent(appMatch[1]!);
    const rest = appMatch[2]!;
    // A browser on an app's own address exchanges Drive's channel under the
    // app's path, naming the channel in a header, as the real data server
    // reads it (STA-95). Browser-key signatures are not checked here.
    const channelHeader = req.headers["x-starkeep-sync-channel"];
    const appId =
      rest === "/sync/exchange" && channelHeader === "starkeep-drive"
        ? "starkeep-drive"
        : pathAppId;

    if (rest === "/health") {
      sendJson(res, 200, health());
      return;
    }
    appRequestLog.push(`${req.method} ${pathname}`);
    // The gateway of such a cloud has no such route, so no credential counts.
    if (platform.computersNeedCommonData && rest === DEVICE_ACCOUNT_ROUTE) {
      sendJson(res, 404, { message: "Not Found" });
      return;
    }

    // The real cloud's order: the maintenance flag first, then the sync
    // version gate on the platform's sync routes, before any read or write.
    if (platform.upgrading) {
      res.writeHead(503, {
        "Content-Type": "application/json",
        "Retry-After": String(UPGRADING_RETRY_AFTER_SECONDS),
      });
      res.end(JSON.stringify(UPGRADING_BODY));
      return;
    }
    const header = req.headers[SYNC_VERSION_HEADER.toLowerCase()];
    const sent = typeof header === "string" ? header : undefined;
    if (
      platform.syncProtocolVersion !== null &&
      isSyncClientRequest(req.method ?? "GET", rest, sent)
    ) {
      const device = readSyncVersion(sent);
      if (device !== platform.syncProtocolVersion) {
        res.writeHead(426, {
          "Content-Type": "application/json",
          [SYNC_VERSION_HEADER]: String(platform.syncProtocolVersion),
        });
        res.end(JSON.stringify(syncVersionRefusal(device, platform.syncProtocolVersion)));
        return;
      }
    }

    // Read the body once so it's available both for HMAC verification (signed
    // over the raw bytes) and for the handlers below.
    const rawBody =
      req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
        ? await readBody(req)
        : Buffer.alloc(0);

    // A signed-in device presents the pool's token alone; anything else signs
    // with the app's HMAC. The HMAC check is opt-in per app via setAppSecret
    // (see verifyAppHmac), off by default so rubber-stamp sync tests are
    // unaffected.
    const userTokenHeader = req.headers["x-starkeep-user-token"];
    let commonData = true;
    if (typeof userTokenHeader === "string" && !req.headers["x-starkeep-app-sig"]) {
      // A signed-in device: the pool's token alone, as the real device-token
      // branch accepts it. This cloud serves one user, so the token must be
      // theirs.
      const claims = pool.verify(userTokenHeader);
      if (!claims) {
        sendJson(res, 401, { error: "Invalid or expired device token" });
        return;
      }
      commonData = claims.groups.includes(FAKE_DATA_GROUP);
      const needsCommonData = platform.computersNeedCommonData
        ? true
        : isAppsOwn(appId, rest)
          ? appRefusal(appId, commonData) === NO_COMMON_DATA
          : appId !== "starkeep-drive" || !ACCOUNT_ROUTES.has(rest);
      if (!commonData && needsCommonData) {
        sendJson(res, 403, { error: NO_COMMON_DATA_MESSAGE, code: NO_COMMON_DATA });
        return;
      }
      if (claims.sub !== person.id) {
        sendJson(res, 403, { error: `the fake cloud serves only ${person.id}` });
        return;
      }
    } else {
      const registeredSecret = appSecrets.get(appId);
      if (
        registeredSecret &&
        !verifyAppHmac(appId, req.method ?? "GET", rest, rawBody, req.headers, registeredSecret)
      ) {
        sendJson(res, 401, { error: "Invalid signature" });
        return;
      }
    }

    // After the credential, as in the real cloud. The path names the app the
    // credential belongs to, also when a browser asks for Drive's channel.
    if (accountApps && pathAppId !== "starkeep-drive" && !accountApps.has(pathAppId)) {
      const { sql, parameters } = sqliteCompiler
        .selectFrom(LOCAL_TABLES.appRegistry)
        .select("name")
        .where("app_id", "=", pathAppId)
        .compile();
      const app = db.prepare(sql).get(...parameters) as { name: string } | undefined;
      sendJson(res, 403, {
        error: appNotAllowedMessage(app?.name ?? pathAppId),
        code: APP_NOT_ALLOWED,
      });
      return;
    }

    if (rest === DEVICE_ACCOUNT_ROUTE && req.method === "GET") {
      if (appId !== "starkeep-drive" || userTokenHeader === undefined) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (failures.account !== null) {
        sendJson(res, failures.account, { error: "injected failure of the account" });
        return;
      }
      const installed = new Set(
        (
          db
            .prepare(
              sqliteCompiler.selectFrom(LOCAL_TABLES.appRegistry).select("app_id").compile().sql,
            )
            .all() as { app_id: string }[]
        ).map((row) => row.app_id),
      );
      const apps =
        accountApps === null ? "all" : [...accountApps].filter((id) => installed.has(id));
      sendJson(res, 200, { commonData, apps });
      return;
    }

    if (rest === DEPLOYMENT_SETTINGS_ROUTE && req.method === "GET") {
      if (appId !== "starkeep-drive") {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (failures.deploymentSettings) {
        sendJson(res, 503, { error: "injected settings failure" });
        return;
      }
      sendJson(res, 200, {
        settings: deploymentSettings,
        ...(push
          ? {
              push: {
                v: 1,
                endpoint: push.broker.endpoint,
                authorizer: push.broker.authorizer,
                topicPrefix: noticeTopicRoot(push.prefix),
              },
            }
          : {}),
      });
      return;
    }

    if (rest === PUSH_TICKET_ROUTE && req.method === "POST") {
      if (!push || push.ticketNotFound) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      const asked = (JSON.parse(rawBody.toString("utf8") || "{}") as { channels?: unknown })
        .channels;
      const channels = (Array.isArray(asked) ? asked : [])
        .filter((c): c is string => typeof c === "string" && isNoticeChannelId(c))
        .slice(0, MAX_TICKET_CHANNELS);
      ticketRequests.push(channels);
      // Each channel gets the answer of its own exchange.
      const admitted = channels.filter((c) =>
        c === "starkeep-drive" ? commonData : appRefusal(c, commonData) === null,
      );
      const iat = Math.floor(Date.now() / 1000);
      const exp = iat + (push.ticketSeconds ?? TICKET_LIFETIME_SECONDS);
      const cid = noticeClientIdPrefix(push.prefix, person.id);
      sendJson(res, 200, {
        ticket: encodeNoticeTicket(
          { v: 1, p: push.prefix, lib: person.id, ch: admitted, cid, exp },
          push.key,
        ),
        iat,
        exp,
        channels: admitted,
        endpoint: push.broker.endpoint,
        authorizer: push.broker.authorizer,
        clientIdPrefix: cid,
      });
      return;
    }

    if (rest === "/sync/exchange" && req.method === "POST") {
      if (failures.allExchanges || failures.exchanges > 0 || failures.exchangesOn.has(appId)) {
        if (failures.exchanges > 0) failures.exchanges -= 1;
        sendJson(res, 500, { error: "injected exchange failure" });
        return;
      }
      // Counted around the *whole* served exchange, delay included, so the peak
      // reflects overlap as the local side experiences it.
      const inFlight = (inFlightExchanges.get(appId) ?? 0) + 1;
      inFlightExchanges.set(appId, inFlight);
      peakExchanges.set(appId, Math.max(peakExchanges.get(appId) ?? 0, inFlight));
      try {
        if (latency.exchangeDelayMs > 0) {
          await new Promise((r) => setTimeout(r, latency.exchangeDelayMs));
        }
        const { shared, ...request } = JSON.parse(
          rawBody.toString("utf8"),
        ) as SyncExchangeRequest & {
          shared?: { sets?: { changes?: unknown[] }[] };
        };
        const values = [
          ...(request.records ?? []).map((record) => record.id),
          ...(request.appSyncableRows ?? []).flatMap((e) => Object.values(e.row ?? {})),
        ];
        if (values.some((value) => failures.refusedRows.has(String(value)))) {
          failures.refusedPushes += 1;
          sendJson(res, 403, { error: "injected refusal" });
          return;
        }
        const response = await transportFor(appId).exchange(request);
        // After the personal part, as in the real cloud, and for a signed-in computer alone.
        const sharedAnswer =
          shared && sharedEntries && userTokenHeader !== undefined && appId !== "starkeep-drive"
            ? await sharedEntries.exchange(
                appId,
                { personId: person.id, mayDeleteAny: person.admin === true },
                shared,
                roomBeside(response.appSyncableRows ?? []),
              )
            : undefined;
        exchangeLog.push({
          appId,
          at: Date.now(),
          inRecords: request.records?.length ?? 0,
          inAppRows: request.appSyncableRows?.length ?? 0,
          outRecords: response.records.length,
          outAppRows: response.appSyncableRows?.length ?? 0,
          inSharedChanges: shared?.sets?.[0]?.changes?.length ?? null,
        });
        const answer = sharedAnswer ? { ...response, shared: sharedAnswer } : response;
        // The real reply holds the answer's JSON as a string inside JSON.
        const reply = JSON.stringify({ body: JSON.stringify(answer) });
        if (Buffer.byteLength(reply) > FUNCTION_REPLY_MAX_BYTES) {
          // The gateway answers for the function, so no `error` names a refusal.
          sendJson(res, 502, { message: "Internal Server Error" });
          return;
        }
        sendJson(res, 200, answer);
        // A rows notice after the answer, as the cloud data server sends one
        // after the exchange's rows committed. The fake counts the rows the
        // request carried; its origin is their one author.
        const carried = [
          ...(request.records ?? []).map((r) => r.updatedAt.nodeId),
          ...(request.labels ?? []).map((l) => l.updatedAt.nodeId),
          ...(request.appSyncableRows ?? []).map((r) => r.timestamp.nodeId),
        ];
        if (carried.length > 0) {
          const origin = carried.every((n) => n === carried[0]) ? carried[0]! : null;
          await publishNotice(appId, "rows", origin);
        }
      } finally {
        inFlightExchanges.set(appId, (inFlightExchanges.get(appId) ?? 1) - 1);
      }
      return;
    }

    // Blob-upload path: presign, direct PUT (handled by /__blob/ above), confirm.
    if (rest === "/files/presign" && req.method === "POST") {
      if (failures.blobPuts > 0) {
        failures.blobPuts -= 1;
        sendJson(res, 500, { error: "injected blob-put failure" });
        return;
      }
      const { key } = JSON.parse(rawBody.toString("utf8")) as { key: string };
      // Mirror the real broker: derive the expected checksum from the
      // content-addressed key and pin it. The /__blob/ stand-in below enforces
      // it, so a client that forgets the header fails here exactly as it would
      // against S3 — which is the only reason a round-trip test of the verified
      // upload path proves anything.
      const contentHash = contentHashFromDataRecordObjectKey(key);
      const checksumSha256 = contentHash ? sha256HexToBase64(contentHash) : undefined;
      sendJson(res, 200, {
        url: blobUrl(key),
        ...(checksumSha256 ? { checksumSha256 } : {}),
      });
      return;
    }

    // The uploader's batch: presence and a signed PUT per item, in the
    // request's order, as `POST /files/presign-batch` answers. An injected
    // blob-put failure fails the whole request, which the uploader reads as an
    // outage.
    if (rest === "/files/presign-batch" && req.method === "POST") {
      if (failures.blobPuts > 0) {
        failures.blobPuts -= 1;
        sendJson(res, 500, { error: "injected blob-put failure" });
        return;
      }
      if (latency.presignDelayMs > 0) {
        await new Promise((r) => setTimeout(r, latency.presignDelayMs));
      }
      const { items } = JSON.parse(rawBody.toString("utf8")) as {
        items: Array<{ key: string; sign?: false }>;
      };
      const answers = await Promise.all(
        items.map(async ({ key, sign }) => {
          if (await objectStorage.has(key)) return { key, status: "present" };
          if (sign === false) return { key, status: "absent" };
          const contentHash = contentHashFromDataRecordObjectKey(key);
          const checksumSha256 = contentHash ? sha256HexToBase64(contentHash) : undefined;
          return {
            key,
            status: "signed",
            url: blobUrl(key),
            ...(checksumSha256 ? { checksumSha256 } : {}),
          };
        }),
      );
      sendJson(res, 200, { answers });
      return;
    }

    // No `/files/confirm`, deliberately, because no real server answers it. A
    // fake more capable than the thing it stands in for hides exactly the bug
    // it should catch, so an unknown route falls through to the 404 below —
    // the same answer the cloud data server gives.

    // Read endpoints the LDS `/cloud/data/*` proxy targets. Mirror the real
    // cloud-data-server (api-handler.ts) response shape so a Drive client
    // reading the cloud-side view through the proxy gets the same contract.
    // Drive has all-access, so these scan every common record.
    if (rest === "/data/types" && req.method === "GET") {
      const records = (await collectCommonRecords()).filter((r) => !r.deletedAt);
      const counts = new Map<string, number>();
      for (const r of records) counts.set(r.type, (counts.get(r.type) ?? 0) + 1);
      const types = Array.from(counts.entries()).map(([record_type, count]) => ({
        record_type,
        count,
      }));
      sendJson(res, 200, { types, total: records.length });
      return;
    }

    if (rest === "/data/records" && req.method === "GET") {
      // The one clause the real route's callers send here. A `where` object can
      // carry any predicate the grammar accepts; honouring the single equality
      // is enough for a fake, and anything richer belongs in a test against a
      // real server rather than against this.
      const where = new URL(req.url ?? "/", url).searchParams.get("where");
      const typeFilter = where === null ? undefined : (JSON.parse(where) as { type?: string }).type;
      const records = (await collectCommonRecords()).filter(
        (r) => !r.deletedAt && (typeFilter === undefined || r.type === typeFilter),
      );
      sendJson(res, 200, { records, hasMore: false, nextCursor: null });
      return;
    }

    // The owner's public-share routes, which the LDS `/data/public-shares`
    // forward targets. Shapes only: the real route's owner, capability and
    // lifetime checks are covered against the real handler in
    // cloud-data-server's `public-shares-routes.test.ts`.
    const shareMatch = rest.match(/^\/data\/public-shares(?:\/([^/]+))?$/);
    if (shareMatch) {
      const shares = publicSharesFor(appId);
      const shareId = shareMatch[1] ?? null;
      const body = () => JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
      if (shareId === null && req.method === "GET") {
        sendJson(res, 200, { publicShares: [...shares.values()], mayPublish: true });
        return;
      }
      if (shareId === null && req.method === "POST") {
        const { source, serves, title } = body();
        const share: FakePublicShare = {
          id: randomUUID(),
          linkToken: randomUUID().replace(/-/g, "").slice(0, 22),
          source: source as FakePublicShare["source"],
          serves: serves === "original" ? "original" : "stand-in",
          title: String(title),
          createdAtMs: Date.now(),
          expiresAtMs: null,
        };
        shares.set(share.id, share);
        sendJson(res, 201, { publicShare: share });
        return;
      }
      const existing = shareId === null ? undefined : shares.get(shareId);
      if (!existing) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { publicShare: existing });
        return;
      }
      if (req.method === "PATCH") {
        const { title } = body();
        const changed = { ...existing, ...(typeof title === "string" ? { title } : {}) };
        shares.set(existing.id, changed);
        sendJson(res, 200, { publicShare: changed });
        return;
      }
      if (req.method === "DELETE") {
        shares.delete(existing.id);
        sendJson(res, 200, { deleted: existing.id });
        return;
      }
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const presignGetMatch = rest.match(/^\/files\/([^/]+)\/presign$/);
    if (presignGetMatch && req.method === "GET") {
      if (failures.blobGets > 0) {
        failures.blobGets -= 1;
        sendJson(res, 500, { error: "injected blob-get failure" });
        return;
      }
      const key = decodeURIComponent(presignGetMatch[1]!);
      if (!(await objectStorage.has(key))) {
        res.writeHead(404);
        res.end();
        return;
      }
      sendJson(res, 200, { url: blobUrl(key) });
      return;
    }

    const fileStatMatch = rest.match(/^\/files\/([^/]+)\/stat$/);
    if (fileStatMatch && req.method === "GET") {
      const key = decodeURIComponent(fileStatMatch[1]!);
      const facts = await objectStorage.stat(key);
      if (!facts) {
        res.writeHead(404);
        res.end();
        return;
      }
      sendJson(res, 200, facts);
      return;
    }

    const fileMatch = rest.match(/^\/files\/([^/]+)$/);
    if (fileMatch) {
      const key = decodeURIComponent(fileMatch[1]!);
      if (req.method === "HEAD") {
        res.writeHead((await objectStorage.has(key)) ? 200 : 404);
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        await objectStorage.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        const contentType = req.headers["content-type"];
        await objectStorage.put(key, rawBody, {
          contentType: typeof contentType === "string" ? contentType : undefined,
        });
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const file = await objectStorage.get(key);
        if (!file) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": file.contentType ?? "application/octet-stream",
          "Content-Length": String(file.size),
        });
        res.end(Buffer.from(file.data));
        return;
      }
    }

    sendJson(res, 404, { error: `no route: ${req.method} ${pathname}` });
  }

  const listen = () =>
    new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  const hangUp = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  await listen();

  return {
    url,
    port,
    dir,
    db,
    adapter: databaseAdapter,
    installApp: (manifest) => installLocal(db, manifest),
    uninstallApp: (appId) => uninstallLocal(db, appId),
    exchangeLog,
    blobPutLog,
    appRequestLog,
    clearExchangeLog: () => {
      exchangeLog.length = 0;
      peakExchanges.clear();
    },
    failures,
    latency,
    platform,
    peakConcurrentExchanges: (appId) => peakExchanges.get(appId) ?? 0,
    pool,
    cognitoEndpoint: `${url}/cognito/`,
    cognitoTokenEndpoint: `${url}/oauth2/token`,
    setDeploymentSettings: (settings) => {
      deploymentSettings = settings;
    },
    setPush: (next) => {
      push = next;
    },
    publishNotice: (channelId, kind, origin) => publishNotice(channelId, kind, origin ?? null),
    ticketRequests,
    setAccountApps: (apps) => {
      accountApps = apps === "all" ? null : new Set(apps);
    },
    setAppSecret: (appId, hmacSecret) => {
      appSecrets.set(appId, hmacSecret);
    },
    commonRecords: () => collectCommonRecords(),
    appRows(appId, table) {
      const fullName = appSyncableTableName(appId, table);
      try {
        const rows = db
          .prepare(sqliteCompiler.selectFrom(fullName).selectAll().compile().sql)
          .all() as Array<Record<string, unknown>>;
        return rows.map(({ [FIELD_HLCS_COLUMN]: _hidden, ...row }) => row);
      } catch {
        return [];
      }
    },
    async setAppFile(appId, subKey, bytes, mimeType = "application/octet-stream") {
      const view = appFactory({ subjectType: "app", subjectId: appId });
      if (!view) throw new Error(`fake-cloud: app "${appId}" not installed`);
      const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      const key = appSyncableObjectKey(appId, person.id, subKey);
      await objectStorage.put(key, body, { contentType: mimeType });
      return view.registerFile(subKey, {
        contentHash: createHash("sha256")
          .update(body as unknown as Uint8Array)
          .digest("hex"),
        mimeType,
        sizeBytes: body.length,
      });
    },
    hasBlob: (key) => objectStorage.has(key),
    publicShares: (appId) => [...publicSharesFor(appId).values()],
    async setReachable(reachable) {
      if (reachable !== server.listening) await (reachable ? listen() : hangUp());
    },
    async close() {
      if (server.listening) {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        );
      }
      await databaseAdapter.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
