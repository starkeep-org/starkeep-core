/**
 * The tier-3 cloud journey, as a harness any conforming app can be driven
 * through.
 *
 * One scripted run against a real AWS account, idempotent against the stack
 * prefix it is given: bootstrap, admin sign-in, cloud-data-server, Drive, the
 * app under test, sync, the data plane, the session gate, CloudFront, and
 * uninstall. Steps are ordered and cumulative — `bail: 1` in vitest.config.ts
 * stops the run at the first failure instead of cascading for tens of minutes.
 *
 * Repeat runs against a kept-up stack re-execute every install, which is the
 * idempotency coverage (CloudFormation verify, Pulumi no-change up, DDL
 * re-apply) the plan asks for; the first run against a bare account covers cold
 * start.
 *
 * Every assertion registered here is a platform assertion. The app arrives as a
 * `JourneyApp` describing only what differs between apps — its id, its
 * directory, the label keys and table its manifest declared, the route behind
 * its JWT authorizer — and contributes its own app-level assertions through
 * `extraSteps`. That is what lets core run this against its own fixture with no
 * other checkout on the machine, and lets an app repository run the identical
 * journey against the real application.
 */

import { describe, it, expect, afterAll, beforeAll, onTestFailed } from "vitest";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { chromium, watchPageProblems, signInWithBrowser } from "./browser.js";
import { startLocalDataServer, type LocalDataServer } from "@starkeep/testkit";
import {
  installAppDirect,
  driveCreds,
  createRecordWithBytes,
  eventually,
  solidPng,
  sweepAppRoutes,
  type LdsApp,
} from "@starkeep/e2e";
import { signedFetch, USER_TOKEN_HEADER, type AppCredentials } from "@starkeep/app-client";
import {
  cloudDataServerBundleSha256Base64,
  createDsqlRegistry,
  SITE_SANDBOX_POLICY,
} from "@starkeep/admin-installer";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { LambdaClient, GetFunctionConfigurationCommand } from "@aws-sdk/client-lambda";
import { S3Client, GetObjectTaggingCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { getSignedUrl as getCloudFrontSignedUrl } from "@aws-sdk/cloudfront-signer";
import {
  compareHLC,
  deserializeHLC,
  typeCategory,
  fileResponseSecurityHeaders,
  type HLCTimestamp,
  SYNC_PROTOCOL_VERSION,
  SYNC_VERSION_HEADER,
} from "@starkeep/protocol-primitives";
import { appSyncableTableName, sqliteCompiler } from "@starkeep/storage-sqlite";
import { AWS_TESTS_ENABLED, STACK_PREFIX, REGION, TEARDOWN } from "./env.js";
import { appFunctionNames, keepAppErrorLines } from "./app-logs.js";
import { refuseUnlessDisposable } from "./disposable-stack.js";
import { recordStepFailure, trackRunOutcome, type FailedAssertion } from "./failure-record.js";
import {
  E2E_DEPLOYMENT_NAME,
  ensureBootstrapStack,
  stackConfigFrom,
  type BootstrapOutputs,
} from "./bootstrap-stack.js";
import { signInTestAdmin } from "./admin-user.js";
import { readSignInPool } from "./sign-in-pool.js";
import {
  signInThisMachine,
  runInstallCli,
  runTeardownScript,
  stopLiveCliProcesses,
  TEARDOWN_HOOK_TIMEOUT_MS,
  type AdminSession,
} from "./installers.js";
import { runCliProcess } from "./cli-process.js";
import { filesOwedSince, type OwedFiles } from "./owed-files.js";
import { cloudAppTokens, sessionCookieHeader } from "./cloud-app-session.js";
import {
  runPaths,
  readConfig,
  writeConfig,
  resetLocalNodeState,
  legacyRunStateNotice,
  acquireRunLock,
  releaseRunLock,
  type TestStackConfig,
  type AdminCredentials,
} from "./run-state.js";
import {
  REFUSED_BY_CLOUDFRONT,
  REFUSED_NAMES,
  STEP_UPS,
  STEP_UPS_BEHIND_A_BROKEN_LETTER,
} from "../../packages/admin-installer/__tests__/helpers/step-up-addresses.js";
import type { JourneyApp, JourneyContext, JourneyCommonDataFile } from "./journey-app.js";
import { defineMemberSteps } from "./member-steps.js";
import { defineSiteSteps } from "./site-steps.js";
import { entitlementSteps } from "./entitlement-steps.js";
import { defineDelegationSteps } from "./delegation-steps.js";
import { defineOAuthSteps } from "./oauth-steps.js";
import { defineBackupSteps } from "./backup-steps.js";
import { defineNoticeSteps, expectNoNoticeAuthorizer } from "./push-steps.js";
import { defineJobSteps, expectNoEnrollment, expectNoVault } from "./job-steps.js";
import { appClientServes } from "./app-client-adoption.js";
import { costReportSteps } from "./cost-report-steps.js";
import { defineOrdinaryCloudRefusesEmulator } from "./emulator-cloud/journey-step.js";
import { syncStatus } from "../../apps/drive/src/lib/sync-status.js";
import type { CloudRecord, DriveRecord } from "../../apps/drive/src/lib/drive-client.js";

/** The version header a sync client of this build sends. */
const SYNC_HEADERS: Record<string, string> = {
  [SYNC_VERSION_HEADER]: String(SYNC_PROTOCOL_VERSION),
};

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export interface CloudJourneyOptions {
  /**
   * Where this run keeps its state (`<baseDir>/.run/<prefix>`). Defaults to
   * `<runStateRoot()>/<prefix>`, outside every checkout (see `run-state.ts`). A
   * journey driven from another repository may pass its own directory: the dir
   * holds that run's Cognito admin password and its registry
   * database, and writing those into a checkout the caller does not own would
   * put one repository's cloud credentials inside another's working tree.
   */
  runStateDir?: string;
}

/**
 * Register the journey for `app`. Called at module top level from a `.test.ts`
 * file; vitest collects the steps in registration order and the config runs
 * them serially.
 */
export function defineCloudJourney(app: JourneyApp, options: CloudJourneyOptions = {}): void {
  const paths = runPaths(STACK_PREFIX, options.runStateDir);

  // Read at registration, because it decides which steps exist. A missing
  // manifest reads as "no files" here and fails the run in `beforeAll`.
  const manifestPath = join(app.appDir, "starkeep.manifest.json");
  const appDeclaresFiles =
    existsSync(manifestPath) &&
    (
      JSON.parse(readFileSync(manifestPath, "utf-8")) as {
        infraRequirements?: { appSpecificSyncable?: { files?: boolean } };
      }
    ).infraRequirements?.appSpecificSyncable?.files === true;

  // Shared journey state, filled in step order.
  let outputs: BootstrapOutputs;
  let emailCanChange: string | undefined;
  let session: AdminSession;
  let admin: AdminCredentials;
  let config: TestStackConfig;
  let lds: LocalDataServer | undefined;
  let drive: LdsApp;
  let appUnderTest: LdsApp;
  let syncedRecordId: string;
  // The app-private row the cloud app writes before any desktop holds the app,
  // which the desktop's first exchange after its local install must pull down.
  const cloudFirstRowId = `cloud-first-${randomBytes(6).toString("hex")}`;
  // The secret each cloud install created, read back from SSM. Not the local
  // secret: the cloud install creates its own, and nothing on this machine
  // signs cloud requests with either.
  const cloudSecrets = new Map<string, string>();
  // What the real browser uploads through the cloud-served UI: its bytes enter
  // the cloud via browser→proxy→broker→S3, never touching the local data
  // server. Captured here so the later cloud→local sync step can assert the
  // record (and its exact bytes) apply down into the local registry.
  let browserUploadName: string;
  let browserUploadBytes: Buffer;
  // The common-data file the app writes, unique per run: the cloud is kept up between
  // runs and dedupes records by content hash on live rows, so a constant file
  // would ship only on its very first run and report shipped: 0 thereafter. The
  // default PNG takes a random colour + size (well over the 24-bit colour space,
  // so collisions stay negligible even across a long-lived stack).
  const commonDataFile: JourneyCommonDataFile = app.commonDataFile ?? {
    type: "image/png",
    contentType: "image/png",
    fileName: "tier3.png",
    bytes: () =>
      solidPng(
        [...randomBytes(3)] as [number, number, number],
        16 + (randomBytes(1)[0] % 48), // 16–63 px; still tiny, still a valid PNG
      ),
    metadata: { width: 1, height: 1 },
  };
  const commonDataFileBytes = commonDataFile.bytes();
  // The stand-in steps write image originals and image stand-ins as the app,
  // and the platform takes stand-ins for images and video alone.
  const appWritesImages = typeCategory(commonDataFile.type) === "image";

  /**
   * What an app's own steps read. Getters rather than values: the steps are
   * registered before the journey runs and the state fills in step by step, so
   * a captured value would be `undefined` forever.
   */
  const ctx: JourneyContext = {
    config: () => config,
    session: () => session,
    adminCredentials: () => admin,
    localApp: () => appUnderTest,
    cloudApp: () => cloudApp(appUnderTest),
    drive: () => drive,
    cloudDrive: () => cloudApp(drive),
    ldsUrl: () => lds!.url,
    ldsLogs: () => lds?.logs() ?? "",
    dataDir: () => paths.dataDir,
    signInToApp: (appId) => signInToApp(appId),
  };

  /**
   * Read back the HMAC secret the cloud install created for `appId` — the one
   * the app's own Lambdas sign with — and keep it for {@link cloudApp}.
   * Ambient credentials, as the S3 and Lambda checks use: Manager may only
   * write this parameter, never read it.
   */
  async function loadCloudSecret(appId: string): Promise<string> {
    const res = await new SSMClient({ region: REGION }).send(
      new GetParameterCommand({
        Name: `/${STACK_PREFIX}/app-creds/${appId}`,
        WithDecryption: true,
      }),
    );
    const { hmacSecret } = JSON.parse(res.Parameter!.Value!) as { hmacSecret: string };
    cloudSecrets.set(appId, hmacSecret);
    return hmacSecret;
  }

  function cloudSecret(appId: string): string {
    const secret = cloudSecrets.get(appId);
    if (!secret)
      throw new Error(`no cloud secret read for ${appId}; read it after its cloud install`);
    return secret;
  }

  /**
   * HMAC-signed fetch against the real broker: `${apiGatewayUrl}/apps/{appId}`.
   *
   * The HMAC alone is not enough: the broker requires a credential bound to a
   * named end user on every data-plane call, with no route carve-out and nothing
   * an app can declare to opt out. Standing in for an app's server-side compute,
   * this helper presents what that compute presents — the signature saying which
   * app is calling, and the admin's cloud-apps ID token saying which person it is
   * calling for. It signs with the cloud secret, as that compute does, so only
   * the app id is read from `app`.
   */
  function cloudApp(app: Pick<AppCredentials, "appId">): LdsApp {
    return cloudAppAs(app, adminAppToken);
  }

  /** {@link cloudApp}, acting for the person whose ID token `idToken` reads. */
  function cloudAppAs(
    app: Pick<AppCredentials, "appId">,
    idToken: () => string | Promise<string>,
  ): LdsApp {
    const creds: AppCredentials = {
      appId: app.appId,
      hmacSecret: cloudSecret(app.appId),
      dataServerUrl: `${config.apiGatewayUrl}/apps/${encodeURIComponent(app.appId)}`,
    };
    return {
      ...creds,
      fetch: async (path, init) =>
        signedFetch(creds, path, {
          ...init,
          headers: { ...(init?.headers ?? {}), [USER_TOKEN_HEADER]: await idToken() },
        }),
    };
  }

  /**
   * The admin's ID token from the cloud-apps client, the token cloud app
   * compute mints from its session cookie. The broker accepts no other client's
   * token beside an app signature, so `session.idToken` (the admin client's)
   * would be refused. Signed in again shortly before expiry, because a run
   * outlasts one token.
   */
  let adminAppSession: { idToken: string; expiresAt: number } | undefined;
  async function adminAppToken(): Promise<string> {
    if (!adminAppSession || Date.now() > adminAppSession.expiresAt - 5 * 60_000) {
      const tokens = await cloudAppTokens(config, admin.email, admin.password);
      adminAppSession = {
        idToken: tokens.idToken,
        expiresAt: Date.now() + tokens.expiresIn * 1000,
      };
    }
    return adminAppSession.idToken;
  }

  /**
   * The `Cookie` header a browser sends to an app after signing in.
   *
   * A browser signs in on the managed login page, and the platform's
   * `/auth/callback` sets `sk_session` (the refresh token) and `sk_token` (an
   * ID token) at the app's mount. The non-browser steps take the same two
   * tokens from the cloud-apps client's admin password flow and send them as
   * those cookies. The browser step drives the real page.
   */
  async function signInToApp(_appId: string): Promise<string> {
    return sessionCookieHeader(await cloudAppTokens(config, admin.email, admin.password));
  }

  /** `Set-Cookie` response headers → the `Cookie` request header they produce. */
  function cookiesToHeader(setCookies: string[]): string {
    return setCookies
      .map((c) => c.split(";")[0]!.trim())
      .filter((pair) => pair.includes("="))
      .join("; ");
  }

  /**
   * Poll a CloudFront URL until it reports an edge hit, or give up. CloudFront
   * sets `x-cache: "Hit from cloudfront"` (also "RefreshHit ...") once the POP has
   * the object; the first fetch of a cacheable object populates it and a
   * subsequent fetch is a Hit. A second request can land on a sibling edge server
   * that hasn't cached yet, so we retry a few times before concluding. Returns the
   * last observed `x-cache` value.
   */
  async function pollForEdgeHit(url: string, attempts = 8): Promise<string> {
    let last = "";
    for (let i = 0; i < attempts; i++) {
      const res = await fetch(url);
      // Drain the body so the connection is reusable and the fetch fully completes.
      await res.arrayBuffer();
      last = res.headers.get("x-cache") ?? "";
      if (/Hit from cloudfront/i.test(last)) return last;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return last;
  }

  /** Corrupt a CloudFront signature param into a still-well-formed but invalid one. */
  function tamperSignature(sig: string): string {
    // CloudFront signatures use URL-safe base64 (chars incl. `-_~`). Swap the
    // first char for a different valid one so the value stays parseable but the
    // signature no longer verifies → CloudFront returns 403, not 400.
    const first = sig[0];
    const replacement = first === "A" ? "B" : "A";
    return replacement + sig.slice(1);
  }

  /** Retry a fetch until it stops returning a propagation-time 5xx, or give up. */
  async function fetchWhenReady(url: string, init?: RequestInit, attempts = 15): Promise<Response> {
    let res = await fetch(url, init);
    for (let i = 0; i < attempts && res.status >= 500; i++) {
      await new Promise((r) => setTimeout(r, 4000));
      res = await fetch(url, init);
    }
    return res;
  }

  /**
   * GET a path exactly as spelled. `fetch` would resolve its dot segments first.
   * `from` names who wrote the answer: a function at the edge, CloudFront itself,
   * or the gateway and what stands behind it.
   */
  function rawGet(
    base: string,
    path: string,
  ): Promise<{
    status: number;
    csp: string | null;
    body: string;
    from: "edge function" | "CloudFront" | "gateway" | "unknown";
  }> {
    return new Promise((done, fail) => {
      const req = httpsRequest({ host: new URL(base).host, path, method: "GET" }, (res) => {
        const csp = res.headers["content-security-policy"];
        const cache = String(res.headers["x-cache"] ?? "");
        const from = res.headers["apigw-requestid"]
          ? "gateway"
          : cache.startsWith("FunctionGeneratedResponse")
            ? "edge function"
            : res.headers.server === "CloudFront" && cache.startsWith("Error")
              ? "CloudFront"
              : "unknown";
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("error", fail);
        res.on("end", () =>
          done({
            status: res.statusCode ?? 0,
            csp: typeof csp === "string" ? csp : null,
            body,
            from,
          }),
        );
      });
      req.on("error", fail);
      req.end();
    });
  }

  /**
   * Upload bytes and register a record through either data server, with any
   * extra registration fields (`fidelity`, `parentId`, `standIn`). The two
   * servers share the route pair, so one helper writes as a desktop or as the
   * cloud.
   */
  async function writeRecord(
    target: LdsApp,
    options: { type: string; contentType: string; bytes: Buffer } & Record<string, unknown>,
  ): Promise<{
    status: number;
    body: { record?: { id: string }; deduped?: boolean; [k: string]: unknown };
  }> {
    const { type, contentType, bytes, ...rest } = options;
    const upload = await target.fetch(`/data/files?type=${encodeURIComponent(type)}`, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: bytes,
    });
    expect(upload.status, await upload.clone().text()).toBe(200);
    const { contentHash, sizeBytes } = (await upload.json()) as {
      contentHash: string;
      sizeBytes: number;
    };
    const res = await target.fetch("/data/records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type,
        contentType,
        contentHash,
        sizeBytes,
        fileName: `tier3-${contentHash.slice(0, 8)}`,
        ...rest,
      }),
    });
    return {
      status: res.status,
      body: (await res.json()) as { record?: { id: string }; deduped?: boolean },
    };
  }

  /**
   * A registration that made a new record. The two servers disagree on the
   * status — the cloud answers 201, the local server 200 — so the body's
   * `deduped` flag is what says the record is new.
   */
  function expectCreated(
    result: { status: number; body: { deduped?: unknown } },
    message?: string,
  ): void {
    const detail = `${message ? `${message}: ` : ""}${JSON.stringify(result.body)}`;
    expect(result.status, detail).toBeLessThan(300);
    expect(result.body.deduped, detail).toBeFalsy();
  }

  /** The tags on a common-data object, read straight from S3 with the operator's credentials. */
  async function objectTags(key: string): Promise<Record<string, string>> {
    const s3 = new S3Client({ region: REGION });
    const out = await s3.send(new GetObjectTaggingCommand({ Bucket: config.s3Bucket!, Key: key }));
    return Object.fromEntries((out.TagSet ?? []).map((t) => [t.Key!, t.Value!]));
  }

  /** A record's object key, as a data server reports it. */
  async function objectKeyOf(target: LdsApp, id: string): Promise<string> {
    const res = await target.fetch(`/data/records/${id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    const record = (body.record ?? body) as {
      objectStorageKey?: string;
      object_storage_key?: string;
    };
    const key = record.objectStorageKey ?? record.object_storage_key;
    expect(key, JSON.stringify(body)).toBeTruthy();
    return key!;
  }

  /** The live canonical stand-ins of an original, as a data server lists them. */
  async function liveCanonicals(target: LdsApp, originalId: string): Promise<string[]> {
    const where = encodeURIComponent(
      JSON.stringify({ parent_id: originalId, stand_in_role: "canonical" }),
    );
    const res = await target.fetch(`/data/records?include=stand-ins&where=${where}`);
    expect(res.status, await res.clone().text()).toBe(200);
    const { records } = (await res.json()) as { records: Array<{ id: string }> };
    return records.map((r) => r.id);
  }

  /** An archivable photograph: past the 1 MiB size floor, above the 4272 threshold. */
  function archivableOriginal(): {
    type: string;
    contentType: string;
    bytes: Buffer;
    fidelity: number;
  } {
    return {
      type: "image/jpeg",
      contentType: "image/jpeg",
      bytes: randomBytes(1_200_000),
      fidelity: 6000,
    };
  }

  /** A canonical stand-in for `parentId`, with fresh bytes. */
  function canonicalFor(
    parentId: string,
  ): Record<string, unknown> & { type: string; contentType: string; bytes: Buffer } {
    return {
      type: "image/avif",
      contentType: "image/avif",
      bytes: randomBytes(40_000),
      parentId,
      standIn: { role: "canonical", fidelity: 4272 },
    };
  }

  /** One Drive-channel round from the desktop. */
  async function syncDesktop(): Promise<void> {
    const res = await drive.fetch("/sync/now", { method: "POST" });
    expect(res.status, `the desktop's sync round answered: ${await res.clone().text()}`).toBe(200);
  }

  /**
   * The two maps the real cloud reports for one channel: its rows coverage and
   * its bytes watermark, from a row-less exchange signed as the channel's app.
   *
   * The exchange ships nothing, so the only thing it changes on the cloud is
   * how far the cloud's walk over its own files has got. A requester's
   * row-less first exchange relies on the same behaviour.
   */
  async function cloudCoverage(
    channel: LdsApp,
  ): Promise<{ rows: Record<string, HLCTimestamp>; bytes?: Record<string, HLCTimestamp> }> {
    const res = await cloudApp(channel).fetch("/sync/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...SYNC_HEADERS },
      body: JSON.stringify({ watermarks: {}, limit: 1 }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text) as {
      responderWatermarks: Record<string, HLCTimestamp>;
      responderByteWatermarks?: Record<string, HLCTimestamp>;
    };
    return { rows: body.responderWatermarks, bytes: body.responderByteWatermarks };
  }

  /**
   * A row's version in the local data server's own database.
   *
   * Read from disk because no route reports a row's full HLC: the record
   * routes render `updated_at` as an ISO date, which drops the counter and the
   * author. The daemon keeps the database in WAL mode, so a read-only
   * connection beside it is safe.
   */
  function localVersionOf(table: string, id: string): HLCTimestamp {
    const db = new DatabaseSync(join(paths.dataDir, "data.db"), { readOnly: true });
    try {
      const query = sqliteCompiler
        .selectFrom(table)
        .select("updated_at")
        .where("id", "=", id)
        .compile();
      const row = db.prepare(query.sql).get(...(query.parameters as string[])) as
        | { updated_at?: string }
        | undefined;
      expect(row?.updated_at, `${table} holds no row ${id}`).toBeTruthy();
      return deserializeHLC(row!.updated_at!);
    } finally {
      db.close();
    }
  }

  /**
   * Whether S3 holds `key`, asked with the operator's credentials.
   *
   * A listing rather than a HEAD: the bucket keeps `apps/*` private to each
   * app, so the operator's HEAD on an app-private file is refused with 403
   * whether the object exists or not. The listing is allowed and answers the
   * same question.
   */
  async function inS3(key: string): Promise<boolean> {
    const s3 = new S3Client({ region: REGION });
    const out = await s3.send(
      new ListObjectsV2Command({ Bucket: config.s3Bucket!, Prefix: key, MaxKeys: 1 }),
    );
    return (out.Contents ?? []).some((object) => object.Key === key);
  }

  /** When S3 stored an object, from the same listing `inS3` reads. */
  async function s3LastModified(key: string): Promise<Date | null> {
    const s3 = new S3Client({ region: REGION });
    const out = await s3.send(
      new ListObjectsV2Command({ Bucket: config.s3Bucket!, Prefix: key, MaxKeys: 1 }),
    );
    return (out.Contents ?? []).find((object) => object.Key === key)?.LastModified ?? null;
  }

  /**
   * Assert where the cloud's bytes watermark stands against one row on one
   * channel. `"below"`: the cloud holds the row and says the row's file is
   * still owed. `"past"`: the cloud says the file is in S3.
   */
  async function expectBytesWatermark(
    channel: LdsApp,
    version: HLCTimestamp,
    where: "below" | "past",
  ): Promise<void> {
    const { rows, bytes } = await cloudCoverage(channel);
    const author = version.nodeId;
    expect(
      bytes,
      `the cloud reports no bytes watermark on ${channel.appId}'s channel, so requesters stop pushing to it`,
    ).toBeDefined();
    const rowsAt = rows[author];
    expect(
      rowsAt !== undefined && compareHLC(rowsAt, version) >= 0,
      `the cloud's rows coverage for ${author} on ${channel.appId} (${JSON.stringify(rowsAt)}) does not cover the row`,
    ).toBe(true);
    const bytesAt = bytes![author];
    const past = bytesAt !== undefined && compareHLC(bytesAt, version) >= 0;
    expect(
      past,
      `the cloud's bytes watermark for ${author} on ${channel.appId} is ${JSON.stringify(bytesAt)}, ` +
        `expected ${where} ${JSON.stringify(version)}`,
    ).toBe(where === "past");
  }

  /**
   * Record a failed row-ahead step: its failed assertions, and what the
   * desktop, the cloud and S3 hold for each file the step wrote. The record
   * lands in the run-state folder's `failures/` and in the run's output.
   */
  async function recordRowAheadFailure(
    step: string,
    errors: ReadonlyArray<FailedAssertion> | undefined,
    files: ReadonlyArray<{ id: string; key: string; path: string | null }>,
  ): Promise<void> {
    const perFile = (read: (file: (typeof files)[number]) => Promise<unknown>) => async () =>
      Object.fromEntries(
        await Promise.all(
          files.map(async (file) => {
            try {
              return [file.id, await read(file)] as const;
            } catch (err) {
              return [file.id, { probeError: (err as Error).message }] as const;
            }
          }),
        ),
      );
    const { text } = await recordStepFailure({
      runStateDir: paths.dataDir,
      step,
      errors,
      probes: {
        localVersion: perFile(async (file) => localVersionOf("common_data_records", file.id)),
        bytesOnDisk: perFile(async (file) => (file.path ? existsSync(file.path) : "no path")),
        inS3: perFile(async (file) => inS3(file.key)),
        cloudRecord: perFile(async (file) => {
          const res = await cloudApp(drive).fetch(`/data/records/${encodeURIComponent(file.id)}`);
          return { status: res.status, body: await res.text() };
        }),
        cloudCoverage: async () => {
          const res = await cloudApp(drive).fetch("/sync/exchange", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...SYNC_HEADERS },
            body: JSON.stringify({ watermarks: {}, limit: 1 }),
          });
          const body = (await res.json()) as {
            responderWatermarks?: Record<string, unknown>;
            responderByteWatermarks?: Record<string, unknown>;
          };
          return {
            status: res.status,
            rows: body.responderWatermarks,
            bytes: body.responderByteWatermarks,
          };
        },
        desktopSync: async () => {
          const res = await drive.fetch("/sync/status");
          return { status: res.status, body: await res.json() };
        },
      },
    });
    console.error(text);
  }

  /** One file of a record whose row reached the cloud ahead of it. */
  interface OwedFile {
    id: string;
    key: string;
    version: HLCTimestamp;
    type: string;
    bytes: Buffer;
  }

  /**
   * A photograph and its smallest stand-in, whose rows reach the cloud while
   * both files stay behind. The phone's own upload order leaves the cloud in
   * this state: rows first, then stand-ins, then the original.
   *
   * Registration refuses a record whose bytes are not stored, so each record
   * is written whole and its bytes removed from disk afterwards. Sync is paused
   * across that window: a write nudges a round within 50 ms, and a round that
   * uploaded either file first would test nothing.
   *
   * The original reports a 480 px long edge, which sits under the canonical
   * threshold and above one standard size, so the platform takes exactly one
   * smaller stand-in for it, at 320 px.
   */
  async function rowAheadOfItsFile(
    bytes: Buffer,
  ): Promise<{ original: OwedFile; standIn: OwedFile }> {
    const pause = await drive.fetch("/sync/pause", { method: "POST" });
    expect(pause.status, await pause.clone().text()).toBe(200);
    const written: Array<{ id: string; key: string; type: string; bytes: Buffer }> = [];
    // Every file the step wrote, with the path its bytes had, for the failure record.
    const onDisk: Array<{ id: string; key: string; path: string | null }> = [];
    try {
      const originalWrite = {
        type: "image/jpeg",
        contentType: "image/jpeg",
        bytes,
        fidelity: 480,
      };
      const original = await writeRecord(appUnderTest, originalWrite);
      expectCreated(original, "the original whose bytes go missing");
      const originalId = original.body.record!.id;
      onDisk.push({
        id: originalId,
        key: (original.body.record as unknown as { object_storage_key: string }).object_storage_key,
        path: (original.body.record as unknown as { path: string | null }).path,
      });
      // A red run must not leave these two files lost for good. The next run
      // empties this node's store and keeps its node id, so no node could send
      // them, and the cloud's walk over this node's files would wait at them on
      // every later run (#269). Deleting the item is a person's remedy for a lost
      // file, and the deletion ships before the journey stops. The hook goes
      // in before any bytes go, so no failure after the first unlink escapes.
      //
      // Before the cleanup changes anything, the hook records the failed
      // assertion and the state the step saw, which nothing else logs (#269).
      onTestFailed(async (ctx) => {
        await recordRowAheadFailure(ctx.task.name, ctx.task.result?.errors, onDisk);
        try {
          const res = await appUnderTest.fetch(`/data/records/${encodeURIComponent(originalId)}`, {
            method: "DELETE",
          });
          if (res.status !== 200 && res.status !== 404) {
            throw new Error(`delete answered ${res.status}: ${await res.text()}`);
          }
          await syncDesktop();
        } catch (err) {
          console.warn(
            `[e2e-aws] could not delete ${originalId} after the failure, so its files stay owed: ` +
              (err as Error).message,
          );
        }
      });

      const standInBytes = randomBytes(12_000);
      const standIn = await writeRecord(appUnderTest, {
        type: "image/avif",
        contentType: "image/avif",
        bytes: standInBytes,
        parentId: originalId,
        standIn: { role: "smaller", fidelity: 320 },
      });
      expectCreated(standIn, "the stand-in whose bytes go missing");

      for (const [result, type, fileBytes] of [
        [original, originalWrite.type, bytes],
        [standIn, "image/avif", standInBytes],
      ] as const) {
        const record = result.body.record as {
          id: string;
          object_storage_key: string;
          path: string | null;
        };
        if (!onDisk.some((f) => f.id === record.id)) {
          onDisk.push({ id: record.id, key: record.object_storage_key, path: record.path });
        }
        expect(record.path, JSON.stringify(record)).toBeTruthy();
        unlinkSync(record.path!);
        written.push({ id: record.id, key: record.object_storage_key, type, bytes: fileBytes });
      }
    } finally {
      const resume = await drive.fetch("/sync/resume", { method: "POST" });
      expect(resume.status, await resume.clone().text()).toBe(200);
    }
    const [original, standIn] = written.map((file) => ({
      ...file,
      version: localVersionOf("common_data_records", file.id),
    })) as [OwedFile, OwedFile];

    await eventually(
      async () => {
        await syncDesktop();
        for (const { id } of [original, standIn]) {
          const res = await cloudApp(drive).fetch(`/data/records/${id}`);
          if (res.status !== 200)
            throw new Error(`row ${id} has not reached the cloud (${res.status})`);
        }
      },
      { timeoutMs: 60_000, intervalMs: 2_000 },
    );
    for (const { key } of [original, standIn]) {
      expect(await inS3(key), `${key} reached S3 although this node never held it`).toBe(false);
    }
    return { original, standIn };
  }

  /** Put a file back on the desktop, through the app's own upload route. */
  async function restoreDesktopBytes(file: OwedFile): Promise<void> {
    const upload = await appUnderTest.fetch(`/data/files?type=${encodeURIComponent(file.type)}`, {
      method: "POST",
      headers: { "Content-Type": file.type },
      body: file.bytes,
    });
    expect(upload.status, await upload.clone().text()).toBe(200);
  }

  /** Upload a file through the cloud's own route, as a browser on another device would. */
  async function uploadThroughCloud(file: OwedFile): Promise<void> {
    const put = await cloudApp(appUnderTest).fetch(
      `/data/files?type=${encodeURIComponent(file.type)}`,
      {
        method: "POST",
        headers: { "Content-Type": file.type },
        body: file.bytes,
      },
    );
    const putBody = (await put.json()) as { key?: string };
    expect(put.status, JSON.stringify(putBody)).toBe(200);
    expect(putBody.key, "the cloud stored the bytes under another key").toBe(file.key);
    expect(await inS3(file.key)).toBe(true);
  }

  /**
   * Assert the state Drive's page shows for a file, from the two requests that
   * Drive sends and Drive's own decision. The cloud's check of its storage may
   * fail once under load; the page then says "Unknown" and asks again, and so
   * does this.
   */
  async function expectDriveState(id: string, expected: "not-in-cloud-yet" | "synced") {
    const where = encodeURIComponent(JSON.stringify({ id: { in: [id] } }));
    const ask = async <T>(path: string): Promise<T | null> => {
      const res = await drive.fetch(path);
      const text = await res.text();
      if (res.status !== 200) throw new Error(`${path} answered ${res.status}: ${text}`);
      return (JSON.parse(text) as { records: T[] }).records[0] ?? null;
    };
    await eventually(
      async () => {
        const local = await ask<DriveRecord>(`/data/records?deleted=include&where=${where}`);
        const record = await ask<CloudRecord>(
          `/cloud/data/records?include=stand-in-urls&where=${where}`,
        );
        const state = syncStatus(local, { kind: "answered", record });
        if (state !== expected) {
          throw new Error(`Drive says ${state} and not ${expected}: ${JSON.stringify(record)}`);
        }
      },
      { timeoutMs: 30_000, intervalMs: 3_000 },
    );
  }

  /**
   * Assert how the cloud answers every read of an original and its stand-in,
   * asked as the app under test asks from a browser.
   *
   * A file `"awaiting-upload"` gets no URL from any read. The detail route
   * reports the original's state, the listing flags the stand-in's size,
   * `file-url` refuses with 409, and the batch route names the id. A file
   * `"served"` gets a signed URL from every read, and the URL fetches its
   * bytes. The lazy reads ask whether the file is in S3 first, either from
   * Drive's bytes watermark or with a HEAD under the app's own role.
   */
  async function expectCloudReads(
    files: { original: OwedFile; standIn: OwedFile },
    expected: { original: "awaiting-upload" | "served"; standIn: "awaiting-upload" | "served" },
  ): Promise<void> {
    const cloudUnderTest = cloudApp(appUnderTest);
    const { original, standIn } = files;
    const originalAwaiting = expected.original === "awaiting-upload";
    const standInAwaiting = expected.standIn === "awaiting-upload";

    const detail = await cloudUnderTest.fetch(`/data/records/${original.id}`);
    const detailBody = (await detail.json()) as { record?: { availability?: { state: string } } };
    expect(detail.status, JSON.stringify(detailBody)).toBe(200);
    expect(detailBody.record?.availability?.state, JSON.stringify(detailBody)).toBe(
      originalAwaiting ? "awaiting-upload" : "instant",
    );

    // The listing a grid resolves its tiles from. It folds the stand-in into
    // its original's size summary, and each size carries either a URL or the
    // awaiting flag.
    const where = encodeURIComponent(JSON.stringify({ id: original.id }));
    const listed = await cloudUnderTest.fetch(`/data/records?include=stand-in-urls&where=${where}`);
    const listedBody = (await listed.json()) as {
      records?: Array<{
        id: string;
        availability?: { state: string };
        stand_ins?: {
          sizes: Array<{ record_id: string | null; url?: string; awaiting_upload?: true }>;
        };
      }>;
    };
    const listedText = JSON.stringify(listedBody);
    expect(listed.status, listedText).toBe(200);
    const row = listedBody.records?.find((r) => r.id === original.id);
    expect(row?.availability?.state, listedText).toBe(
      originalAwaiting ? "awaiting-upload" : "instant",
    );
    for (const [file, awaiting] of [
      [original, originalAwaiting],
      [standIn, standInAwaiting],
    ] as const) {
      const size = row?.stand_ins?.sizes.find((s) => s.record_id === file.id);
      expect(size, `the size summary names no size for ${file.id}: ${listedText}`).toBeDefined();
      expect(size!.awaiting_upload === true, listedText).toBe(awaiting);
      expect(size!.url !== undefined, listedText).toBe(!awaiting);
      if (!awaiting) {
        const fetched = await fetch(size!.url!);
        expect(fetched.status, `the listed URL for ${file.id} answered ${fetched.status}`).toBe(
          200,
        );
        expect(Buffer.from(await fetched.arrayBuffer()).equals(file.bytes)).toBe(true);
      }
    }

    for (const [file, awaiting] of [
      [original, originalAwaiting],
      [standIn, standInAwaiting],
    ] as const) {
      const fileUrl = await cloudUnderTest.fetch(`/data/records/${file.id}/file-url`);
      const fileUrlBody = (await fileUrl.json()) as { error?: string; url?: string };
      if (awaiting) {
        expect(fileUrl.status, JSON.stringify(fileUrlBody)).toBe(409);
        expect(fileUrlBody.error).toBe("AwaitingUpload");
      } else {
        expect(fileUrl.status, JSON.stringify(fileUrlBody)).toBe(200);
        const fetched = await fetch(fileUrlBody.url!);
        expect(fetched.status, `the signed URL for ${file.id} answered ${fetched.status}`).toBe(
          200,
        );
        expect(Buffer.from(await fetched.arrayBuffer()).equals(file.bytes)).toBe(true);
      }
    }

    // The desktop's copy is gone while the cloud waits, so Drive says that no
    // copy has reached the cloud, and never "Synced".
    await expectDriveState(original.id, originalAwaiting ? "not-in-cloud-yet" : "synced");

    const batch = await cloudUnderTest.fetch("/data/records/file-urls", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [original.id, standIn.id] }),
    });
    const batchBody = (await batch.json()) as {
      urls?: Record<string, { url: string }>;
      awaitingUpload?: string[];
    };
    const batchText = JSON.stringify(batchBody);
    expect(batch.status, batchText).toBe(200);
    expect(batchBody.urls?.[original.id] !== undefined, batchText).toBe(!originalAwaiting);
    expect(batchBody.urls?.[standIn.id] !== undefined, batchText).toBe(!standInAwaiting);
    expect([...(batchBody.awaitingUpload ?? [])].sort(), batchText).toEqual(
      [...(originalAwaiting ? [original.id] : []), ...(standInAwaiting ? [standIn.id] : [])].sort(),
    );
  }

  /**
   * The desktop's count of files the cloud is still owed on Drive's channel,
   * from the integrity check the operator runs. The check sends a row-less
   * exchange, so it also moves the cloud's walk.
   */
  async function driveFilesOwed(): Promise<OwedFiles> {
    const res = await drive.fetch("/sync/verify", { method: "POST" });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const { channels } = JSON.parse(text) as {
      channels: Array<{
        appId: string;
        result: { supported: boolean; filesOwed: number; filesOwedCapped: boolean } | null;
        error: string | null;
      }>;
    };
    const channel = channels.find((c) => c.appId === "starkeep-drive");
    expect(channel?.result?.supported, text).toBe(true);
    return { count: channel!.result!.filesOwed, capped: channel!.result!.filesOwedCapped };
  }

  /**
   * The owed-file count a row-ahead step judges its own files against. A warm
   * stack may hold files an earlier run lost for good, which stay owed on every
   * later run (STA-321), so the step judges only the change from here.
   *
   * The step reads it with sync paused and before its own bytes return: a
   * node counts only files it holds, so the count leaves the step's files out,
   * and no upload or download moves it until the step restores them.
   */
  async function owedBeforeStepBytes(): Promise<OwedFiles> {
    const start = await driveFilesOwed();
    if (start.count > 0) {
      console.log(
        `[e2e-aws] ${start.count} file(s) already owed before this step's bytes, left by ` +
          "earlier steps or runs; the step judges only the change from this count",
      );
    }
    return start;
  }

  // The title stays the same on every run, because scenarios cite these tests
  // by full name. The stack prefix goes to the log instead.
  (AWS_TESTS_ENABLED ? describe : describe.skip)(
    `tier-3 cloud journey: ${app.appId}, on a real AWS account`,
    () => {
      // Teardown runs only on a fully green journey. A failed step leaves the
      // real cloud resources up so they can be inspected; the disposable stack is
      // idempotent, so the next run reuses (and eventually tears down) it. `bail:
      // 1` stops at the first failure, and the helper's afterEach still fires for
      // that failing test, so the outcome is set before afterAll decides.
      const outcome = trackRunOutcome();
      let holdsPrefix = false;
      // When this run began, so the app's log read skips an earlier run's lines.
      let runStart = new Date();

      // The run dir persists between runs so a kept-up cloud stack can be reused
      // (config.json) and its admin user re-signed-in (admin.json) — but the
      // LOCAL node state in that same dir must be fresh every run, or the last
      // run's registry and auth leak into this one. See resetLocalNodeState for
      // the two failure modes this prevents (stale schema; a stale sign-in
      // starting sync before the sign-in step does).
      beforeAll(async () => {
        // A throw in here skips every test, so no `afterEach` fires and the
        // outcome would stay passing — and afterAll would tear the stack down
        // on a run that tested nothing. The suite promises that a failed run
        // leaves the cloud up for debugging; a run that failed before it
        // started is still a failed run.
        console.log(`[e2e-aws] journey for ${app.appId} on stack prefix ${STACK_PREFIX}`);
        outcome.markFailed();
        // A live deployment's prefix stops the run here, before any AWS call
        // and before the run lock. `holdsPrefix` stays false, so the afterAll
        // tears nothing down.
        refuseUnlessDisposable(STACK_PREFIX);
        runStart = new Date();
        // The profile describes an app that is actually there, and is actually
        // that app. Checked here because everything downstream trusts it: the
        // install CLI resolves the app by scanning for this id, so a profile
        // naming the wrong directory fails as "no app with manifest id X",
        // fifteen minutes and one Pulumi-provisioned stack into the run. One
        // stat and one JSON parse buy that back.
        const manifestPath = join(app.appDir, "starkeep.manifest.json");
        if (!existsSync(manifestPath)) {
          throw new Error(
            `${app.appId}'s profile points at ${app.appDir}, which holds no ` +
              "starkeep.manifest.json. appDir must be the app's own source directory.",
          );
        }
        const declaredId = (JSON.parse(readFileSync(manifestPath, "utf-8")) as { id?: string }).id;
        if (declaredId !== app.appId) {
          throw new Error(
            `${app.appDir} declares id "${declaredId}", but the profile calls it ` +
              `"${app.appId}". The install CLI resolves the app by the manifest id.`,
          );
        }

        // The app's own refusal to start, before the first AWS call. A machine
        // state that would take the run down — a dev server already holding the
        // app's directory, say — costs fifteen minutes and one Pulumi-provisioned
        // stack to discover any later.
        await app.preflight?.();
        if (options.runStateDir === undefined) {
          const notice = legacyRunStateNotice(STACK_PREFIX);
          if (notice) console.log(notice);
        }
        // Every worktree shares the prefix's folder, so a second run would
        // delete this one's live database below. Refuse it instead.
        const takeover = acquireRunLock(paths, REPO_ROOT);
        holdsPrefix = true;
        if (takeover) console.log(takeover);
        resetLocalNodeState(paths);
        // Everything above succeeded, so the run is back to being judged by its
        // tests.
        outcome.clearFailed();
      });

      // The teardown may take most of an hour (`TEARDOWN_TIMEOUT_MS`), so the
      // hook outlasts vitest's 30-minute default.
      // A run that never took the prefix started nothing and touched no stack,
      // and its teardown advice could aim at a stack another run still uses.
      afterAll(async () => {
        if (!holdsPrefix) return;
        try {
          await endJourney();
        } finally {
          releaseRunLock(paths);
        }
      }, TEARDOWN_HOOK_TIMEOUT_MS);

      /**
       * Read the app's error lines since the run began and keep them in the run
       * state, then uninstall the app under test. Each uninstall deletes the
       * app's log groups with their lines (APP-DEV-376). The read never fails
       * the step: it reports a log it could not read, and the step goes on.
       */
      async function uninstallAppUnderTest(): Promise<void> {
        const manifest = JSON.parse(
          readFileSync(join(app.appDir, "starkeep.manifest.json"), "utf-8"),
        ) as Parameters<typeof appFunctionNames>[0];
        const logs = new CloudWatchLogsClient({ region: REGION });
        const { report } = await keepAppErrorLines({
          filterLogEvents: (input) => logs.send(new FilterLogEventsCommand(input)),
          functionNames: appFunctionNames(manifest, STACK_PREFIX, app.appId),
          appId: app.appId,
          runStart,
          runStateDir: paths.dataDir,
        });
        console.log(report);
        await runInstallCli("cli-uninstall-app", [app.appId], paths, session);
      }

      async function endJourney(): Promise<void> {
        // A CLI call that a timed-out step left running must not outlive the
        // journey, nor run on while a teardown deletes what it works on.
        await stopLiveCliProcesses();
        await lds?.stop();
        if (outcome.failed) {
          console.log(
            "[e2e-aws] journey failed — leaving cloud resources up for debugging. " +
              "To tear down by hand, preview the teardown, then run it without --dry-run: " +
              `STARKEEP_DIR=${paths.dataDir} scripts/teardown-bootstrap.sh --dry-run --prefix ${STACK_PREFIX} --region ${REGION}`,
          );
          return;
        }
        // `none`, or a value that names no setting, keeps the stack.
        const script = outcome.teardownScript(TEARDOWN);
        if (!script) {
          console.log(`[e2e-aws] STARKEEP_AWS_TEARDOWN=${TEARDOWN} — leaving cloud resources up`);
          return;
        }
        await runTeardownScript(script, paths);
        await expectNoNoticeAuthorizer(STACK_PREFIX, REGION);
      }

      it("bootstrap stack: create if missing, verify outputs", async () => {
        const result = await ensureBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION });
        outputs = result.outputs;
        emailCanChange = result.emailCanChange;
        console.log(
          `[e2e-aws] bootstrap stack ${result.created ? "created" : "verified"}; pool ${outputs.userPoolId}, EmailCanChange ${emailCanChange}`,
        );
        expect(outputs.userPoolId).toMatch(new RegExp(`^${REGION}_`));

        // Seed (or refresh) the CLI-facing config from stack outputs, keeping
        // any cloud-data-server outputs from a previous kept-up run.
        config = stackConfigFrom(readConfig(paths), STACK_PREFIX, outputs, app.appDir);
        writeConfig(paths, config);
      });

      it("scripts/update-bootstrap.sh finds nothing to change on the stack just verified", async () => {
        // The step above brought the stack to this checkout's template, so the
        // operator's update script must preview no change. A difference means
        // the script renders a template the suite does not deploy, and every
        // live deployment would take an update nobody tested.
        const output = await runCliProcess(
          "bash",
          [
            join(REPO_ROOT, "scripts", "update-bootstrap.sh"),
            "--prefix",
            STACK_PREFIX,
            "--region",
            REGION,
            "--deployment-name",
            E2E_DEPLOYMENT_NAME,
          ],
          {
            label: "update-bootstrap.sh",
            timeoutMs: 10 * 60_000,
            env: { ...process.env, STARKEEP_DIR: paths.dataDir, AWS_REGION: REGION },
          },
        );
        expect(output).toContain("The stack already matches this template.");
      });

      it("admin user exists and signs in through Cognito + Identity Pool", async () => {
        ({ admin, session } = await signInTestAdmin(paths, config));
        expect(session.idToken.split(".")).toHaveLength(3);
        expect(session.awsCredentials.accessKeyId).toBeTruthy();
      });

      const costReport = costReportSteps({
        paths,
        session: () => session,
        accountId: () => outputs.managerRoleArn.split(":")[4]!,
      });
      costReport.defineBaseline();

      const entitlements = app.accountApps
        ? entitlementSteps({ app, paths, config: () => config, admin: () => admin, cloudAppAs })
        : undefined;
      entitlements?.defineBeforeUpdate();

      it("installs cloud-data-server via the real CLI", async () => {
        // --ephemeral: these resources are torn down every run, so skip the
        // production data-protection hardening (versioning/SSE/public-access-block
        // + DSQL deletion protection) and let forceDestroy empty the bucket on
        // teardown. Real installs never pass this flag — see isEphemeralInstall.
        await runInstallCli("cli-install-cloud-data-server", ["--ephemeral"], paths, session);
        // The CLI rewrites config.json with apiGatewayUrl / s3Bucket / auroraEndpoint.
        config = readConfig(paths)!;
        expect(config.apiGatewayUrl).toMatch(/^https:\/\//);
        expect(config.auroraEndpoint).toBeTruthy();

        const health = await fetch(`${config.apiGatewayUrl}/health`);
        expect(health.status).toBe(200);

        // Defense in depth: a warm kept-up stack means the broker Lambda from a
        // prior run answers /health = 200 even if *this* run's redeploy silently
        // failed (e.g. Pulumi errored on a resource but the CLI exited 0). Prove
        // the live broker is running the bundle this checkout just built by
        // matching AWS's CodeSha256 against the deployed dist.zip's hash. This
        // passes on a legitimate no-change re-run (live code == built bundle) and
        // fails only when the running code is stale.
        // Read with the ambient operator credentials (the default provider
        // chain), NOT the admin-app session: the admin role is deliberately not a
        // superuser and has no standing lambda:GetFunctionConfiguration. This is a
        // test-side verification read of AWS state, so it mirrors how
        // ensureBootstrapStack's CloudFormation client runs on ambient creds.
        const lambda = new LambdaClient({ region: REGION });
        const fn = await lambda.send(
          new GetFunctionConfigurationCommand({
            FunctionName: `${STACK_PREFIX}-app-cloud-data-server-api`,
          }),
        );
        expect(fn.CodeSha256).toBe(cloudDataServerBundleSha256Base64());
      });

      it("the sign-in pool matches the stack's email setting, and no client lets people change their own email address", async () => {
        // Only a cloud that was created with the setting holds "yes". A cloud
        // from before it holds "no", or no value until an update changes a
        // resource. A stack whose value differs from its pool fails its next
        // update.
        const pool = await readSignInPool(outputs.userPoolId);
        expect(pool.emailCanChange).toBe(emailCanChange === "yes");
        // The bootstrap's two clients and the install's three.
        expect(Object.keys(pool.clients).length).toBeGreaterThanOrEqual(5);
        for (const [name, { scopes, authFlows }] of Object.entries(pool.clients)) {
          expect(scopes, name).not.toContain("aws.cognito.signin.user.admin");
          // A token of the password API carries the scope whatever the client
          // allows, so only the flow that needs AWS credentials may be on.
          expect([...(authFlows ?? [])].sort(), name).toEqual([
            "ALLOW_ADMIN_USER_PASSWORD_AUTH",
            "ALLOW_REFRESH_TOKEN_AUTH",
          ]);
        }
      });

      costReport.defineAfterInstall();

      it("boots a local data server against the real cloud", async () => {
        // Boot signed out, as a machine is before its owner signs in: no
        // device session. Sync waits for the "signs
        // this machine in" step below, so the later `shipped > 0` assertion
        // depends on that sign-in.
        // Share the run-state dir as the LDS's STARKEEP_DIR, so config.json (written
        // by the cloud-data-server install) and data.db (the LDS's registry) live in
        // one dir — the single-root model the install CLIs also use, mirroring
        // ~/.starkeep in production. Pass the full on-disk config so the boot write
        // preserves the install's apiGatewayUrl/auroraEndpoint rather than clobbering
        // them.
        //
        // Assert that precondition rather than assume it: a session left by a
        // prior run would start sync before the sign-in step and make the later
        // `shipped > 0` pass for the wrong reason. resetLocalNodeState clears it;
        // this is the guard that keeps it true.
        expect(
          existsSync(join(paths.dataDir, "device-session.json")),
          "boot must be signed out — the sign-in is exercised below",
        ).toBe(false);

        lds = await startLocalDataServer({
          starkeepDir: paths.dataDir,
          config: { ...config } as Record<string, unknown>,
          signIn: false,
        });
        drive = await driveCreds(lds.url);
      });

      it("installs Drive in the cloud (User-Data-Owner identity)", async () => {
        // The cloud install creates Drive's secret itself. It shares nothing with
        // the secret the local data server minted for Drive at boot: the desktop
        // syncs with its device token, so the two keys never need to agree.
        await runInstallCli("cli-install-drive", [], paths, session);
        expect(await loadCloudSecret(drive.appId)).not.toBe(drive.hmacSecret);
        const res = await cloudApp(drive).fetch("/health");
        expect(res.status).toBe(200);
      });

      it("signs this machine in, which is what starts sync", async () => {
        // The admin signs in on the pool's device client — real Cognito — and the
        // local data server takes the session. Every cloud call then carries the
        // device token alone, on the broker's device-token branch.
        // After Drive's cloud install, so the first exchange finds the channel.
        const signedIn = await signInThisMachine(lds!.url, config, admin);
        expect(signedIn.state).toBe("signed-in");
      });

      it(`installs ${app.appId} in the cloud with no local install (bundle, Lambda, routes)`, async () => {
        // The cloud first, on a machine that has never installed the app. The
        // cloud install creates its own secret and reads nothing under
        // STARKEEP_DIR.
        const local = new DatabaseSync(join(paths.dataDir, "data.db"), { readOnly: true });
        try {
          const query = sqliteCompiler
            .selectFrom("platform_app_registry")
            .select("app_id")
            .where("app_id", "=", app.appId)
            .compile();
          expect(local.prepare(query.sql).get(...(query.parameters as string[]))).toBeUndefined();
        } finally {
          local.close();
        }

        await runInstallCli("cli-install-app", [app.appId], paths, session);
        await loadCloudSecret(app.appId);
        // Nor does it write beside a local install that is not there.
        expect(existsSync(join(paths.dataDir, "app-creds", `${app.appId}.json`))).toBe(false);

        const res = await cloudApp({ appId: app.appId }).fetch("/health");
        expect(res.status).toBe(200);
      });

      entitlements?.defineAfterUpdate();

      it(`the cloud ${app.appId} writes an app-private row before any desktop holds the app`, async () => {
        const table = app.appTable;
        const insert = await cloudApp({ appId: app.appId }).fetch(`/app-data/db/${table.name}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ row: table.row(cloudFirstRowId) }),
        });
        expect(insert.status).toBe(200);
      });

      it(`installs ${app.appId} locally while this machine is signed out: the app works, its sync waits`, async () => {
        const out = await fetch(`${lds!.url}/auth/sign-out`, { method: "POST" });
        expect(out.status).toBe(200);

        // The manifest is read from the app's own directory rather than restated
        // here: the local install and the cloud install must agree about what the
        // app asked for, and a copy in this file could only ever disagree.
        const manifest = JSON.parse(
          readFileSync(join(app.appDir, "starkeep.manifest.json"), "utf-8"),
        ) as Record<string, unknown>;
        appUnderTest = await installAppDirect(lds!.url, manifest);
        expect(appUnderTest.hmacSecret).not.toBe(cloudSecret(app.appId));

        // The app works against the local data server at once; the cloud's row
        // is not here yet.
        const rows = await appUnderTest.fetch(`/app-data/db/${app.appTable.name}`);
        expect(rows.status).toBe(200);
        expect(await rows.text()).not.toContain(cloudFirstRowId);

        // With no credential, the supervisor's rescan starts no channel for the
        // app; the next sign-in's rescan is what starts it.
        const statusRes = await appUnderTest.fetch("/sync/status");
        const { perApp } = (await statusRes.json()) as { perApp: Array<{ appId: string }> };
        expect(perApp.map((e) => e.appId)).not.toContain(app.appId);
      });

      it(`signing back in starts ${app.appId}'s channel, which pulls the row the cloud app wrote`, async () => {
        const signedIn = await signInThisMachine(lds!.url, config, admin);
        expect(signedIn.state).toBe("signed-in");

        await eventually(
          async () => {
            await appUnderTest.fetch("/sync/now", { method: "POST" });
            const rows = await appUnderTest.fetch(`/app-data/db/${app.appTable.name}`);
            expect(await rows.text()).toContain(cloudFirstRowId);
          },
          { timeoutMs: 60_000, intervalMs: 2_000 },
        );
        const statusRes = await appUnderTest.fetch("/sync/status");
        const { perApp } = (await statusRes.json()) as {
          perApp: Array<{ appId: string; lastError: string | null }>;
        };
        expect(perApp.find((e) => e.appId === app.appId)?.lastError).toBeNull();
      });

      it(`syncs a record to the cloud: row + blob under Drive, origin ${app.appId}`, async () => {
        const { record } = await createRecordWithBytes(appUnderTest, {
          type: commonDataFile.type,
          contentType: commonDataFile.contentType,
          bytes: commonDataFileBytes,
          fileName: commonDataFile.fileName,
        });
        syncedRecordId = record.id;

        // /sync/now requires app auth at the LDS gate (it's not a loopback-
        // exempt path), so drive it through an installed app's signed fetch.
        // `drive` here is the LdsApp from driveCreds — its dataServerUrl is the
        // local LDS, distinct from cloudApp(drive) which targets the broker.
        //
        // Driven in a converge loop, and asserted on the record reaching the
        // cloud rather than on a single round's `shipped` count. Creating a
        // record nudges a background exchange on a 50 ms debounce, so an
        // explicit `/sync/now` can truthfully report "shipped 0" for a record
        // that the background round already carried up — that count answers
        // which round got there first, not whether sync worked. (The LDS unit
        // suite meets the same race; see sync-over-wire.test.ts.)
        const cloudDrive = cloudApp(drive);
        let synced: { id: string; originAppId?: string; origin_app_id?: string };
        try {
          synced = await eventually(async () => {
            const sync = await drive.fetch("/sync/now", { method: "POST" });
            expect(sync.status).toBe(200);

            // Filtered by id: a stack kept up across runs holds more records
            // than one unfiltered page returns.
            const listRes = await cloudDrive.fetch(
              `/data/records?where=${encodeURIComponent(JSON.stringify({ id: syncedRecordId }))}`,
            );
            expect(listRes.status).toBe(200);
            const { records } = (await listRes.json()) as {
              records: Array<{ id: string; originAppId?: string; origin_app_id?: string }>;
            };
            const found = records.find((r) => r.id === syncedRecordId);
            if (!found) throw new Error(`record ${syncedRecordId} has not reached the cloud yet`);
            return found;
          });
        } catch (err) {
          // The supervisor swallows per-engine exchange failures into a logged
          // `lastError` and still returns 200 with shipped: 0, so the HTTP
          // response cannot distinguish "nothing to ship" from "every round
          // threw". Without these lines a sync failure here presents only as a
          // count that didn't move, which is what makes it hard to diagnose.
          const syncLines = (lds?.logs() ?? "")
            .split("\n")
            .filter((l) => /\[sync|sync\]|exchange|drive/i.test(l));
          console.error(
            `[e2e-aws] sync did not reach the cloud. LDS sync log:\n${
              syncLines.length > 0 ? syncLines.join("\n") : "(no sync lines logged)"
            }`,
          );
          throw err;
        }
        expect(synced.originAppId ?? synced.origin_app_id).toBe(app.appId);

        // Blob round-trip from S3 through the broker's presigned file-url.
        const urlRes = await cloudApp(drive).fetch(`/data/records/${syncedRecordId}/file-url`);
        expect(urlRes.status).toBe(200);
        const { url } = (await urlRes.json()) as { url: string };
        const blob = await fetch(url);
        expect(blob.status).toBe(200);
        expect(Buffer.from(await blob.arrayBuffer()).equals(commonDataFileBytes)).toBe(true);
      });

      it("cross-app labels round-trip against real DSQL: write, hydrate, reverse query, retract", async () => {
        // The only place the shipped label code meets a real DSQL cluster.
        // Everything else in CI runs against SQLite or a scripted fake, so three
        // things are untested until here: that DSQL accepts the reverse index at
        // all, that `value asc nulls first` is valid where SQLite needs no
        // spelling, and that a multi-row ON CONFLICT DO UPDATE commits.
        const cloudUnderTest = cloudApp(appUnderTest);
        const { flag, valued } = app.labelKeys;

        // Two labels in one batch — one valueless, one valued — on the record
        // that synced up above.
        //
        // Both are keys the app actually declares in its manifest, which is load
        // bearing rather than cosmetic: the broker rejects an undeclared key with
        // a 400, so an inert test string would fail here and not at the thing this
        // step is testing. That is why the keys arrive on the app profile instead
        // of being written down here — a name in this file could go stale against
        // the manifest, and the failure would look like a broker fault.
        //
        // Neither may be the app's size-class key: a size-class label claims the
        // record is a derived rung of some original, which would make later steps
        // read this record as its own variant.
        const write = await cloudUnderTest.fetch("/data/labels", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            labels: [
              { recordId: syncedRecordId, key: flag },
              { recordId: syncedRecordId, key: valued, value: "e2e" },
            ],
          }),
        });
        expect(write.status).toBe(200);
        expect((await write.json()) as { written: number }).toEqual({ written: 2 });

        // The registry is readable cross-app — the reason keys are declared in a
        // manifest rather than counted at runtime.
        const keysRes = await cloudApp(drive).fetch(
          `/data/label-keys?app=${encodeURIComponent(app.appId)}`,
        );
        expect(keysRes.status).toBe(200);
        const { labelKeys } = (await keysRes.json()) as { labelKeys: Array<{ label: string }> };
        expect(labelKeys.map((k) => k.label)).toEqual(
          expect.arrayContaining([`${app.appId}/${flag}`, `${app.appId}/${valued}`]),
        );

        // Hydration: Drive holds no per-type grants but sees every app's labels
        // on a record it can read.
        const hydrated = await cloudApp(drive).fetch("/data/records?include=labels&limit=1000");
        const { records } = (await hydrated.json()) as {
          records: Array<{ id: string; labels?: Array<{ label: string; value: string | null }> }>;
        };
        const labelled = records.find((r) => r.id === syncedRecordId);
        expect(labelled?.labels?.map((l) => l.label).sort()).toEqual(
          [`${app.appId}/${flag}`, `${app.appId}/${valued}`].sort(),
        );

        // The reverse query — the thing labels exist for, and the query the
        // reverse index serves. Presence first.
        const presence = await cloudApp(drive).fetch(
          `/data/records?label=${encodeURIComponent(`${app.appId}/${flag}`)}&limit=1000`,
        );
        expect(presence.status).toBe(200);
        const presenceBody = (await presence.json()) as {
          records: Array<{ id: string }>;
          nextCursor: string | null;
        };
        expect(presenceBody.records.map((r) => r.id)).toContain(syncedRecordId);

        // Then the exact-value seek, which is why `value` is in the index key.
        const byValue = await cloudApp(drive).fetch(
          `/data/records?label=${encodeURIComponent(`${app.appId}/${valued}`)}&labelValue=e2e&limit=1000`,
        );
        const matched = (await byValue.json()) as { records: Array<{ id: string }> };
        expect(matched.records.map((r) => r.id)).toContain(syncedRecordId);

        const byWrongValue = await cloudApp(drive).fetch(
          `/data/records?label=${encodeURIComponent(`${app.appId}/${valued}`)}&labelValue=nope&limit=1000`,
        );
        const unmatched = (await byWrongValue.json()) as { records: Array<{ id: string }> };
        expect(unmatched.records.map((r) => r.id)).not.toContain(syncedRecordId);

        // Retraction is a tombstone, and `deleted_at` being a key column of the
        // reverse index is what keeps tombstones out of the scanned range.
        const retract = await cloudUnderTest.fetch("/data/labels/retract", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ labels: [{ recordId: syncedRecordId, key: valued }] }),
        });
        expect(retract.status).toBe(200);

        const afterRetract = await cloudApp(drive).fetch(
          `/data/records?label=${encodeURIComponent(`${app.appId}/${valued}`)}&limit=1000`,
        );
        const remaining = (await afterRetract.json()) as { records: Array<{ id: string }> };
        expect(remaining.records.map((r) => r.id)).not.toContain(syncedRecordId);

        // ...and the valueless label on the same record is untouched by it.
        const stillFlagged = await cloudApp(drive).fetch(
          `/data/records?label=${encodeURIComponent(`${app.appId}/${flag}`)}&limit=1000`,
        );
        const flagged = (await stillFlagged.json()) as { records: Array<{ id: string }> };
        expect(flagged.records.map((r) => r.id)).toContain(syncedRecordId);

        // Now put the record back the way this step found it: later steps read
        // this same record, and a label left on it is state leaking across steps.
        // Retracting this one also covers the valueless retract path, which the
        // valued retraction above does not.
        const retractFlag = await cloudUnderTest.fetch("/data/labels/retract", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ labels: [{ recordId: syncedRecordId, key: flag }] }),
        });
        expect(retractFlag.status).toBe(200);

        const afterFlagRetract = await cloudApp(drive).fetch(
          `/data/records?label=${encodeURIComponent(`${app.appId}/${flag}`)}&limit=1000`,
        );
        const unflagged = (await afterFlagRetract.json()) as { records: Array<{ id: string }> };
        expect(unflagged.records.map((r) => r.id)).not.toContain(syncedRecordId);
      });

      it("re-running a cloud install keeps the secret it created, and sync still validates", async () => {
        // A reinstall must not rotate the key: the app's warm Lambdas and the
        // verifier both cache it. The put is create-only, so the parameter the
        // first install created survives the second untouched.
        const before = cloudSecret(drive.appId);
        await runInstallCli("cli-install-drive", [], paths, session);
        expect(await loadCloudSecret(drive.appId)).toBe(before);

        const health = await cloudApp(drive).fetch("/health");
        expect(health.status).toBe(200);

        const sync = await drive.fetch("/sync/now", { method: "POST" });
        expect(sync.status).toBe(200);
        const statusRes = await drive.fetch("/sync/status");
        const { perApp } = (await statusRes.json()) as {
          perApp: Array<{ appId: string; lastError: string | null }>;
        };
        expect(perApp.find((e) => e.appId === "starkeep-drive")?.lastError).toBeNull();
      });

      it("a photo deleted without a network stays deleted after the cloud records its measurements (SYNC-550)", async () => {
        // The merge's guarded write meets Aurora DSQL only here.
        const { record } = await createRecordWithBytes(appUnderTest, {
          type: commonDataFile.type,
          contentType: commonDataFile.contentType,
          bytes: Buffer.concat([commonDataFileBytes, randomBytes(8)]),
          fileName: `deleted-${commonDataFile.fileName}`,
        });
        const byId = encodeURIComponent(JSON.stringify({ id: record.id }));
        const listedBy = async (server: LdsApp) => {
          const res = await server.fetch(`/data/records?where=${byId}`);
          expect(res.status).toBe(200);
          return ((await res.json()) as { records: unknown[] }).records.length;
        };
        const syncUntilCloudLists = (count: number) =>
          eventually(
            async () => {
              expect((await drive.fetch("/sync/now", { method: "POST" })).status).toBe(200);
              expect(await listedBy(cloudApp(drive))).toBe(count);
            },
            { timeoutMs: 60_000, intervalMs: 2_000 },
          );
        await syncUntilCloudLists(1);

        // A signed-out machine keeps its data and exchanges nothing.
        const out = await fetch(`${lds!.url}/auth/sign-out`, { method: "POST" });
        expect(out.status).toBe(200);
        const deleted = await appUnderTest.fetch(`/data/records/${record.id}`, {
          method: "DELETE",
        });
        expect(deleted.status).toBe(200);
        const measured = await cloudApp(appUnderTest).fetch(`/data/records/${record.id}/metadata`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ typeId: commonDataFile.type, metadata: commonDataFile.metadata }),
        });
        expect(measured.status).toBe(200);
        expect(await listedBy(cloudApp(drive))).toBe(1);

        const signedIn = await signInThisMachine(lds!.url, config, admin);
        expect(signedIn.state).toBe("signed-in");
        await syncUntilCloudLists(0);
        expect((await drive.fetch("/sync/now", { method: "POST" })).status).toBe(200);
        expect(await listedBy(drive)).toBe(0);
      });

      (appWritesImages ? it : it.skip)(
        "a row reaches the cloud ahead of its file, and the cloud's bytes watermark waits for the file",
        async () => {
          // A photograph and its stand-in whose bytes this node has lost, so
          // their uploads fail every round until the bytes come back. The rows
          // ship at once without waiting for their files, and the cloud's bytes
          // watermark is what remembers the owed uploads. The real parts under
          // test are the `_starkeep_byte_coverage` table in Drive's schema under
          // Drive's role, and the cloud's walk, which checks each file with an S3
          // HEAD.
          const files = await rowAheadOfItsFile(randomBytes(64_000));
          const { original, standIn } = files;
          await expectBytesWatermark(drive, original.version, "below");

          // The cloud lists the photograph but signs no URL for it or for its
          // stand-in, so a browser shows a placeholder rather than a broken image.
          await expectCloudReads(files, {
            original: "awaiting-upload",
            standIn: "awaiting-upload",
          });

          // The bytes appear on the desktop. Sync stays paused until the
          // desktop has counted them, so no round uploads them first. A node
          // counts only files it holds, so the count waits for the bytes too.
          const pause = await drive.fetch("/sync/pause", { method: "POST" });
          expect(pause.status, await pause.clone().text()).toBe(200);
          let owedAtStart: OwedFiles;
          try {
            owedAtStart = await owedBeforeStepBytes();
            await restoreDesktopBytes(original);
            await restoreDesktopBytes(standIn);
            expect(
              filesOwedSince(owedAtStart, await driveFilesOwed()),
              "the desktop counts the step's two files as owed to the cloud",
            ).toBeGreaterThanOrEqual(2);
          } finally {
            const resume = await drive.fetch("/sync/resume", { method: "POST" });
            expect(resume.status, await resume.clone().text()).toBe(200);
          }

          // The next rounds upload both files without re-shipping the rows, and
          // the cloud's walk moves past them.
          await eventually(
            async () => {
              await syncDesktop();
              for (const { key } of [original, standIn]) {
                if (!(await inS3(key))) throw new Error(`${key} has not reached S3`);
              }
              await expectBytesWatermark(drive, standIn.version, "past");
            },
            { timeoutMs: 120_000, intervalMs: 3_000 },
          );
          await expectCloudReads(files, { original: "served", standIn: "served" });
          expect(
            filesOwedSince(owedAtStart, await driveFilesOwed()),
            "files still owed once the walk passed the step's rows",
          ).toBe(0);
        },
      );

      (appWritesImages ? it : it.skip)(
        "a file that reaches S3 before the cloud's walk does is served at once",
        async () => {
          // The window a phone opens on every upload: its file is in S3, and
          // the cloud's bytes watermark has not moved, because the cloud walks
          // only when an exchange arrives. The lazy reads must find the file
          // with a HEAD rather than wait for the walk.
          //
          // The desktop's own uploader could close that window at any moment
          // with an exchange. The bytes go up through the cloud's own upload
          // route instead, with the desktop paused, so no exchange reaches the
          // cloud in between. They go
          // up in the phone's order: the stand-in first, then the original.
          const files = await rowAheadOfItsFile(randomBytes(56_000));
          const { original, standIn } = files;
          await expectCloudReads(files, {
            original: "awaiting-upload",
            standIn: "awaiting-upload",
          });

          const pause = await drive.fetch("/sync/pause", { method: "POST" });
          expect(pause.status, await pause.clone().text()).toBe(200);
          let owedAtStart: OwedFiles;
          try {
            owedAtStart = await owedBeforeStepBytes();
            // The stand-in lands while the original is still on the phone. A
            // grid paints the stand-in, and nothing hands out the original.
            await uploadThroughCloud(standIn);
            await expectCloudReads(files, { original: "awaiting-upload", standIn: "served" });

            // The walk passes a file only in order, so a stand-in in S3 does not
            // carry the watermark past the original it waits behind.
            await expectBytesWatermark(drive, original.version, "below");

            await uploadThroughCloud(original);
            await expectCloudReads(files, { original: "served", standIn: "served" });

            // The walk, which this exchange runs, now passes both rows. The
            // desktop never uploaded either file.
            await expectBytesWatermark(drive, standIn.version, "past");
            await restoreDesktopBytes(original);
            await restoreDesktopBytes(standIn);
          } finally {
            const resume = await drive.fetch("/sync/resume", { method: "POST" });
            expect(resume.status, await resume.clone().text()).toBe(200);
          }
          expect(
            filesOwedSince(owedAtStart, await driveFilesOwed()),
            "files still owed once the walk passed the step's rows",
          ).toBe(0);
        },
      );

      (appWritesImages ? it : it.skip)(
        "sends a stand-in before the larger original it stands in for, authored earlier",
        async () => {
          // The uploader's order: another node's photo list paints from
          // stand-ins, so the fast tier goes first. Written while sync is paused,
          // so both files are queued before the uploader looks, and the original
          // is the older row of the two.
          const pause = await drive.fetch("/sync/pause", { method: "POST" });
          expect(pause.status, await pause.clone().text()).toBe(200);
          let originalKey: string;
          let standInKey: string;
          try {
            const original = await writeRecord(appUnderTest, {
              type: "image/jpeg",
              contentType: "image/jpeg",
              bytes: randomBytes(8 * 1024 * 1024),
              fidelity: 480,
            });
            expectCreated(original, "the original");
            const standIn = await writeRecord(appUnderTest, {
              type: "image/avif",
              contentType: "image/avif",
              bytes: randomBytes(40_000),
              parentId: original.body.record!.id,
              standIn: { role: "smaller", fidelity: 320 },
            });
            expectCreated(standIn, "the stand-in");
            originalKey = (original.body.record as unknown as { object_storage_key: string })
              .object_storage_key;
            standInKey = (standIn.body.record as unknown as { object_storage_key: string })
              .object_storage_key;
          } finally {
            const resume = await drive.fetch("/sync/resume", { method: "POST" });
            expect(resume.status, await resume.clone().text()).toBe(200);
          }

          await eventually(
            async () => {
              await syncDesktop();
              for (const key of [originalKey, standInKey]) {
                if (!(await inS3(key))) throw new Error(`${key} has not reached S3`);
              }
            },
            { timeoutMs: 180_000, intervalMs: 3_000 },
          );
          // S3 stamps an object when its PUT completes, to the second. The
          // stand-in's PUT starts first and is a fraction of the size.
          const [standInAt, originalAt] = await Promise.all([
            s3LastModified(standInKey),
            s3LastModified(originalKey),
          ]);
          expect(standInAt!.getTime()).toBeLessThanOrEqual(originalAt!.getTime());
        },
      );

      // The same property on the app's own channel, which carries the app's
      // private files in its reserved `_starkeep_sync_records` table. The
      // cloud keeps that channel's bytes watermark in the app's own schema,
      // under the app's own role, through a different handler path than Drive's.
      // An app whose manifest declares no private files has no such channel.
      (appDeclaresFiles ? it : it.skip)(
        `${app.appId}'s own channel: an app-private file's row reaches the cloud ahead of the file`,
        async () => {
          const bytes = randomBytes(48_000);
          const contentHash = createHash("sha256").update(bytes).digest("hex");
          const subKey = `tier3-ahead-${contentHash.slice(0, 12)}.bin`;
          const register = await appUnderTest.fetch(
            `/app-data/files/${encodeURIComponent(subKey)}/record`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contentHash,
                mimeType: "application/octet-stream",
                sizeBytes: bytes.length,
              }),
            },
          );
          const registered = (await register.json()) as { key?: string };
          expect(register.status, JSON.stringify(registered)).toBe(200);
          const key = registered.key!;
          // The reserved table's row id is the file's object key.
          const version = localVersionOf(
            appSyncableTableName(app.appId, "_starkeep_sync_records"),
            key,
          );

          await eventually(
            async () => {
              await syncDesktop();
              await expectBytesWatermark(appUnderTest, version, "below");
            },
            { timeoutMs: 60_000, intervalMs: 2_000 },
          );
          expect(await inS3(key), `${key} reached S3 although this node never held it`).toBe(false);

          const presign = await appUnderTest.fetch("/app-data/files/presign", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ subKey, contentType: "application/octet-stream" }),
          });
          expect(presign.status, await presign.clone().text()).toBe(200);
          const { url } = (await presign.json()) as { url: string };
          const put = await fetch(url, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: bytes,
          });
          expect(put.status, await put.clone().text()).toBeLessThan(300);
          await eventually(
            async () => {
              await syncDesktop();
              if (!(await inS3(key))) throw new Error(`${key} has not reached S3`);
              await expectBytesWatermark(appUnderTest, version, "past");
            },
            { timeoutMs: 120_000, intervalMs: 3_000 },
          );
        },
      );

      it(`${app.appId} cloud static handler serves through CloudFront, and only there`, async () => {
        // The app root, spelled the way the platform can actually register it.
        // `/` is declared public and becomes `ANY /apps/<appId>`; the manifest's
        // reach is real here rather than aspirational.
        const res = await fetchWhenReady(`${config.publicBaseUrl}/apps/${app.appId}`);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("<");

        // The same route on the gateway's own hostname is refused: that origin
        // belongs to the consent pages, and an app's page and script must never
        // load beside them. The origin authorizer's identity source is the
        // header CloudFront adds, so the gateway refuses before invoking it.
        const direct = await fetch(`${config.apiGatewayUrl}/apps/${app.appId}`);
        expect(direct.status).toBe(401);
      });

      it("the app root's trailing-slash spelling is gated, and that is a platform limit", async () => {
        // Asserted rather than left as a surprise. API Gateway v2 refuses a route
        // key with an empty path segment, so `ANY /apps/<appId>/` cannot exist
        // beside `ANY /apps/<appId>` — the same limit that makes the manifest's
        // `GET /` collapse to the bare prefix. The trailing-slash spelling
        // therefore falls to the gated catch-all.
        //
        // It fails closed, which is why it is acceptable: an anonymous caller
        // gets 401 rather than the shell. Through CloudFront, which is how the
        // app is actually reached, a browser navigation to either spelling is
        // redirected to sign-in and a signed-in one is let through — so no user
        // meets this. It is pinned here so that if the routing ever changes, the
        // change is deliberate and visible rather than silent.
        const withSlash = await fetch(`${config.apiGatewayUrl}/apps/${app.appId}/`);
        expect(withSlash.status).toBe(401);
      });

      it("the edge answers 404 to an address that holds a step up, and passes every other name (ACCESS-1170)", async () => {
        const base = config.publicBaseUrl!;
        const albums = `/apps/${app.appId}/albums`;
        const wrong: string[] = [];
        // Three spellings differ: their percent encoding is broken or holds a null
        // character, so CloudFront itself answers 400 and the rule never runs. The
        // step names them one by one, and a change at CloudFront fails it.
        // The rule depends on how CloudFront decodes an incomplete letter, so a
        // change there fails the step too. Names with the code of a slash or a
        // percent sign share the answer (ACCESS-1174).
        for (const step of [...STEP_UPS, ...STEP_UPS_BEHIND_A_BROKEN_LETTER, ...REFUSED_NAMES]) {
          const refused = (REFUSED_BY_CLOUDFRONT as readonly string[]).includes(step);
          for (const path of [
            `${albums}/${step}/x`,
            `${albums}/${step}`,
            `/public-shares/x/file/${step}`,
          ]) {
            const { status, body, from } = await rawGet(base, path);
            const right = refused
              ? status === 400 && from === "CloudFront"
              : status === 404 && from === "edge function" && body === "Not found";
            if (!right) wrong.push(`${path} -> ${status} from ${from}: ${body.slice(0, 80)}`);
          }
        }
        expect(wrong).toEqual([]);

        // The gateway answers a visitor who is not signed in.
        for (const name of [
          "x",
          "a..b.js",
          "AC\\DC.jpg",
          "夏の写真..jpg",
          // CloudFront stops a function that works on each letter of such a name.
          "写".repeat(85),
        ]) {
          const { status, from } = await rawGet(base, `${albums}/${encodeURIComponent(name)}`);
          expect(from, name).toBe("gateway");
          expect([401, 403], name).toContain(status);
        }
        // An address of 2,000 characters passes, and a longer one does not (ACCESS-1175).
        const ofLength = (length: number) => `${albums}/`.padEnd(length, "x");
        expect([401, 403]).toContain((await rawGet(base, ofLength(2000))).status);
        expect(await rawGet(base, ofLength(2001))).toMatchObject({
          status: 404,
          from: "edge function",
          body: "Not found",
        });
        // The gateway refuses every name with an encoded percent sign, signed in or
        // not. The answer still shows that the edge passed the address on.
        const percent = await rawGet(base, `${albums}/${encodeURIComponent("100%.jpg")}`);
        expect(percent).toMatchObject({
          status: 400,
          from: "gateway",
          body: '{"message":"Bad Request"}',
        });
      });

      it(`${app.appId} data plane works through the cloud-served /api/local-data proxy`, async () => {
        // The seam that a cloud reinstall can break: the browser never signs; it
        // calls the app's OWN same-origin proxy (/api/local-data/...), served by
        // the cloud Lambda serving the app, which loads the app's HMAC secret from SSM
        // and forwards a *signed* request to the broker.
        //
        // This is what an app's own client does to read its library. A
        // client that hits the gateway directly with only a Cognito token gets
        // 401 "Missing X-Starkeep-App", and a manifest that routes only GET to
        // the proxy answers every write with 404.
        //
        // The requests below carry a session cookie because that is the only
        // way through: the gateway's session authorizer refuses the catch-all,
        // and the proxy refuses a caller it has not authenticated. The negative
        // test immediately after this one holds that closed.
        const cookie = await signInToApp(app.appId);
        // Through CloudFront: an app's session routes refuse the execute-api
        // hostname, which belongs to the consent pages.
        const proxyBase = `${config.publicBaseUrl}/apps/${app.appId}/api/local-data`;

        const listRes = await fetch(`${proxyBase}/data/records?limit=500`, {
          headers: { cookie },
        });
        expect(listRes.status).toBe(200);
        const { records } = (await listRes.json()) as { records: Array<{ id: string }> };
        expect(records.some((r) => r.id === syncedRecordId)).toBe(true);

        // A write verb through the proxy: the manifest's catch-all must be ANY,
        // or every POST 404s at the gateway.
        const metaRes = await fetch(`${proxyBase}/data/records/${syncedRecordId}/metadata`, {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({ typeId: commonDataFile.type, metadata: commonDataFile.metadata }),
        });
        expect(metaRes.status).toBe(200);
      });

      it("refuses an unauthenticated caller on every app data path", async () => {
        // The negative case. Every other request this suite makes is
        // authenticated, and a suite that always signs in can never observe that
        // authentication is optional.
        //
        // This asserts the property the platform actually needs: an anonymous
        // caller who knows the URL gets nothing. It needs no knowledge of why an
        // exposure exists or where the check belongs; if any future app ships a
        // reachable data path with no server-side end-user check, this fails.
        //
        // It names no app. The list comes from the cloud registry — the same
        // rows the installer writes — so an app installed by a future step of
        // this journey, or by a future version of the platform, is covered the
        // day it is installed rather than the day someone remembers to add it
        // here. Naming the app under test is what a check like this must not do:
        // an exposure in any other installed app would then go unseen.
        const registry = createDsqlRegistry({
          hostname: config.auroraEndpoint!,
          region: REGION,
          stackPrefix: STACK_PREFIX,
          credentials: session.awsCredentials,
        });
        let installed: Awaited<ReturnType<typeof registry.listInstalledApps>>;
        try {
          installed = await registry.listInstalledApps();
        } finally {
          await registry.close();
        }
        expect(installed.length, "the cloud registry lists no installed apps").toBeGreaterThan(0);

        // Two mounts per app, and they fail for different reasons if they fail.
        //
        //   /{data,app-data,files,sync}/*  — the broker's own routes. Refusal
        //     here is the HMAC gate plus the end-user gate the broker applies to
        //     every data-plane call.
        //   /api/local-data/*             — the convention for an app's own
        //     signing proxy. Under `auth: "session"` an undeclared path is refused at the gateway
        //     before the app's bundle is reached, so an app that has no such
        //     route refuses it for that reason instead; either way the answer an
        //     anonymous caller gets is nothing.
        // The two mounts differ in what "nothing" is allowed to look like, and
        // the difference is not cosmetic.
        //
        // The broker's routes exist for every installed app, so a refusal there
        // has to be a refusal: a 404 would mean the reserved data plane had
        // stopped being routed, which is a fault worth failing on.
        //
        // The proxy mount is a convention, not a guarantee. An app with no
        // compute — Starkeep Drive — has no such route for the gateway to reach,
        // so it answers 404. That is the same outcome for the caller (nothing)
        // arrived at one step earlier, and refusing to accept it would force
        // every app to own a route it does not want in order to reject callers
        // on it.
        const REFUSED = [401, 403];
        const REFUSED_OR_ABSENT = [401, 403, 404];
        const mounts = [
          { label: "common records (list)", path: "/data/records?limit=1", allow: REFUSED },
          { label: "app-data rows", path: "/app-data/db/probe", allow: REFUSED },
          { label: "file bytes", path: "/files/probe", allow: REFUSED },
          { label: "sync exchange", path: "/sync/exchange", allow: REFUSED },
          {
            label: "proxy: common records (list)",
            path: "/api/local-data/data/records?limit=1",
            allow: REFUSED_OR_ABSENT,
          },
          {
            label: "proxy: app-data rows",
            path: "/api/local-data/app-data/db/probe",
            allow: REFUSED_OR_ABSENT,
          },
        ];

        const probes: Array<{ label: string; url: string; allow: number[]; init?: RequestInit }> =
          [];
        for (const app of installed) {
          const appBase = `${config.apiGatewayUrl}/apps/${encodeURIComponent(app.appId)}`;
          for (const mount of mounts) {
            probes.push({
              label: `${app.appId} ${mount.label}`,
              url: `${appBase}${mount.path}`,
              allow: mount.allow,
            });
          }
          // A write verb too: a mount that refuses reads and accepts writes is
          // still an exposure, and the catch-all must be ANY for the write to
          // reach the app at all.
          probes.push({
            label: `${app.appId} proxy: common records (write)`,
            url: `${appBase}/api/local-data/data/records/${syncedRecordId}/metadata`,
            allow: REFUSED_OR_ABSENT,
            init: {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                typeId: commonDataFile.type,
                metadata: commonDataFile.metadata,
              }),
            },
          });
        }

        // No Authorization header, no cookie, no prior state — exactly what an
        // anonymous client on the internet can send. Every probe runs before any
        // assertion so a failure report names the whole anonymous surface rather
        // than only the first path that answered.
        const statuses: number[] = [];
        for (const probe of probes) {
          const res = await fetch(probe.url, probe.init);
          statuses.push(res.status);
        }
        const summary = probes.map((p, i) => `${p.label}: ${statuses[i]}`).join("; ");

        for (const [i, probe] of probes.entries()) {
          expect(
            probe.allow,
            `${probe.label} answered an unauthenticated caller with ${statuses[i]}. ` +
              `An app's data path must refuse a caller it has not authenticated: the ` +
              `cloud data plane identifies the APP, not the end user, so if the app does ` +
              `not check, nothing does. All probes: ${summary}`,
          ).toContain(statuses[i]!);
        }

        // Whatever else is true, no probe may have been *answered*. Stated
        // separately because the per-mount lists above are the place a future
        // edit would widen, and widening one of them to admit a 200 should not
        // be something a single careless line can do.
        for (const [i, probe] of probes.entries()) {
          expect(statuses[i], `${probe.label} served an anonymous caller`).not.toBe(200);
        }
      });

      it("a valid app signature is not enough: the broker demands an end user too", async () => {
        // The counterpart to `cloudApp` attaching a token. Everything the broker
        // needs to know which *app* is calling is present and correct here — a
        // live HMAC secret, a fresh signature over the real path and body — and
        // the answer is still 401, because nothing says which *person* the app is
        // acting for.
        //
        // This is the assertion that keeps the positive path honest. Without it,
        // a future change that dropped the end-user requirement would leave every
        // other step in this suite green: they all carry a token, so none of them
        // can observe that carrying one is required.
        const signedNoUser = await signedFetch(
          {
            appId: appUnderTest.appId,
            hmacSecret: cloudSecret(appUnderTest.appId),
            dataServerUrl: `${config.apiGatewayUrl}/apps/${encodeURIComponent(appUnderTest.appId)}`,
          },
          "/data/records?limit=1",
        );
        expect(signedNoUser.status).toBe(401);
        expect(await signedNoUser.text()).toContain("X-Starkeep-User-Token");

        // And a token that is not a token does not satisfy it either — the gate
        // verifies against the pool's JWKS rather than checking the header is
        // present.
        const garbageToken = await signedFetch(
          {
            appId: appUnderTest.appId,
            hmacSecret: cloudSecret(appUnderTest.appId),
            dataServerUrl: `${config.apiGatewayUrl}/apps/${encodeURIComponent(appUnderTest.appId)}`,
          },
          "/data/records?limit=1",
          { headers: { [USER_TOKEN_HEADER]: "not.a.token" } },
        );
        expect(garbageToken.status).toBe(401);
      });

      it("a session cookie is the whole difference between served and refused", async () => {
        // The positive and negative steps above each hold one end of this, but
        // neither one watches the same URL change its answer. This does: one
        // path, three requests, and the only thing that varies is whether the
        // caller holds a session.
        //
        // Refusal has two spellings here and both are correct, because they say
        // different things about where the request died:
        //
        //   401 — no `Cookie` header at all. That is the authorizer's declared
        //         identity source, and API Gateway short-circuits a request that
        //         omits it without ever invoking the authorizer.
        //   403 — a `Cookie` header arrived and the authorizer denied it. The
        //         signed-out case lands here rather than on 401: clearing a
        //         cookie sets it empty rather than removing the header, so the
        //         request still carries an identity source, and it is the
        //         authorizer that refuses it.
        //
        // Asserted as "refused" rather than pinned to one code, since which of
        // the two applies is a property of how the caller cleared its state, not
        // of whether the platform let it in.
        const REFUSED = [401, 403];
        // Through CloudFront, where the app's pages live; see the static-handler
        // step for why the execute-api hostname refuses them.
        const url = `${config.publicBaseUrl}/apps/${app.appId}/api/local-data/data/records?limit=1`;

        const anonymous = await fetch(url);
        expect(REFUSED).toContain(anonymous.status);

        const cookie = await signInToApp(app.appId);
        const authenticated = await fetch(url, { headers: { cookie } });
        expect(authenticated.status).toBe(200);

        // Sign-out clears the browser's copy of both cookies. It does not revoke
        // the refresh token — that is AdminUserGlobalSignOut, an operator action
        // rather than something a page can trigger — so what is asserted here is
        // what sign-out actually promises: the browser is told to drop them, and
        // a request carrying what is left is refused.
        const out = await fetch(`${config.publicBaseUrl}/apps/${app.appId}/api/session/sign-out`, {
          method: "POST",
          headers: { cookie },
        });
        expect(out.status).toBe(200);
        const cleared = out.headers.getSetCookie();
        expect(cleared.filter((c) => /^sk_(session|token)=;/.test(c))).toHaveLength(2);
        for (const c of cleared) expect(c).toContain("Max-Age=0");

        const afterSignOut = await fetch(url, { headers: { cookie: cookiesToHeader(cleared) } });
        expect(REFUSED).toContain(afterSignOut.status);
        expect(afterSignOut.status, "a signed-out caller was served").not.toBe(200);
      });

      // The browser steps run only for an app that says it has a UI worth
      // driving. An app without one still gets every other platform assertion;
      // what it cannot get is the S3-CORS-on-a-presigned-PUT coverage, which
      // exists nowhere else and needs a real browser to make the request.
      const browserSteps = app.browser ? it : it.skip;

      browserSteps(
        `drives the real cloud ${app.appId} UI end-to-end: sign in, upload, see the record`,
        async () => {
          // True browser e2e of the cloud-served app: a real Chromium loads the app,
          // signs in through Cognito, and uploads a file through the live file
          // input. That upload is the ENTIRE browser→proxy→broker write path —
          // presign → S3 PUT → POST /data/records → metadata POST — the exact flow
          // that a bypassed proxy (401) or a GET-only manifest (writes answer 404)
          // breaks. Every layer the unit/contract tests stub is
          // exercised here for real, including S3 CORS on the presigned PUT, which
          // nothing else covers.
          //
          // Load via the CloudFront domain (publicBaseUrl), NOT the raw gateway.
          // The install sets the SPA's runtime API base to publicBaseUrl, so a real
          // browser makes its data calls to the CloudFront origin. Production
          // browsers reach the app via that same origin, keeping HTML + API
          // same-origin; loading the HTML from the gateway instead would split the
          // origin (gateway HTML, CloudFront API) and the app's same-origin fetches
          // would be CORS-blocked — a configuration that never occurs in the real
          // deployment. The app's own routes answer only through CloudFront in
          // any case: the execute-api hostname belongs to the consent pages.
          const appUrl = `${config.publicBaseUrl}/apps/${app.appId}/`;

          // Fresh tiny PNG → new content hash (the kept-up cloud dedupes by hash).
          const uploadName = `e2e-browser-${Date.now()}.png`;
          const uploadBytes = solidPng([...randomBytes(3)] as [number, number, number], 12);
          browserUploadName = uploadName;
          browserUploadBytes = uploadBytes;
          const uploadDir = await mkdtemp(join(tmpdir(), `${app.appId}-cloud-ui-`));
          const uploadPath = join(uploadDir, uploadName);
          await writeFile(uploadPath, uploadBytes);

          const browser = await chromium.launch();
          // Declared out here so the catch below can reach it; filled in as soon as
          // the page exists.
          let problemReport: () => string = () => "";
          try {
            const page = await browser.newPage();
            problemReport = watchPageProblems(page);
            // Probe's page lists at most 200 records, by their random IDs, and a
            // kept-up stack holds more. The page gets the newest 200 instead.
            await page.route(/\/data\/records\?limit=200&/, async (route) => {
              const url = new URL(route.request().url());
              url.searchParams.set("limit", "1000");
              const response = await route.fetch({ url: url.href });
              if (!response.ok()) return route.fulfill({ response });
              const list = (await response.json()) as { records: { created_at: string }[] };
              list.records.sort((x, y) => (x.created_at < y.created_at ? 1 : -1));
              await route.fulfill({
                response,
                json: { ...list, records: list.records.slice(0, 200) },
              });
            });
            await signInWithBrowser({
              page,
              appUrl,
              email: admin.email,
              password: admin.password,
              signedInControl: app.browser!.signedInControl,
              problemReport,
            });

            // Upload through the live file input and wait for the thumbnail to render.
            await page.locator('input[type="file"]').first().setInputFiles(uploadPath);
            await page
              .getByAltText(uploadName)
              .first()
              .waitFor({ state: "visible", timeout: 120_000 });

            // Cross-check the data plane: the common record now exists in the cloud.
            const list = await cloudApp(appUnderTest).fetch("/data/records?limit=500");
            expect(list.status).toBe(200);
            const { records } = (await list.json()) as {
              records: Array<{ original_filename: string | null }>;
            };
            expect(records.some((r) => r.original_filename === uploadName)).toBe(true);
          } catch (err) {
            // Any failure in here — a locator timeout, a failed assertion — gets
            // what the browser saw attached; see watchPageProblems for why.
            throw new Error(
              `${err instanceof Error ? err.message : String(err)}${problemReport()}`,
              {
                cause: err,
              },
            );
          } finally {
            await browser.close();
          }
        },
      );

      browserSteps(
        `a browser registers an offline-copy key for ${app.appId} and syncs both channels with it (STA-95)`,
        async (ctx) => {
          // The app's server registers the key through app-client's session
          // routes. An app that pins an app-client release without them skips
          // the step with the reason, until it adopts one (STA-316). Probe's
          // workspace app-client always serves them, so Probe never skips.
          const adoption = appClientServes(app.appDir, "browserKey");
          if (!adoption.serves) {
            console.warn(`Skipping the browser-key step for ${app.appId}: ${adoption.reason}`);
            ctx.skip(adoption.reason);
          }
          // A browser's offline copy signs its exchanges with a WebCrypto key
          // that the app's server registered for the signed-in member. The
          // page does all of it, as the offline client will: the key never
          // leaves the browser, and the session cookie rides along.
          const appUrl = `${config.publicBaseUrl}/apps/${app.appId}/`;
          const browser = await chromium.launch();
          let problemReport: () => string = () => "";
          try {
            const page = await browser.newPage();
            problemReport = watchPageProblems(page);
            await signInWithBrowser({
              page,
              appUrl,
              email: admin.email,
              password: admin.password,
              signedInControl: app.browser!.signedInControl,
              problemReport,
            });
            const result = await page.evaluate(
              async ({ appId, syncHeaders }) => {
                const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
                const pair = await crypto.subtle.generateKey(
                  { name: "ECDSA", namedCurve: "P-256" },
                  false,
                  ["sign", "verify"],
                );
                const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
                const reg = await fetch(`/apps/${appId}/api/session/browser-key`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ publicKey: b64(spki) }),
                });
                const regText = await reg.text();
                const keyId = reg.ok ? (JSON.parse(regText) as { keyId: string }).keyId : "";
                async function exchange(channel: string) {
                  const body = JSON.stringify({ watermarks: {}, limit: 1 });
                  const ts = Date.now();
                  const message = new TextEncoder().encode(
                    `${channel}:POST:/sync/exchange:${ts}:${body}`,
                  );
                  const sig = new Uint8Array(
                    await crypto.subtle.sign(
                      { name: "ECDSA", hash: "SHA-256" },
                      pair.privateKey,
                      message,
                    ),
                  );
                  const headers: Record<string, string> = {
                    "Content-Type": "application/json",
                    ...syncHeaders,
                    "X-Starkeep-Browser-Key-Id": keyId,
                    "X-Starkeep-Key-Sig": b64(sig),
                    "X-Starkeep-App-Ts": String(ts),
                  };
                  if (channel === "starkeep-drive") headers["X-Starkeep-Sync-Channel"] = channel;
                  const res = await fetch(`/apps/${appId}/sync/exchange`, {
                    method: "POST",
                    headers,
                    body,
                  });
                  const text = await res.text();
                  let watermarks = false;
                  try {
                    watermarks = "responderWatermarks" in (JSON.parse(text) as object);
                  } catch {
                    // Not JSON: the report shows the start of the text.
                  }
                  return { status: res.status, text: text.slice(0, 300), watermarks };
                }
                const own = await exchange(appId);
                const drive = await exchange("starkeep-drive");
                const out = await fetch(`/apps/${appId}/api/session/sign-out`, { method: "POST" });
                const afterSignOut = await exchange(appId);
                return {
                  reg: { status: reg.status, text: regText.slice(0, 300) },
                  own,
                  drive,
                  signOut: out.status,
                  afterSignOut,
                };
              },
              { appId: app.appId, syncHeaders: SYNC_HEADERS },
            );
            const report = `${JSON.stringify(result)}${problemReport()}`;
            expect(result.reg.status, report).toBe(200);
            expect(result.own.status, report).toBe(200);
            expect(result.drive.status, report).toBe(200);
            expect(result.own.watermarks, report).toBe(true);
            expect(result.drive.watermarks, report).toBe(true);
            expect(result.signOut, report).toBe(200);
            // Signing out clears the cookie, and the key stops with it.
            expect(result.afterSignOut.status, report).toBe(401);
          } catch (err) {
            throw new Error(
              `${err instanceof Error ? err.message : String(err)}${problemReport()}`,
              { cause: err },
            );
          } finally {
            await browser.close();
          }
        },
      );

      browserSteps(
        "cloud-origin browser upload syncs down to the local data server (record, then bytes on demand)",
        async () => {
          // The reverse direction of the earlier ship test. The browser upload above
          // landed in the cloud via browser→proxy→broker→S3 and never touched the
          // local data server, so it is a genuinely cloud-origin common record. The
          // Drive supervisor must now pull it DOWN and apply it — record row and blob
          // bytes — into the local registry, which is what makes a photo taken/added
          // on one device show up on another. `/sync/now` runs a full exchange (it
          // applied cloud-pending in one call in the ship step), so a single pull
          // should land it; we still retry a few times to absorb any lag in the
          // broker surfacing the just-written record to the pull.
          expect(browserUploadName, "browser upload step must have run first").toBeTruthy();

          let localRecord: { id: string; original_filename?: string | null } | undefined;
          for (let attempt = 0; attempt < 5 && !localRecord; attempt++) {
            const sync = await drive.fetch("/sync/now", { method: "POST" });
            expect(sync.status).toBe(200);
            const local = await appUnderTest.fetch("/data/records?limit=500&include=metadata");
            expect(local.status).toBe(200);
            const { records } = (await local.json()) as {
              records: Array<{ id: string; original_filename?: string | null }>;
            };
            localRecord = records.find((r) => r.original_filename === browserUploadName);
          }
          expect(
            localRecord,
            "browser-uploaded photo must sync down to the local data server",
          ).toBeDefined();

          // The bytes come down too, but on demand rather than by sync. Probe
          // reports no fidelity, so this desktop counts the PNG as above its
          // ceiling and the round leaves the bytes in the cloud. The file-url
          // read fetches them through the Drive channel and serves a local token
          // — the exact bytes the browser uploaded. A presigned S3 URL would
          // answer 403, because the person's own identity cannot read `common-data/`.
          const urlRes = await appUnderTest.fetch(`/data/records/${localRecord!.id}/file-url`);
          expect(urlRes.status).toBe(200);
          const { url, source } = (await urlRes.json()) as { url: string; source: string };
          expect(source).toBe("local");
          const blob = await fetch(url);
          expect(blob.status).toBe(200);
          expect(Buffer.from(await blob.arrayBuffer()).equals(browserUploadBytes)).toBe(true);
        },
      );

      it(`${app.appId}'s JWT-gated route round-trips on the gateway AND through CloudFront (Bearer survives the edge)`, async () => {
        // Unlike the broker's HMAC-gated data/sync/app-data planes, an app's own
        // routes sit behind the gateway's Cognito JWT authorizer — they are
        // user-facing, so they take the signed-in user's id token as a Bearer
        // credential, not an app HMAC signature.
        //
        // Drive it through BOTH origins, because the CloudFront leg is the only
        // place in this journey where an Authorization header crosses the edge.
        // A real app client sends this call to the distribution: it builds
        // `${apiGatewayUrl}/apps/<appId>` from runtime config, and the installer
        // fills that config value with publicBaseUrl (platform-env.ts), so
        // CloudFront is the production path for every JWT-gated app route. The
        // header only reaches the origin because the default cache behavior
        // carries the AllViewerExceptHostHeader origin request policy; drop that
        // policy and this 401s while every *unauthenticated* CloudFront assertion
        // in this file still passes. Keeping the gateway leg disambiguates a
        // failure: both legs failing implicates the authorizer or the handler,
        // only the edge leg failing implicates header forwarding.
        const route = app.jwtRoute;
        // The authorizer's audience is the cloud-apps client alone.
        const idToken = await adminAppToken();
        const post = (base: string) =>
          fetchWhenReady(`${base}/apps/${app.appId}${route.path}`, {
            method: route.method ?? "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify(route.body(syncedRecordId)),
          });

        const viaGateway = await post(config.apiGatewayUrl!);
        expect(viaGateway.status).toBe(200);

        const viaEdge = await post(config.publicBaseUrl!);
        expect(
          viaEdge.status,
          "JWT Bearer must survive CloudFront — check the default behavior's " +
            "AllViewerExceptHostHeader origin request policy",
        ).toBe(200);
        expect((viaEdge.headers.get("via") ?? "").toLowerCase()).toContain("cloudfront");
      });

      it("writes an app-private row through the cloud /app-data plane", async () => {
        // App-specific tables live under /app-data/db/<table>; writes take a
        // { row } envelope whose keys are the manifest-declared columns.
        const table = app.appTable;
        const insert = await cloudApp(appUnderTest).fetch(`/app-data/db/${table.name}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ row: table.row(syncedRecordId) }),
        });
        expect(insert.status).toBe(200);

        const query = await cloudApp(appUnderTest).fetch(`/app-data/db/${table.name}`);
        expect(query.status).toBe(200);
        const body = await query.text();
        expect(body).toContain(table.expectInBody);
      });

      it("Part A: SPA + immutable assets served through the CloudFront distribution (edge hit)", async () => {
        // Browser-facing traffic goes to the CloudFront domain (publicBaseUrl),
        // not the raw gateway. The broker's data plane stays reachable on the
        // gateway directly, and the app's own routes answer only through
        // CloudFront; this step covers the distribution's caching itself.
        // Placed late so the distribution — created minutes ago during the
        // cloud-data-server install — has had time to reach "Deployed".
        const base = config.publicBaseUrl;
        expect(base, "cloud-data-server install must persist publicBaseUrl").toBeTruthy();
        expect(base!).toMatch(/^https:\/\/[a-z0-9]+\.cloudfront\.net$/);

        // App entry point via CloudFront → gateway origin (default no-cache
        // behavior; AllViewerExceptHostHeader forwards viewer headers, strips
        // Host so the HTTP API accepts it). Retry through any propagation 5xx.
        //
        // The app root without its trailing slash, which is the spelling the
        // platform can register as a public route — see the trailing-slash step
        // above. This step is about the distribution and its edge cache, so it
        // asks for the shell the way an anonymous caller can actually get it
        // rather than re-testing the gate.
        const spa = await fetchWhenReady(`${base}/apps/${app.appId}`);
        expect(spa.status).toBe(200);
        const html = await spa.text();
        expect(html).toContain("<");
        expect((spa.headers.get("via") ?? "").toLowerCase()).toContain("cloudfront");

        // A content-hashed asset the shell references → the CachingOptimized
        // behavior for the platform's immutable prefix. These are immutable, so
        // the edge caches them: after a priming fetch a later fetch reports
        // `x-cache: Hit`.
        //
        // One prefix. `/_immutable/` is the platform's reserved name for
        // content-addressed build output and the only path the distribution
        // caches forever, so a shell that references its bundle from anywhere
        // else is a build that will not cache — which is what this asserts.
        const assetPattern = new RegExp(`/apps/${app.appId}/_immutable/[^"'\\\\]+`);
        const match = html.match(assetPattern);
        expect(
          match,
          "the app shell should reference an immutable asset under /_immutable",
        ).toBeTruthy();
        const assetUrl = `${base}${match![0]}`;

        const asset = await fetchWhenReady(assetUrl);
        expect(asset.status).toBe(200);
        // From the app assets bucket, not the app's Lambda: the installer
        // copied it there with the responder's headers, and the request cost
        // no invocation.
        expect(asset.headers.get("server")).toBe("AmazonS3");
        expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
        // The installer named the type from the extension. Which file the
        // shell names first varies by app (Photos' is an SVG icon), so the
        // check is only that S3 was not left to answer with raw bytes.
        expect(asset.headers.get("content-type") ?? "").not.toMatch(
          /^(application\/octet-stream|binary\/octet-stream)?$/,
        );
        const xCache = await pollForEdgeHit(assetUrl);
        expect(xCache, `no edge hit for ${assetUrl} (last x-cache: ${xCache})`).toMatch(
          /Hit from cloudfront/i,
        );

        // A stable-named asset → `/_static/`, the prefix for build output a
        // tool cannot hash. Asked of every app that declares the prefix, and
        // skipped for one that does not (Photos hashes everything).
        const handlers =
          (
            JSON.parse(readFileSync(join(app.appDir, "starkeep.manifest.json"), "utf-8")) as {
              infraRequirements?: {
                compute?: { handlers?: Array<{ staticAssetPaths?: string[] }> };
              };
            }
          ).infraRequirements?.compute?.handlers ?? [];
        if (!handlers.some((h) => h.staticAssetPaths?.includes("/_static/*"))) return;

        const staticMatch = html.match(new RegExp(`/apps/${app.appId}/_static/[^"'\\\\]+`));
        expect(
          staticMatch,
          "an app that declares /_static/* should reference a file under it from its shell",
        ).toBeTruthy();
        const staticUrl = `${base}${staticMatch![0]}`;

        // From S3 with the revalidating header, so CloudFront keeps it for at
        // most a second and every browser load asks again.
        const staticAsset = await fetchWhenReady(staticUrl);
        expect(staticAsset.status).toBe(200);
        expect(staticAsset.headers.get("server")).toBe("AmazonS3");
        expect(staticAsset.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
        expect(staticAsset.headers.get("content-type") ?? "").not.toMatch(
          /^(application\/octet-stream|binary\/octet-stream)?$/,
        );

        // The revalidation the prefix exists for: a matching ETag costs a 304
        // from the edge, with no body and no Lambda.
        const etag = staticAsset.headers.get("etag");
        expect(etag, "S3 should send an ETag for the static asset").toBeTruthy();
        const revalidated = await fetch(staticUrl, { headers: { "if-none-match": etag! } });
        expect(revalidated.status).toBe(304);
      });

      if (app.publicSite) {
        // SITES-001 to SITES-006, SITES-020 and SITES-022, live. No cookie on any request
        // but the member's: a visitor holds no account.
        it(`a visitor reads ${app.appId}'s public site signed out, served from S3`, async () => {
          const base = config.publicBaseUrl!;
          const site = `${base}/sites/${app.appId}/`;
          const home = await fetchWhenReady(site, { redirect: "manual" });
          expect(home.status).toBe(200);
          expect(home.headers.get("content-type") ?? "").toMatch(/^text\/html/);
          // From the app assets bucket: no Lambda ran for the visit.
          expect(home.headers.get("server")).toBe("AmazonS3");
          expect(home.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
          // SITES-022, SITES-026: the browser runs the page apart from members'
          // apps, and the page can still load its own files.
          expect(home.headers.get("content-security-policy")).toBe(SITE_SANDBOX_POLICY);
          expect(home.headers.get("access-control-allow-origin")).toBe("*");
          const homePage = await home.text();
          expect(homePage).toContain('href="about/"');

          // SITES-005: a signed-in member's browser gets the same page.
          const asMember = await fetch(site, {
            headers: { cookie: await signInToApp(app.appId) },
            redirect: "manual",
          });
          expect(asMember.status).toBe(200);
          expect(await asMember.text()).toBe(homePage);

          const about = await fetch(`${site}about/`, { redirect: "manual" });
          expect(about.status).toBe(200);
          expect(await about.text()).toContain('src="star.svg"');
          const star = await fetch(`${site}about/star.svg`);
          expect(star.status).toBe(200);
          expect(star.headers.get("content-type") ?? "").toMatch(/^image\/svg\+xml/);
          // A browser that opens the image itself runs any script inside it.
          expect(star.headers.get("content-security-policy")).toBe(SITE_SANDBOX_POLICY);

          // The bare root moves to the slashed spelling, so the home page's
          // relative links resolve inside the site.
          const root = await fetch(`${base}/sites/${app.appId}`, { redirect: "manual" });
          expect(root.status).toBe(301);
          expect(new URL(root.headers.get("location")!, base).href).toBe(site);
          // A folder named without its slash answers the page the installer
          // wrote there, which moves the browser to the slashed spelling.
          const bare = await fetch(`${site}about`, { redirect: "manual" });
          expect(bare.status).toBe(200);
          expect(bare.headers.get("content-type") ?? "").toMatch(/^text\/html/);
          expect(bare.headers.get("content-security-policy")).toBe(SITE_SANDBOX_POLICY);
          expect(await bare.text()).toContain('location.replace("about/"');
          // SITES-020: a file whose name has no extension loads as itself.
          const notices = await fetch(`${site}NOTICES`, { redirect: "manual" });
          expect(notices.status).toBe(200);
          // As text, which a browser shows rather than downloads.
          expect(notices.headers.get("content-type")).toBe("text/plain; charset=utf-8");
          expect(await notices.text()).toContain("no extension");

          // SITES-022: a page in a folder named as a build prefix carries the
          // sandbox, and no path under /apps/ reaches it. CloudFront's
          // `/apps/*/_static/*` matches each of these.
          const inStatic = await fetch(`${site}_static/page.html`, { redirect: "manual" });
          expect(inStatic.status).toBe(200);
          expect(inStatic.headers.get("content-security-policy")).toBe(SITE_SANDBOX_POLICY);
          for (const path of [
            `/apps/${app.appId}/_site/_static/page.html`,
            `/apps/${app.appId}/%5Fsite/_static/page.html`,
            `/apps/${app.appId}/_static/page.html`,
            `/apps/sites/${app.appId}/_static/page.html`,
            `/apps/../sites/${app.appId}/_static/page.html`,
            `/apps/%2E%2E/sites/${app.appId}/_static/page.html`,
            `/apps/..%2Fsites/${app.appId}/_static/page.html`,
          ]) {
            const res = await rawGet(base, path);
            const served = res.status === 200 && res.csp !== SITE_SANDBOX_POLICY;
            expect(served, `${path} answered ${res.status} without the sandbox`).toBe(false);
          }

          const missing = await fetch(`${site}missing.html`, { redirect: "manual" });
          expect(missing.status).toBe(404);
        });
      }

      it("Part B: common-data bytes via CloudFront signed URL — edge hit, tamper rejected, apps/* isolated", async () => {
        const base = config.publicBaseUrl!;

        // The common-data file-url endpoint mints a CloudFront signed URL on the
        // distribution.
        const urlRes = await cloudApp(drive).fetch(`/data/records/${syncedRecordId}/file-url`);
        expect(urlRes.status).toBe(200);
        const { url } = (await urlRes.json()) as { url: string };
        const signed = new URL(url);
        expect(signed.host).toBe(new URL(base).host); // distribution domain, not S3
        // STA-118: the URL leaves out the key's shard, so an ad blocker never
        // sees a segment like `/ad/`. The common-data-file-path function inserts it.
        const shardless = signed.pathname.match(
          /^\/common-data\/([^/]+)\/([a-z0-9]+)\/([0-9a-f]{64})$/,
        );
        expect(shardless, `not a shard-less common-data path: ${signed.pathname}`).toBeTruthy();
        const signature = signed.searchParams.get("Signature");
        expect(signature).toBeTruthy();
        expect(signed.searchParams.get("Key-Pair-Id")).toBeTruthy();

        // Bytes round-trip through the edge and match what was uploaded, so the
        // function mapped the URL to the right key.
        const first = await fetchWhenReady(url);
        expect(first.status).toBe(200);
        expect(Buffer.from(await first.arrayBuffer()).equals(commonDataFileBytes)).toBe(true);

        // A URL signed for the full key (STA-118) loads too: the function passes
        // the five-segment form through.
        // Signed here with the deployment's own key, as the data server does.
        const [, userSegment, category, hash] = shardless!;
        const fullKeyPath = `/common-data/${userSegment}/${category}/${hash!.slice(0, 2)}/${hash}`;
        const signing = JSON.parse(
          (
            await new SSMClient({ region: REGION }).send(
              new GetParameterCommand({
                Name: `/${STACK_PREFIX}/app-creds/_cloudfront-signing`,
                WithDecryption: true,
              }),
            )
          ).Parameter!.Value!,
        ) as { keyPairId: string; privateKey: string };
        const fullKeyUrl = getCloudFrontSignedUrl({
          url: `${signed.origin}${fullKeyPath}`,
          keyPairId: signing.keyPairId,
          privateKey: signing.privateKey,
          dateLessThan: new Date(Date.now() + 300_000).toISOString(),
        });
        const old = await fetchWhenReady(fullKeyUrl);
        expect(old.status).toBe(200);
        expect(Buffer.from(await old.arrayBuffer()).equals(commonDataFileBytes)).toBe(true);

        // A signature covers the exact path the viewer asks for, not the key
        // the function maps it to. The shard-less URL's signature on the
        // full-key path is refused.
        const crossed = new URL(url);
        crossed.pathname = fullKeyPath;
        expect((await fetch(crossed.toString())).status).toBe(403);

        // Edge hit — specifically on a FRESHLY SIGNED url, not a re-fetch of the
        // same one. This is the property that makes edge caching worth having: the
        // common-data/* cache policy excludes the signed-URL params
        // (Expires/Signature/Key-Pair-Id) from the cache key, so a *new* signature
        // for an already-cached path still hits. Re-fetching the identical url
        // would pass even with `queryStringBehavior: "all"` — i.e. it would prove
        // nothing, since every real request carries a newly minted signature.
        await pollForEdgeHit(url); // prime the POP for this path

        // Wait past a second boundary: Expires is `now + 3600` in integer seconds,
        // so a mint within the same second is byte-identical to the first url and
        // we'd just be re-testing one cache key again.
        await new Promise((r) => setTimeout(r, 1500));
        const freshRes = await cloudApp(drive).fetch(`/data/records/${syncedRecordId}/file-url`);
        expect(freshRes.status).toBe(200);
        const { url: freshUrl } = (await freshRes.json()) as { url: string };
        expect(freshUrl, "second mint must produce a distinct signature").not.toBe(url);
        // Same object, new signature — so any cache miss is the cache key, not the path.
        expect(new URL(freshUrl).pathname).toBe(signed.pathname);

        const xCache = await pollForEdgeHit(freshUrl);
        expect(
          xCache,
          `freshly-signed url missed the edge (last x-cache: ${xCache}) — the common-data/* ` +
            "cache policy must exclude query strings from the cache key",
        ).toMatch(/Hit from cloudfront/i);

        // Tampered signature → 403: CloudFront enforces the key-group signature.
        const tampered = new URL(url);
        tampered.searchParams.set("Signature", tamperSignature(signature!));
        const bad = await fetch(tampered.toString());
        expect(bad.status).toBe(403);

        // No signature on the common-data/* behavior → 403 (Missing Key): the S3 origin
        // is signature-gated, never openly readable through the distribution.
        const unsigned = await fetch(`${base}${signed.pathname}`);
        expect(unsigned.status).toBe(403);

        // apps/* is unreachable through the S3 files origin: the distribution has
        // NO apps/*→S3 behavior (only common-data/* routes to the bucket, and the
        // bucket policy's OAC Allow is scoped to common-data/*). So an apps/* path
        // routes to the GATEWAY origin (default shell behavior) and can never
        // serve app-private S3 bytes. Prove it lands on the gateway, not S3.
        const appsProbe = await fetch(
          `${base}/apps/${app.appId}/syncable/does-not-exist-${Date.now()}.bin`,
        );
        // Identified by `apigw-requestid`, which only API Gateway sets. The
        // session authorizer answers this one with API Gateway's own JSON 401.
        // The header says what the body only implies, whatever the status.
        expect(
          appsProbe.headers.get("apigw-requestid"),
          "an apps/* path must reach the gateway origin, never the S3 files origin",
        ).toBeTruthy();
        expect((appsProbe.headers.get("content-type") ?? "").toLowerCase()).not.toContain(
          "octet-stream",
        );
        // And whatever it answers, it is not the object: no app-private bytes are
        // reachable through the distribution.
        expect(appsProbe.status).not.toBe(200);
      });

      // STA-424: the common-data-headers function adds nosniff to every file
      // response, and a sandbox to every type but video and audio, so a stored
      // page or drawing runs no script on the main address. Each file is
      // fetched until the edge answers from its cache, and the cached answer
      // carries the same headers. The link is minted before the fetches, as a
      // link an app received earlier would be.
      it("Part B: common-data file responses carry nosniff, and a sandbox on every type but video (SHARED-440, SHARED-441, SHARED-442)", async () => {
        const marker = randomBytes(8).toString("hex");
        const files = [
          {
            type: "document/html",
            contentType: "text/html",
            bytes: Buffer.from(`<!doctype html><title>${marker}</title><script>1</script>`),
          },
          {
            type: "image/svg",
            contentType: "image/svg+xml",
            bytes: Buffer.from(
              `<svg xmlns="http://www.w3.org/2000/svg"><desc>${marker}</desc><script>1</script></svg>`,
            ),
          },
          { type: "video/mp4", contentType: "video/mp4", bytes: randomBytes(256) },
          { type: "image/png", contentType: "image/png", bytes: solidPng([1, 2, 3], 9) },
        ];
        for (const file of files) {
          const created = await writeRecord(cloudApp(drive), file);
          expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
          const id = created.body.record!.id;
          const urlRes = await cloudApp(drive).fetch(`/data/records/${id}/file-url`);
          expect(urlRes.status, file.contentType).toBe(200);
          const { url } = (await urlRes.json()) as { url: string };

          const expected = fileResponseSecurityHeaders(file.contentType);
          const check = (res: Response, when: string) => {
            expect(res.status, `${file.contentType} ${when}`).toBe(200);
            expect(res.headers.get("content-type"), `${file.contentType} ${when}`).toBe(
              file.contentType,
            );
            expect(res.headers.get("x-content-type-options"), `${file.contentType} ${when}`).toBe(
              expected["X-Content-Type-Options"],
            );
            expect(res.headers.get("content-security-policy"), `${file.contentType} ${when}`).toBe(
              expected["Content-Security-Policy"] ?? null,
            );
          };
          const first = await fetchWhenReady(url);
          await first.arrayBuffer();
          check(first, "first fetch");
          const xCache = await pollForEdgeHit(url);
          expect(xCache, `${file.contentType} never answered from the edge cache`).toMatch(
            /Hit from cloudfront/i,
          );
          const cached = await fetch(url);
          await cached.arrayBuffer();
          // The answer checked here must itself come from the edge cache.
          expect(cached.headers.get("x-cache"), `${file.contentType} cached fetch`).toMatch(
            /Hit from cloudfront/i,
          );
          check(cached, "cached fetch");

          // A 304 without content-type passes unchanged, and the browser keeps
          // the headers of its copy. A 304 with it carries the same security
          // headers as the file (STA-424).
          const etag = cached.headers.get("etag");
          expect(etag, `${file.contentType} etag`).toBeTruthy();
          const revalidated = await fetch(url, { headers: { "If-None-Match": etag! } });
          await revalidated.arrayBuffer();
          const revalidatedType = revalidated.headers.get("content-type");
          console.log(
            `[e2e-aws] C3: a ${revalidated.status} to a conditional request for ${file.contentType} carries ${revalidatedType === null ? "no content-type" : `content-type ${revalidatedType}`}`,
          );
          expect([200, 304], `${file.contentType} conditional fetch`).toContain(revalidated.status);
          if (revalidated.status === 200) check(revalidated, "conditional fetch");
          else if (revalidatedType !== null) {
            expect(
              revalidated.headers.get("x-content-type-options"),
              `${file.contentType} 304`,
            ).toBe(expected["X-Content-Type-Options"]);
            expect(
              revalidated.headers.get("content-security-policy"),
              `${file.contentType} 304`,
            ).toBe(expected["Content-Security-Policy"] ?? null);
          }
        }
      });

      // Stand-ins and archiving, live. The platform tags an original's object
      // for the bucket's lifecycle rule once the original is archivable and its
      // canonical stand-in's bytes are in the cloud, clears the tag when a
      // do-not-archive label arrives, and keeps one canonical stand-in when two
      // nodes each make one. Unit and route tests cover the rules; only a real
      // bucket shows the tags, and only real DSQL shows the race does not wedge
      // sync. Drive writes, because it may write every type.
      let archivedOriginal: { id: string; key: string };

      it("tags an archivable original for archiving once its canonical stand-in reaches the cloud", async () => {
        const original = await writeRecord(drive, archivableOriginal());
        expectCreated(original);
        const id = original.body.record!.id;
        const key = await objectKeyOf(drive, id);

        // Before the canonical stand-in: the original is in the cloud, untagged.
        await eventually(
          async () => {
            await syncDesktop();
            expect((await cloudApp(drive).fetch(`/data/records/${id}`)).status).toBe(200);
          },
          { timeoutMs: 60_000, intervalMs: 2_000 },
        );
        expect(await objectTags(key)).toEqual({});

        const canonical = await writeRecord(drive, canonicalFor(id));
        expectCreated(canonical);
        await eventually(
          async () => {
            await syncDesktop();
            expect(await objectTags(key)).toEqual({
              "starkeep:intent": "archive",
              "starkeep:ladder": "complete",
            });
          },
          { timeoutMs: 90_000, intervalMs: 3_000 },
        );
        archivedOriginal = { id, key };
      });

      it("clears the archive tag when a do-not-archive label arrives", async () => {
        expect(archivedOriginal, "the tagging step must have run first").toBeTruthy();
        const res = await drive.fetch("/data/labels", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            labels: [{ recordId: archivedOriginal.id, key: "do-not-archive" }],
          }),
        });
        expect(res.status, await res.text()).toBeLessThan(300);
        await eventually(
          async () => {
            await syncDesktop();
            expect(await objectTags(archivedOriginal.key)).toEqual({});
          },
          { timeoutMs: 90_000, intervalMs: 3_000 },
        );
      });

      it("keeps one canonical stand-in when the cloud and a desktop each make one", async () => {
        const original = await writeRecord(drive, archivableOriginal());
        expectCreated(original);
        const id = original.body.record!.id;
        await eventually(
          async () => {
            await syncDesktop();
            expect((await cloudApp(drive).fetch(`/data/records/${id}`)).status).toBe(200);
          },
          { timeoutMs: 60_000, intervalMs: 2_000 },
        );

        // The cloud commits first; the desktop writes before any round brings
        // the cloud's stand-in down, so both nodes accept their own. A second
        // desktop would need its own Drive install secret, so the cloud's API
        // plays the other node — the collision meets the same sync apply either
        // way.
        const inCloud = await writeRecord(cloudApp(drive), canonicalFor(id));
        expectCreated(inCloud);
        const onDesktop = await writeRecord(drive, canonicalFor(id));
        expectCreated(onDesktop, "the desktop must accept its own stand-in for the race to happen");
        const cloudWinner = inCloud.body.record!.id;
        expect(onDesktop.body.record!.id).not.toBe(cloudWinner);

        // The cloud's first commit wins, on both nodes, and sync keeps running.
        await eventually(
          async () => {
            await syncDesktop();
            expect(await liveCanonicals(cloudApp(drive), id)).toEqual([cloudWinner]);
            expect(await liveCanonicals(drive, id)).toEqual([cloudWinner]);
          },
          { timeoutMs: 90_000, intervalMs: 3_000 },
        );
        const status = (await (await drive.fetch("/sync/status")).json()) as {
          perApp: Array<{ appId: string; lastError: string | null }>;
        };
        const driveEngine = status.perApp.find((e) => e.appId === "starkeep-drive");
        expect(
          driveEngine?.lastError ?? null,
          "the collision must not wedge the Drive channel",
        ).toBeNull();
      });

      // "Free up space" deletes a person's local copy only after proving the
      // cloud holds the file: S3's stored whole-object SHA-256 must match the
      // record. Every other test of that proof runs against a store that
      // reports no checksum, or against a mock. This is the one that shows the
      // real bucket answers the question, so a removal actually happens.
      it("frees an original from the desktop once the cloud's copies are proven", async () => {
        const original = await writeRecord(drive, archivableOriginal());
        expectCreated(original);
        const id = original.body.record!.id;
        expectCreated(await writeRecord(drive, canonicalFor(id)));
        await eventually(
          async () => {
            await syncDesktop();
            expect(await liveCanonicals(cloudApp(drive), id)).toHaveLength(1);
          },
          { timeoutMs: 90_000, intervalMs: 3_000 },
        );
        const key = await objectKeyOf(drive, id);
        const onDisk = join(paths.dataDir, "objects", key);
        expect(existsSync(onDisk), "the desktop wrote the original, so it holds it").toBe(true);

        // A dry run first: the estimate names this original among what it would free.
        const free = (dryRun: boolean) =>
          fetch(`${lds!.url}/residency/free-up-space`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ bytes: Number.MAX_SAFE_INTEGER, scope: "originals", dryRun }),
          });
        const estimate = (await (await free(true)).json()) as {
          cloudReachable: boolean;
          removed: Array<{ recordId: string }>;
          refused: Array<{ recordId: string; reason: string; detail: string }>;
        };
        expect(estimate.cloudReachable).toBe(true);
        expect(
          estimate.removed.map((r) => r.recordId),
          `refused: ${JSON.stringify(estimate.refused.filter((r) => r.recordId === id))}`,
        ).toContain(id);
        expect(existsSync(onDisk), "a dry run removes nothing").toBe(true);

        const report = (await (await free(false)).json()) as {
          removed: Array<{ recordId: string }>;
        };
        expect(report.removed.map((r) => r.recordId)).toContain(id);
        expect(existsSync(onDisk)).toBe(false);

        // And the bytes come back on demand, intact.
        const urlRes = await drive.fetch(`/data/records/${id}/file-url`);
        expect(urlRes.status).toBe(200);
        const { url } = (await urlRes.json()) as { url: string };
        expect((await fetch(url)).status).toBe(200);
        expect(existsSync(onDisk)).toBe(true);
      });

      // The app's own assertions, registered against the same live stack. They
      // come after every platform step that sets up state they might read, and
      // before uninstall takes the app plane down.
      //
      // This position is deliberate, and it is deliberately the *awkward* one.
      // The platform steps above make the app's cloud compute derive (its
      // JWT-gated route, driven once per origin); an app's own steps are the
      // ones that run the real application locally, where it derives again.
      // Renditions are deterministic, so those two derivations produce the same
      // bytes under the same name on two different nodes — which is exactly the
      // case that would violate `UNIQUE(original_filename, content_hash)` on
      // apply and stop the app's sync entirely, if the two nodes minted
      // different ids.
      //
      // Content-addressed record ids prevent that failure: both nodes mint
      // the same id and the rows merge under LWW. Ordering the journey so the
      // two derivations *do* meet is what turns this suite into a live proof of
      // that. Do not reorder these to keep them apart — the meeting is the
      // point.
      it(`every app-facing data route answers through the cloud-served ${app.appId} proxy`, async () => {
        // The routes an app's page calls that the steps above do not: metadata
        // queries, label aggregates, paging, reconcile and restore, the trash
        // and types reads, app-file URLs, conditional row writes and public
        // links. Each goes through the app's Lambda, API Gateway and the cloud
        // data server's Lambda, a path that no server-level suite reaches.
        // Probe's tier-2 spec runs the same sweep on the local surface; see
        // e2e/src/route-sweep.ts.
        const cookie = await signInToApp(app.appId);
        const proxyBase = `${config.publicBaseUrl}/apps/${app.appId}/api/local-data`;
        const [keyColumn, valueColumn] = Object.keys(app.appTable.row("sweep"));
        await sweepAppRoutes(
          {
            surface: "cloud",
            async send(method, path, json) {
              const res = await fetch(`${proxyBase}${path}`, {
                method,
                headers: {
                  cookie,
                  ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
                },
                ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
              });
              const text = await res.text();
              let body: unknown = text;
              try {
                body = JSON.parse(text);
              } catch {
                // Keep the text, such as a gateway's error page.
              }
              return { status: res.status, body };
            },
          },
          {
            appId: app.appId,
            file: {
              type: commonDataFile.type,
              contentType: commonDataFile.contentType,
              bytes: commonDataFile.bytes,
            },
            labelKey: app.labelKeys.valued,
            table: { name: app.appTable.name, keyColumn: keyColumn!, valueColumn: valueColumn! },
            ...(app.appChildTable ? { childTable: app.appChildTable } : {}),
            publicSharing: app.publicSharing === true,
            ...(app.job ? { job: app.job } : {}),
            ...(app.vault ? { vault: true } : {}),
          },
        );
      });

      app.extraSteps?.(ctx);

      // An outside client holding a delegation token the user created on the
      // consent page, for an app that serves one.
      if (app.outsideClient) {
        defineDelegationSteps({
          config: () => config,
          appId: app.appId,
          mcpPath: app.outsideClient.mcpPath,
          admin: () => admin,
          recordId: () => syncedRecordId,
        });
        // The same route, reached by an MCP client that signs in with OAuth.
        defineOAuthSteps({
          config: () => config,
          appId: app.appId,
          mcpPath: app.outsideClient.mcpPath,
          admin: () => admin,
        });
      }

      // A scheduled job the user turns on, which the platform runs on request
      // and at its time of day, for an app that declares one.
      if (app.job) {
        defineJobSteps({
          config: () => config,
          appId: app.appId,
          job: app.job,
          ...(app.outsideClient ? { mcpPath: app.outsideClient.mcpPath } : {}),
          admin: () => admin,
          cookie: () => signInToApp(app.appId),
          table: app.appTable.name,
          ...(app.vault ? { vaultSecret: app.vaultSecret ?? "probe-secret" } : {}),
          appCreds: () => ({
            appId: app.appId,
            hmacSecret: cloudSecret(app.appId),
            dataServerUrl: `${config.apiGatewayUrl}/apps/${encodeURIComponent(app.appId)}`,
          }),
        });
      }

      // The cloud database's backups, with the sign-in's credentials (STA-309).
      defineBackupSteps({ config: () => config, session: () => session });

      // Change notices (STA-353): the ticket, IoT Core's custom authorizer,
      // the broker's publish and the computer's notice connection.
      defineNoticeSteps({
        config: () => config,
        admin: () => admin,
        appId: app.appId,
        ...(app.browser
          ? {
              browser: {
                appUrl: () => `${config.publicBaseUrl}/apps/${app.appId}/`,
                signedInControl: app.browser.signedInControl,
                keyAdoption: () => appClientServes(app.appDir, "browserKey"),
              },
            }
          : {}),
        local: () => drive,
        cloudWrite: async () => {
          const result = await writeRecord(cloudApp(drive), {
            type: "image/png",
            contentType: "image/png",
            bytes: solidPng([...randomBytes(3)] as [number, number, number], 12),
          });
          expectCreated(result, "the notice step's cloud write");
          return result.body.record!.id;
        },
        localWrite: async () => {
          const { record } = await createRecordWithBytes(drive, {
            type: "image/png",
            contentType: "image/png",
            bytes: solidPng([...randomBytes(3)] as [number, number, number], 12),
            fileName: `notice-${randomBytes(4).toString("hex")}.png`,
          });
          return record.id;
        },
      });

      // A second account, end to end: a member created by the admin, a second
      // machine that signs in as the member, and two libraries kept apart.
      defineMemberSteps({
        paths,
        config: () => config,
        session: () => session,
        adminDrive: () => drive,
        adminRecordId: () => syncedRecordId,
        cloudAppAs,
        adminAppToken,
      });
      defineOrdinaryCloudRefusesEmulator({ config: () => config, app });

      // The app goes from a member's account and comes back, on every path.
      entitlements?.defineRemoval();
      // Accounts without common data, which use the app's own rows alone.
      entitlements?.defineWithoutCommonData();

      // The admin's AWS credentials end after an hour, and a run from a cold
      // stack reaches the uninstall later than that.
      it("signs the admin in again for the installer calls that follow", async () => {
        ({ admin, session } = await signInTestAdmin(paths, config));
        expect(session.awsCredentials.accessKeyId).toBeTruthy();
      });

      if (app.publicSite) {
        defineSiteSteps({ paths, config: () => config, session: () => session });
      }

      it(`uninstalls ${app.appId}: app plane gone, common records persist`, async () => {
        await uninstallAppUnderTest();

        // App-plane access is gone (HMAC secret deleted → 401, or routes 404).
        const appGone = await cloudApp(appUnderTest).fetch("/health");
        expect([401, 403, 404]).toContain(appGone.status);

        // SITES-012: the public site goes with the web app. The edge may hold
        // the home page for its one-second minimum, so poll briefly.
        if (app.publicSite) {
          const site = `${config.publicBaseUrl!}/sites/${app.appId}/`;
          let status = 0;
          for (let i = 0; i < 10; i++) {
            status = (await fetch(site, { redirect: "manual" })).status;
            if (status === 404) break;
            await new Promise((r) => setTimeout(r, 3000));
          }
          expect(status, `${site} after uninstall`).toBe(404);
        }

        // Common records survive under Drive. The lookup filters by id, since a
        // stack kept up across runs holds more records than one page returns.
        const listRes = await cloudApp(drive).fetch(
          `/data/records?where=${encodeURIComponent(JSON.stringify({ id: syncedRecordId }))}`,
        );
        expect(listRes.status).toBe(200);
        const { records } = (await listRes.json()) as { records: Array<{ id: string }> };
        expect(records.some((r) => r.id === syncedRecordId)).toBe(true);
      });

      // Uninstall keeps the app's own data, and a reinstall must be able to
      // reach it. The reinstall recreates the app's IAM role, so this also
      // proves the install rebinds the DSQL login mapping: a stale one refuses
      // every connection with 28000.
      it(`reinstalling ${app.appId} brings back its kept app-private row`, async () => {
        await runInstallCli("cli-install-app", [app.appId], paths, session);
        await loadCloudSecret(app.appId);
        const query = await cloudApp(appUnderTest).fetch(`/app-data/db/${app.appTable.name}`);
        expect(query.status).toBe(200);
        expect(await query.text()).toContain(app.appTable.expectInBody);
      });

      if (app.job) {
        it(`the uninstall deleted ${app.appId}'s job enrollments`, async () => {
          // The enrollment was turned off before the uninstall, so it still
          // held its last run. A reinstall shows none: the row is gone.
          await expectNoEnrollment(
            `${config.publicBaseUrl!.replace(/\/+$/, "")}/apps/${app.appId}`,
            app.job!,
            await signInToApp(app.appId),
          );
        });
      }

      if (app.vault) {
        it(`the uninstall deleted ${app.appId}'s users' vault secrets`, async () => {
          await expectNoVault(config.stackPrefix, app.appId);
        });
      }

      it(`cli-delete-app-data deletes ${app.appId}'s kept data, and only after an uninstall`, async () => {
        const deleteData = () =>
          runInstallCli("cli-delete-app-data", [app.appId, "--confirm", app.appId], paths, session);
        // Refused while the app is installed, before anything changes.
        await expect(deleteData()).rejects.toMatchObject({
          output: expect.stringContaining("is installed in the cloud"),
        });

        await uninstallAppUnderTest();
        // This desktop holds the app's rows too. A node that keeps the data and
        // still syncs the app should upload it again after the deletion (STA-96
        // tracks that), which would refill the cloud. Uninstalling the app here
        // stops its channel and keeps the local copy, so no node can refill
        // the cloud and the empty reinstall below is the correct outcome.
        const localUninstall = await fetch(
          `${lds!.url}/admin/apps/${encodeURIComponent(app.appId)}`,
          { method: "DELETE" },
        );
        expect(localUninstall.status).toBe(200);

        const out = await deleteData();
        expect(out).toContain("cloud data deleted");

        // A reinstall now starts from an empty schema.
        await runInstallCli("cli-install-app", [app.appId], paths, session);
        await loadCloudSecret(app.appId);
        // The deletion dropped the app's PG role, and the reinstall created it
        // again with a new IAM mapping. DSQL refuses the new role, or answers
        // its queries with errors, until the change propagates, which can
        // take over a minute. The kept-data reinstall above keeps the
        // role, so it needs no wait.
        let query: Response | undefined;
        const deadline = Date.now() + 5 * 60_000;
        for (;;) {
          query = await cloudApp(appUnderTest).fetch(`/app-data/db/${app.appTable.name}`);
          if (query.status === 200 || Date.now() > deadline) break;
          await query.arrayBuffer();
          await new Promise((r) => setTimeout(r, 10_000));
        }
        expect(query.status).toBe(200);
        expect(await query.text()).not.toContain(app.appTable.expectInBody);

        // Leave nothing of the app behind for the stack teardown.
        await uninstallAppUnderTest();
        await deleteData();
      });

      // The operator's script that removes every cloud app, as the last step of
      // a run that tears the stack down anyway: the script deletes the apps'
      // roles and Lambdas, and a later install on the same stack would trust a
      // registry that still lists them. A run that keeps the stack up skips it.
      // Fails as expected: STA-164. The script never touches the cloud
      // registry, so the dashboard still lists each removed app as installed.
      (TEARDOWN === "none" ? it.skip : it.fails)(
        `scripts/teardown-cloud-apps.sh leaves ${app.appId} uninstalled with its data kept, as an uninstall does (APP-LIFE-170)`,
        async () => {
          // A member holds a row in the cloud app.
          await runInstallCli("cli-install-app", [app.appId], paths, session);
          await loadCloudSecret(app.appId);
          const table = app.appTable;
          // The deletion above dropped the app's PG role, and the install made
          // it again; DSQL refuses the new role until the change propagates.
          let insert: Response | undefined;
          const deadline = Date.now() + 5 * 60_000;
          for (;;) {
            insert = await cloudApp(appUnderTest).fetch(`/app-data/db/${table.name}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ row: table.row(syncedRecordId) }),
            });
            if (insert.status === 200 || Date.now() > deadline) break;
            await insert.arrayBuffer();
            await new Promise((r) => setTimeout(r, 10_000));
          }
          expect(insert.status, await insert.clone().text()).toBe(200);

          await runTeardownScript("teardown-cloud-apps.sh", paths);

          // The dashboard's cloud tiles read these two lists: an app it shows
          // as uninstalled with its data kept is in the second and not the first.
          const registry = createDsqlRegistry({
            hostname: config.auroraEndpoint!,
            region: REGION,
            stackPrefix: STACK_PREFIX,
            credentials: session.awsCredentials,
          });
          try {
            const installed = (await registry.listInstalledApps()).map((a) => a.appId);
            const kept = (await registry.listRetainedAppData()).map((a) => a.appId);
            expect(
              installed,
              "the cloud registry still lists the removed app as installed",
            ).not.toContain(app.appId);
            expect(kept, "the cloud registry lists no kept data for the removed app").toContain(
              app.appId,
            );
          } finally {
            await registry.close();
          }
        },
        TEARDOWN_HOOK_TIMEOUT_MS,
      );
    },
  );
}
