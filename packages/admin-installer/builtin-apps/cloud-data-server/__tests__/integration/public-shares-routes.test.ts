/**
 * Public shares through the broker's own routes, against one real Postgres.
 *
 * The owner creates a public share of an album label, and an anonymous
 * visitor reads it through `GET /public-shares/<token>/items`. The cases pin
 * what a public share admits: the visitor sees signed stand-ins and nothing
 * that names or reaches an original, except a video with no playable stand-in,
 * whose original plays; a child carrying the album label admits nothing; the
 * owner alone manages the share, from a session or a signed-in desktop; and
 * expiry, revocation and link replacement each stop the old link.
 *
 * Record shares name one record. Photos' record share shows one stand-in;
 * Starkeep Drive's direct link (`GET /public-shares/<token>/file/<name>`) redirects
 * to a file's original, or to a photo's or a video's stand-in or original as
 * the share says, and never to an archived or missing original.
 *
 * A link may carry the picture that a chat shows for it. The picture's address
 * (`GET /public-shares/<token>/preview`) gives it only while the link opens and
 * still shows the record that the picture was made from.
 *
 * The page that a link opens (`GET /public-link-pages/apps/<appId>/p/<token>`)
 * is the app's own, with the link's title and picture in its head.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts";
import { HeadObjectCommand, RestoreObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PGlite } from "@electric-sql/pglite";
import { signRequest } from "@starkeep/app-client";
import {
  CATEGORIES,
  hasMetadataTable,
  pgMetadataTableName,
  typeCategory,
} from "@starkeep/protocol-primitives";
import { PG_RAW_PARSERS } from "@starkeep/storage-aurora-dsql";
import { ORIGIN_HEADER } from "@starkeep/protocol-primitives";
import type { APIGatewayEvent, LambdaContext } from "../../src/handler-utils.js";
import { __resetAccountAppsForTests } from "../../src/account-apps.js";
import { storeOnlyApps } from "../account-apps-deps.js";
import { PAGE } from "../link-page-fixture.js";
import { jpeg, png, segment } from "../preview-pictures.js";
import { installUserTokenFixture, mintTestUserToken } from "../user-token.js";
import {
  createAppNodeWatermarks,
  createCloudSchema,
} from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";

const ssmMock = mockClient(SSMClient);
const stsMock = mockClient(STSClient);
const s3Mock = mockClient(S3Client);

const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};
const CF_SIGNING_PARAM = "/teststack/app-creds/_cloudfront-signing";
const cfKeyPair = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

const PHOTOS = "photos";
const DRIVE = "starkeep-drive";
const A = "user-a";
const B = "user-b";
const ALBUM = "4de58a3c4d2a33014de58a3c4d2a3301";
const ORIGINAL_HASH = "a".repeat(64);
const STAND_IN_HASH = "b".repeat(64);
const CROP_HASH = "d".repeat(64);
const BARE_HASH = "e".repeat(64);

type HandlerModule = typeof import("../../src/api-handler.js");
let handler: HandlerModule["handler"];
let setDbFactory: HandlerModule["__setDatabaseClientFactoryForTests"];
let takeOverlapRefusals: HandlerModule["__takeOverlapRefusalsForTests"];
/** What happens right before a statement of the handler, such as another device's change. */
let beforeStatement: ((text: string) => Promise<void> | void) | null = null;
/** The address that the handler answers now, and each address that read a picture's bytes. */
let asked = "";
const readBytes: string[] = [];
const tokens: Record<string, string> = {};
let deviceToken: string;
const DEVICE_CLIENT_ID = "test-device-client";
const ORIGIN_SECRET = "o".repeat(32);
let pg: PGlite;

/** The hosts of the stored signing config, or null for one that nobody can read. */
let signingHosts: { domain: string; hosts?: string[] } | null;

beforeAll(async () => {
  // Every request reads the signing config again, so a test can change the domain.
  process.env.HMAC_CACHE_TTL_MS = "0";
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "pglite.test";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
  process.env.CLOUDFRONT_SIGNING_PARAM = CF_SIGNING_PARAM;
  process.env.STARKEEP_ORIGIN_SECRET = ORIGIN_SECRET;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const mod = await import("../../src/api-handler.js");
  handler = (event, ...rest) => {
    asked = (event as APIGatewayEvent).rawPath;
    return mod.handler(event, ...rest);
  };
  setDbFactory = mod.__setDatabaseClientFactoryForTests;
  takeOverlapRefusals = mod.__takeOverlapRefusalsForTests;
  await installUserTokenFixture();
  tokens[A] = await mintTestUserToken({ sub: A });
  tokens[B] = await mintTestUserToken({ sub: B });
  process.env.STARKEEP_DEVICE_USER_POOL_CLIENT_ID = DEVICE_CLIENT_ID;
  deviceToken = await mintTestUserToken({ sub: A, aud: DEVICE_CLIENT_ID });
  // One PGlite per file; each test starts from dropAllUserSchemas + the seed.
  pg = new PGlite();
  await pg.waitReady;
});

afterAll(async () => {
  await pg.close();
  setDbFactory(null);
});

beforeEach(async () => {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
  await pg.exec(`
    INSERT INTO platform.access_grants (app_id, type_id, access, metadata_write) VALUES
      ('${PHOTOS}', 'image/jpeg', 'readwrite', true),
      ('${PHOTOS}', 'image/avif', 'readwrite', true),
      ('${PHOTOS}', 'video/mp4', 'readwrite', true),
      ('${PHOTOS}', 'video/webm', 'readwrite', true);
    INSERT INTO platform.app_label_keys (app_id, key, description) VALUES
      ('${PHOTOS}', 'album', null),
      ('${PHOTOS}', 'derived', null);
    INSERT INTO public_sharing.app_capabilities (app_id) VALUES ('${PHOTOS}'), ('${DRIVE}');
    CREATE SCHEMA IF NOT EXISTS app_data;
    CREATE TABLE app_data.starkeep_drive___starkeep_byte_coverage (
      user_id text NOT NULL,
      node_id text NOT NULL,
      hlc text NOT NULL,
      PRIMARY KEY (user_id, node_id)
    );
    CREATE SCHEMA IF NOT EXISTS app_data;
  `);
  await createAppNodeWatermarks(pg, "app_data.starkeep_drive__");
  await createAppNodeWatermarks(pg, "app_data.photos__");
  setDbFactory({
    createClient: async () => ({
      async query(text, values) {
        if (/preview_bytes/.test(text) && !/^(insert|delete)(?!.*returning)/i.test(text)) {
          readBytes.push(asked);
        }
        await beforeStatement?.(text);
        const result = await pg.query(text, values as unknown[] | undefined, {
          parsers: PG_RAW_PARSERS,
        });
        return { rows: result.rows as Record<string, unknown>[] };
      },
      async end() {},
    }),
  });

  ssmMock.reset();
  stsMock.reset();
  s3Mock.reset();
  signingHosts = { domain: "dtest.cloudfront.net" };
  ssmMock.on(GetParameterCommand).callsFake(async (input: { Name?: string }) => {
    if (input.Name === CF_SIGNING_PARAM) {
      if (!signingHosts) throw new Error("ThrottlingException");
      return {
        Parameter: {
          Value: JSON.stringify({
            keyPairId: "KTEST",
            ...signingHosts,
            privateKey: cfKeyPair.privateKey,
          }),
        },
      };
    }
    const appId = input.Name!.split("/").pop()!;
    return { Parameter: { Value: JSON.stringify({ hmacSecret: `secret-${appId}` }) } };
  });
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAFAKE",
      SecretAccessKey: "fake-secret",
      SessionToken: "fake-token",
      Expiration: new Date(Date.now() + 900_000),
    },
  });
  s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 3 });
});

afterEach(() => {
  beforeStatement = null;
  expect(takeOverlapRefusals()).toEqual([]);
  // The database charges a read for the whole picture, so only the picture's
  // own address may read the bytes.
  const elsewhere = readBytes.splice(0).filter((p) => !/^\/public-shares\/[^/]+\/preview$/.test(p));
  expect(elsewhere).toEqual([]);
});

function parse(res: { statusCode: number; body?: string; headers?: Record<string, string> }) {
  return {
    status: res.statusCode,
    headers: res.headers ?? {},
    body: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : {},
    raw: res.body ?? "",
  };
}

async function call(
  userId: string,
  method: string,
  subPath: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
) {
  return callAs(PHOTOS, userId, method, subPath, body, extraHeaders);
}

async function callAs(
  appId: string,
  userId: string,
  method: string,
  subPath: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const bodyless = method === "GET" || method === "DELETE";
  const bodyStr = body === undefined ? undefined : JSON.stringify(body);
  const headers = signRequest({
    appId,
    hmacSecret: `secret-${appId}`,
    method,
    path: subPath.split("?")[0]!,
    ...(bodyless ? {} : { body: bodyStr }),
  });
  const [path, search] = subPath.split("?");
  const event: APIGatewayEvent = {
    rawPath: `/apps/${appId}${path}`,
    requestContext: { http: { method } },
    headers: { ...headers, "X-Starkeep-User-Token": tokens[userId]!, ...extraHeaders },
    ...(search ? { queryStringParameters: Object.fromEntries(new URLSearchParams(search)) } : {}),
    ...(bodyStr !== undefined ? { body: bodyStr } : {}),
  };
  return parse(await handler(event, context));
}

/**
 * A signed-in desktop, as its local data server forwards a request: user A's
 * device token alone, with no app signature.
 */
async function device(method: string, subPath: string, body?: unknown) {
  const bodyStr = body === undefined ? undefined : JSON.stringify(body);
  return parse(
    await handler(
      {
        rawPath: `/apps/${PHOTOS}${subPath}`,
        requestContext: { http: { method } },
        headers: { "X-Starkeep-User-Token": deviceToken },
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      },
      context,
    ),
  );
}

/** An anonymous visitor: no signature, no token, no cookie. */
async function visit(linkToken: string, cursor?: string) {
  return parse(
    await handler(
      {
        rawPath: `/public-shares/${linkToken}/items`,
        requestContext: { http: { method: "GET" } },
        headers: {},
        ...(cursor ? { queryStringParameters: { cursor } } : {}),
      },
      context,
    ),
  );
}

/** An anonymous visitor of a direct link. */
async function visitFile(linkToken: string) {
  const res = await handler(
    {
      rawPath: `/public-shares/${linkToken}/file/notes.md`,
      requestContext: { http: { method: "GET" } },
      headers: {},
    },
    context,
  );
  const { headers } = res as { headers?: Record<string, string> };
  return { status: res.statusCode, headers: headers ?? {}, raw: res.body ?? "" };
}

async function register(
  userId: string,
  body: Record<string, unknown>,
  appId: string = PHOTOS,
): Promise<string> {
  const res = await callAs(appId, userId, "POST", "/data/records", body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body["record"] as { id: string }).id;
}

/** An original at 4000×3000 (self-canonical), its 2560 stand-in, and the album label. */
async function albumWithOnePhoto(userId: string = A) {
  const original = await register(userId, {
    type: "image/jpeg",
    contentType: "image/jpeg",
    contentHash: ORIGINAL_HASH,
    sizeBytes: 3_000_000,
    fileName: "beach.jpg",
    fidelity: 4000,
    metadata: { width: 4000, height: 3000 },
  });
  const standIn = await register(userId, {
    type: "image/avif",
    contentType: "image/avif",
    contentHash: STAND_IN_HASH,
    sizeBytes: 300_000,
    fileName: "beach-2560.avif",
    parentId: original,
    standIn: { role: "smaller", fidelity: 2560 },
  });
  await label(userId, original);
  return { original, standIn };
}

async function label(userId: string, recordId: string) {
  const res = await call(userId, "POST", "/data/labels", {
    labels: [{ recordId, key: "album", value: ALBUM }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const ALBUM_SOURCE = { kind: "label", key: "album", value: ALBUM };

async function share(userId: string = A, extra: Record<string, unknown> = {}) {
  const res = await call(userId, "POST", "/data/public-shares", {
    source: ALBUM_SOURCE,
    title: "Summer",
    lifetime: "7d",
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["publicShare"] as { id: string; linkToken: string; expiresAtMs: number | null };
}

/** A record share as `appId`. Answers the raw response, so a refusal can be asserted. */
async function shareRecord(
  appId: string,
  recordId: string,
  extra: Record<string, unknown> = {},
  userId: string = A,
) {
  return callAs(appId, userId, "POST", "/data/public-shares", {
    source: { kind: "record", recordId },
    title: "Beach",
    lifetime: "1d",
    ...extra,
  });
}

function made(res: { status: number; body: Record<string, unknown> }) {
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body["publicShare"] as { id: string; linkToken: string; serves: string };
}

async function markAvailability(key: string, state: "archived" | "restoring") {
  await pg.query(
    `INSERT INTO common_data.object_availability
       (user_id, object_storage_key, state, tier, expected_latency_hours, observed_at_ms)
     VALUES ($1, $2, $3, 'DEEP_ARCHIVE', 12, 1)`,
    [A, key, state],
  );
}

const PDF_HASH = "f".repeat(64);
const PDF_KEY = `common-data/${A}/document/ff/${PDF_HASH}`;
const ORIGINAL_KEY = `common-data/${A}/image/aa/${ORIGINAL_HASH}`;

/** A PDF, written as Drive, which reads and writes every type. */
async function pdf(userId: string = A, contentHash: string = PDF_HASH) {
  return register(
    userId,
    {
      type: "document/pdf",
      contentType: "application/pdf",
      contentHash,
      sizeBytes: 40_000,
      fileName: "trip-notes.pdf",
    },
    DRIVE,
  );
}

/** A video with its poster and no playable stand-in. */
async function videoWithPoster(hashes: { video: string; poster: string }) {
  const video = await register(A, {
    type: "video/mp4",
    contentType: "video/mp4",
    contentHash: hashes.video,
    sizeBytes: 50_000_000,
    fileName: "clip.mp4",
    fidelity: 8000,
  });
  await register(A, {
    type: "image/jpeg",
    contentType: "image/jpeg",
    contentHash: hashes.poster,
    sizeBytes: 90_000,
    fileName: "clip-poster.jpg",
    parentId: video,
    labels: [{ key: "derived", value: "video-poster-720p" }],
    metadata: { width: 1280, height: 720 },
  });
  return video;
}

/** Answer "not there" for the keys naming one of `hashes`, and present for the rest. */
function notInCloud(...hashes: string[]) {
  s3Mock.on(HeadObjectCommand).callsFake(async (input: { Key?: string }) => {
    if (hashes.some((h) => input.Key!.includes(h))) {
      throw Object.assign(new Error("NotFound"), { name: "NotFound" });
    }
    return { ContentLength: 3 };
  });
}

describe("the cloud's main address in the owner's answers (SHARED-1075)", () => {
  const CLOUDFRONT = "dtest.cloudfront.net";
  const CUSTOM = "photos.example.com";

  /** The main address in the answers to create, list, read and change one link. */
  async function mainAddresses(headers?: Record<string, string>) {
    const created = await call(
      A,
      "POST",
      "/data/public-shares",
      { source: ALBUM_SOURCE, title: "Summer", lifetime: "7d" },
      headers,
    );
    const { id } = created.body["publicShare"] as { id: string };
    const listed = await call(A, "GET", "/data/public-shares", undefined, headers);
    const read = await call(A, "GET", `/data/public-shares/${id}`, undefined, headers);
    const changed = await call(
      A,
      "PATCH",
      `/data/public-shares/${id}`,
      { rotateLink: true },
      headers,
    );
    const answers = [created, listed, read, changed];
    expect(answers.map((a) => a.status)).toEqual([201, 200, 200, 200]);
    return answers.map((a) => a.body["mainBaseUrl"]);
  }

  const all = (host: string) => Array(4).fill(`https://${host}`) as string[];

  it("is the cloudfront.net address without a custom domain", async () => {
    expect(await mainAddresses()).toEqual(all(CLOUDFRONT));
  });

  it("is the custom domain once the cloud answers there", async () => {
    signingHosts = { domain: CUSTOM, hosts: [CUSTOM, CLOUDFRONT] };
    expect(await mainAddresses()).toEqual(all(CUSTOM));
  });

  it("stays the cloudfront.net address while an attached domain does not answer yet", async () => {
    signingHosts = { domain: CLOUDFRONT, hosts: [CLOUDFRONT, CUSTOM] };
    expect(await mainAddresses()).toEqual(all(CLOUDFRONT));
  });

  it("follows a changed domain, and returns to the cloudfront.net address after a removal", async () => {
    signingHosts = { domain: CUSTOM, hosts: [CUSTOM, CLOUDFRONT] };
    expect(await mainAddresses()).toEqual(all(CUSTOM));
    signingHosts = { domain: "files.example.org", hosts: ["files.example.org", CLOUDFRONT] };
    expect(await mainAddresses()).toEqual(all("files.example.org"));
    signingHosts = { domain: CLOUDFRONT, hosts: [CLOUDFRONT] };
    expect(await mainAddresses()).toEqual(all(CLOUDFRONT));
  });

  it.each([CLOUDFRONT, `${PHOTOS}.${CUSTOM}`, "evil.example.net"])(
    "is not a choice of the caller's headers: %s",
    async (host) => {
      signingHosts = { domain: CUSTOM, hosts: [CUSTOM, CLOUDFRONT] };
      const forged = {
        host,
        origin: `https://${host}`,
        "x-forwarded-host": host,
        "x-starkeep-viewer-host": host,
        "x-starkeep-host-mode": "own",
      };
      expect(await mainAddresses(forged)).toEqual(all(CUSTOM));
    },
  );

  it("is left out while the cloud cannot read its address, and the links still work", async () => {
    signingHosts = null;
    expect(await mainAddresses()).toEqual(Array(4).fill(undefined));
  });
});

describe("a visitor of a share holding a video with no playable stand-in", () => {
  // Hashes of each test's own: a warm Lambda remembers a key once seen present.
  type Item = { playback: { url: string; type: string } | null; sizes: unknown[] };
  async function onlyItem(linkToken: string): Promise<Item> {
    const page = await visit(linkToken);
    expect(page.status, page.raw).toBe(200);
    const items = page.body["items"] as Item[];
    expect(items).toHaveLength(1);
    return items[0]!;
  }

  it("plays the original from an album, with its type pinned", async () => {
    const video = await videoWithPoster({ video: "a1".repeat(32), poster: "a2".repeat(32) });
    await label(A, video);
    const item = await onlyItem((await share()).linkToken);
    expect(item.playback!.type).toBe("video/mp4");
    const url = new URL(item.playback!.url);
    expect(url.pathname).toBe(`/common-data/${A}/video/${"a1".repeat(32)}`);
    expect(url.searchParams.get("response-content-type")).toBe("video/mp4");
    expect(url.searchParams.get("response-content-disposition")).toContain('"Summer.mp4"');
    // The member's own file name stays private.
    expect(item.playback!.url).not.toContain("clip");
  });

  it("plays the original from a Photos record link, on the page and directly", async () => {
    const video = await videoWithPoster({ video: "b1".repeat(32), poster: "b2".repeat(32) });
    const created = made(await shareRecord(PHOTOS, video));
    expect((await onlyItem(created.linkToken)).playback!.url).toContain("b1".repeat(32));
    const file = await visitFile(created.linkToken);
    expect(file.status, file.raw).toBe(302);
    expect(file.headers["Location"]).toContain("b1".repeat(32));
  });

  it("stops receiving the original once a playable stand-in is in the cloud", async () => {
    const video = await videoWithPoster({ video: "c1".repeat(32), poster: "c2".repeat(32) });
    await label(A, video);
    const created = await share();
    const webm = "c3".repeat(32);
    await register(A, {
      type: "video/webm",
      contentType: "video/webm",
      contentHash: webm,
      sizeBytes: 5_000_000,
      fileName: "clip-2000.webm",
      parentId: video,
      standIn: { role: "smaller", fidelity: 2000 },
    });
    notInCloud(webm);
    expect((await onlyItem(created.linkToken)).playback!.url).toContain("c1".repeat(32));
    notInCloud();
    expect((await onlyItem(created.linkToken)).playback!.url).toContain(webm);
  });

  it.each(["archived", "restoring"] as const)(
    "sees only the poster when it is %s, and starts no thaw",
    async (state) => {
      const h = state === "archived" ? "d" : "e";
      const hash = `${h}1`.repeat(32);
      const video = await videoWithPoster({ video: hash, poster: `${h}2`.repeat(32) });
      const created = made(await shareRecord(PHOTOS, video));
      await markAvailability(`common-data/${A}/video/${hash.slice(0, 2)}/${hash}`, state);
      const item = await onlyItem(created.linkToken);
      expect(item.playback).toBeNull();
      expect(item.sizes).toHaveLength(1);
      const file = await visitFile(created.linkToken);
      expect(file.status).toBe(409);
      expect(file.raw).toContain("This file is archived.");
      expect(s3Mock.commandCalls(RestoreObjectCommand)).toHaveLength(0);
    },
  );

  it("sees only the poster while the original is still on a device", async () => {
    const video = await videoWithPoster({ video: "f1".repeat(32), poster: "f2".repeat(32) });
    const created = made(await shareRecord(PHOTOS, video));
    notInCloud("f1".repeat(32));
    expect((await onlyItem(created.linkToken)).playback).toBeNull();
    expect((await visitFile(created.linkToken)).status).toBe(409);
  });

  it("never receives it from a Drive link that serves the stand-in", async () => {
    const video = await videoWithPoster({ video: "91".repeat(32), poster: "92".repeat(32) });
    const created = made(await shareRecord(DRIVE, video));
    const file = await visitFile(created.linkToken);
    expect(file.status).toBe(409);
    expect(file.raw).toContain("This file has not finished uploading.");
    expect((await visit(created.linkToken)).raw).not.toContain("91".repeat(32));
  });
});

describe("a visitor of a public share", () => {
  it("sees the album's stand-in and nothing that names or reaches the original", async () => {
    const { original, standIn } = await albumWithOnePhoto();
    const created = await share();

    const page = await visit(created.linkToken);
    expect(page.status, page.raw).toBe(200);
    expect(page.headers["Cache-Control"]).toBe("public, max-age=60");
    expect(page.body["title"]).toBe("Summer");
    const items = page.body["items"] as Array<{
      id: string;
      category: string;
      width: number;
      height: number;
      sizes: Array<{ longEdge: number; url: string }>;
    }>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ category: "image", width: 2560, height: 1920 });
    expect(items[0]!.sizes.map((s) => s.longEdge)).toEqual([2560]);
    expect(items[0]!.sizes[0]!.url).toContain(`common-data/${A}/image/${STAND_IN_HASH}?`);

    // No original key, hash or record id anywhere in the answer.
    for (const secret of [ORIGINAL_HASH, original, standIn, "beach"]) {
      expect(page.raw).not.toContain(secret);
    }
  });

  it("sees a video's poster frame and playable stand-in, and not the video itself", async () => {
    const VIDEO_HASH = "1".repeat(64);
    const POSTER_HASH = "2".repeat(64);
    const WEBM_HASH = "3".repeat(64);
    const video = await register(A, {
      type: "video/mp4",
      contentType: "video/mp4",
      contentHash: VIDEO_HASH,
      sizeBytes: 50_000_000,
      fileName: "clip.mp4",
      fidelity: 8000,
    });
    await register(A, {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: POSTER_HASH,
      sizeBytes: 90_000,
      fileName: "clip-poster.jpg",
      parentId: video,
      labels: [{ key: "derived", value: "video-poster-720p" }],
      metadata: { width: 1280, height: 720 },
    });
    await register(A, {
      type: "video/webm",
      contentType: "video/webm",
      contentHash: WEBM_HASH,
      sizeBytes: 5_000_000,
      fileName: "clip-2000.webm",
      parentId: video,
      standIn: { role: "smaller", fidelity: 2000 },
    });
    await label(A, video);
    const created = await share();

    const page = await visit(created.linkToken);
    expect(page.status, page.raw).toBe(200);
    const items = page.body["items"] as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ category: "video", width: 1280, height: 720 });
    expect(JSON.stringify(items[0]!["sizes"])).toContain(POSTER_HASH);
    expect((items[0]!["playback"] as { url: string }).url).toContain(WEBM_HASH);
    expect(page.raw).not.toContain(VIDEO_HASH);
  });

  it("sees nothing through a label on a child record", async () => {
    const { original } = await albumWithOnePhoto();
    const crop = await register(A, {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: CROP_HASH,
      sizeBytes: 1_000,
      fileName: "crop.jpg",
      parentId: original,
    });
    await label(A, crop);
    const created = await share();

    const page = await visit(created.linkToken);
    expect((page.body["items"] as unknown[]).length).toBe(1);
    expect(page.raw).not.toContain(CROP_HASH);
  });

  it("does not see a member with no stand-in yet", async () => {
    const bare = await register(A, {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: BARE_HASH,
      sizeBytes: 2_000_000,
      fileName: "bare.jpg",
      fidelity: 3000,
      metadata: { width: 3000, height: 2000 },
    });
    await label(A, bare);
    const created = await share();

    const page = await visit(created.linkToken);
    expect(page.body["items"]).toEqual([]);
    expect(page.raw).not.toContain(BARE_HASH);
  });

  it("never sees another user's photos carrying the same label value", async () => {
    await albumWithOnePhoto(B);
    const created = await share(A);
    const page = await visit(created.linkToken);
    expect(page.body["items"]).toEqual([]);
    expect(page.raw).not.toContain(B);
  });

  it("is refused an unknown token, a revoked share and an expired one", async () => {
    await albumWithOnePhoto();
    expect((await visit("A".repeat(22))).status).toBe(404);

    const created = await share();
    expect((await call(A, "DELETE", `/data/public-shares/${created.id}`)).status).toBe(200);
    expect((await visit(created.linkToken)).status).toBe(404);

    const expiring = await share();
    await pg.query("UPDATE public_sharing.public_shares SET expires_at_ms = 1 WHERE id = $1", [
      expiring.id,
    ]);
    expect((await visit(expiring.linkToken)).status).toBe(410);
  });

  it("is refused once the app loses the capability", async () => {
    await albumWithOnePhoto();
    const created = await share();
    await pg.query("DELETE FROM public_sharing.app_capabilities");
    expect((await visit(created.linkToken)).status).toBe(404);
  });

  it("finds the link gone while the owner may not use the app, and back with the same link (SHARED-240)", async () => {
    const { original } = await albumWithOnePhoto();
    const album = await share();
    const direct = made(await shareRecord(PHOTOS, original));
    expect((await visit(album.linkToken)).status).toBe(200);
    const unknown = "x".repeat(album.linkToken.length);

    await storeOnlyApps(pg, A, "planner");
    __resetAccountAppsForTests();
    const gone = await visit(unknown);
    expect(gone.status).toBe(404);
    expect(await visit(album.linkToken)).toEqual(gone);
    expect(await visitFile(direct.linkToken)).toEqual(await visitFile(unknown));
    // An expired link says nothing either, though it names its expiry while the app is allowed.
    await pg.query(`UPDATE public_sharing.public_shares SET expires_at_ms = 1 WHERE id = $1`, [
      album.id,
    ]);
    expect(await visit(album.linkToken)).toEqual(gone);

    await pg.query(`UPDATE public_sharing.public_shares SET expires_at_ms = null WHERE id = $1`, [
      album.id,
    ]);
    await storeOnlyApps(pg, A, PHOTOS);
    __resetAccountAppsForTests();
    expect((await visit(album.linkToken)).body["items"]).toHaveLength(1);
    expect((await visitFile(direct.linkToken)).status).toBe(302);
  });

  it("is asked to try again when the check of the owner's apps fails, and learns nothing about the owner", async () => {
    const { original } = await albumWithOnePhoto();
    const album = await share();
    const direct = made(await shareRecord(PHOTOS, original));
    __resetAccountAppsForTests();
    await pg.exec(`ALTER TABLE platform.accounts RENAME TO accounts_away`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const page = await visit(album.linkToken);
    expect(page.status).toBe(503);
    expect(page.body).toEqual({ error: "This link is unavailable right now. Try again" });
    const file = await visitFile(direct.linkToken);
    expect(file.status).toBe(503);
    expect(file.raw).toContain("This link is unavailable right now. Try again.");
  });

  it("loses the old link when the owner replaces it", async () => {
    await albumWithOnePhoto();
    const created = await share();
    const rotated = await call(A, "PATCH", `/data/public-shares/${created.id}`, {
      rotateLink: true,
    });
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    const next = rotated.body["publicShare"] as { linkToken: string };
    expect(next.linkToken).not.toBe(created.linkToken);
    expect((await visit(created.linkToken)).status).toBe(404);
    expect((await visit(next.linkToken)).status).toBe(200);
  });

  it("stops seeing a photo once the owner takes it out of the album", async () => {
    const { original } = await albumWithOnePhoto();
    const created = await share();
    expect((await visit(created.linkToken)).body["items"]).toHaveLength(1);

    const retracted = await call(A, "POST", "/data/labels/retract", {
      labels: [{ recordId: original, key: "album", value: ALBUM }],
    });
    expect(retracted.status, JSON.stringify(retracted.body)).toBe(200);

    const page = await visit(created.linkToken);
    expect(page.status, page.raw).toBe(200);
    expect(page.body["items"]).toEqual([]);
    expect(page.raw).not.toContain(STAND_IN_HASH);
  });

  it("gets no error and no wider page for a cursor it made up", async () => {
    // The cursor is the one free input. A malformed one cannot widen the
    // query: the album predicate and the owner scope are not in it.
    await albumWithOnePhoto();
    await albumWithOnePhoto(B);
    const created = await share();
    const page = await visit(created.linkToken, "not-a-cursor");
    expect(page.status).toBeLessThan(500);
    expect(page.raw).not.toContain(B);
  });
});

describe("the owner's public-share routes", () => {
  it("default to a 30-day lifetime, and allow never", async () => {
    const before = Date.now();
    const defaulted = await share(A, { lifetime: undefined });
    expect(defaulted.expiresAtMs).toBeGreaterThanOrEqual(before + 30 * 86_400_000);
    const forever = await share(A, { lifetime: "never" });
    expect(forever.expiresAtMs).toBeNull();
    const listed = await call(A, "GET", `/data/public-shares?labelKey=album&labelValue=${ALBUM}`);
    expect((listed.body["publicShares"] as unknown[]).length).toBe(2);
  });

  it("refuse another user's share as missing", async () => {
    const created = await share(A);
    expect((await call(B, "GET", `/data/public-shares/${created.id}`)).status).toBe(404);
    expect((await call(B, "DELETE", `/data/public-shares/${created.id}`)).status).toBe(404);
    expect(
      (await call(B, "PATCH", `/data/public-shares/${created.id}`, { lifetime: "never" })).status,
    ).toBe(404);
    expect((await call(B, "GET", "/data/public-shares")).body["publicShares"]).toEqual([]);
    expect((await call(A, "GET", `/data/public-shares/${created.id}`)).status).toBe(200);
  });

  it("refuse creation without the approved capability", async () => {
    await pg.query("DELETE FROM public_sharing.app_capabilities");
    const res = await call(A, "POST", "/data/public-shares", {
      source: ALBUM_SOURCE,
      title: "Summer",
    });
    expect(res.status).toBe(403);
    expect((await pg.query("SELECT * FROM public_sharing.public_shares")).rows).toEqual([]);
  });

  it("refuse an undeclared label key and a bad lifetime", async () => {
    const undeclared = await call(A, "POST", "/data/public-shares", {
      source: { kind: "label", key: "faces", value: "Alice" },
      title: "Alice",
    });
    expect(undeclared.status).toBe(400);
    const badLifetime = await call(A, "POST", "/data/public-shares", {
      source: ALBUM_SOURCE,
      title: "Summer",
      lifetime: "5y",
    });
    expect(badLifetime.status).toBe(400);
    const original = await call(A, "POST", "/data/public-shares", {
      source: ALBUM_SOURCE,
      serves: "original",
      title: "Summer",
    });
    expect(original.status).toBe(400);
  });

  it("let a signed-in desktop create, change and stop a link, as its local data server forwards", async () => {
    await albumWithOnePhoto();
    const created = await device("POST", "/data/public-shares", {
      source: ALBUM_SOURCE,
      title: "Summer",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const made = created.body["publicShare"] as { id: string; linkToken: string };
    expect((await visit(made.linkToken)).status).toBe(200);
    // The device acts for its user: the share is A's, as a session's would be.
    expect((await call(A, "GET", `/data/public-shares/${made.id}`)).status).toBe(200);
    const listed = await device("GET", "/data/public-shares");
    expect((listed.body["publicShares"] as unknown[]).length).toBe(1);
    expect(
      (await device("PATCH", `/data/public-shares/${made.id}`, { lifetime: "1d" })).status,
    ).toBe(200);
    expect((await device("DELETE", `/data/public-shares/${made.id}`)).status).toBe(200);
    expect((await visit(made.linkToken)).status).toBe(404);
  });

  it("hold a signed-in desktop to the capability and to its own user's shares", async () => {
    const others = await share(B);
    expect((await device("GET", `/data/public-shares/${others.id}`)).status).toBe(404);
    expect((await device("DELETE", `/data/public-shares/${others.id}`)).status).toBe(404);
    await pg.query("DELETE FROM public_sharing.app_capabilities");
    const res = await device("POST", "/data/public-shares", {
      source: ALBUM_SOURCE,
      title: "Summer",
    });
    expect(res.status).toBe(403);
    expect((await pg.query("SELECT owner_user_id FROM public_sharing.public_shares")).rows).toEqual(
      [{ owner_user_id: B }],
    );
  });
});

describe("a record share", () => {
  it("from Photos shows one photo's stand-in on the items page and through the direct link", async () => {
    const { original } = await albumWithOnePhoto();
    const created = made(await shareRecord(PHOTOS, original));
    expect(created.serves).toBe("stand-in");

    const page = await visit(created.linkToken);
    expect(page.status, page.raw).toBe(200);
    expect(page.body["source"]).toBe("record");
    const items = page.body["items"] as Array<{ sizes: Array<{ url: string }> }>;
    expect(items).toHaveLength(1);
    expect(items[0]!.sizes[0]!.url).toContain(STAND_IN_HASH);
    expect(page.raw).not.toContain(ORIGINAL_HASH);

    const file = await visitFile(created.linkToken);
    expect(file.status).toBe(302);
    expect(file.headers["Location"]).toContain(STAND_IN_HASH);
    expect(file.headers["Location"]).not.toContain(ORIGINAL_HASH);
    expect(file.headers["Referrer-Policy"]).toBe("no-referrer");
  });

  it("from Photos is refused the original", async () => {
    const { original } = await albumWithOnePhoto();
    const res = await shareRecord(PHOTOS, original, { serves: "original" });
    expect(res.status).toBe(403);
    expect((await pg.query("SELECT * FROM public_sharing.public_shares")).rows).toEqual([]);
  });

  it("from Drive serves a photo's largest stand-in by default, named in its own format", async () => {
    const { original } = await albumWithOnePhoto();
    const created = made(await shareRecord(DRIVE, original));
    expect(created.serves).toBe("stand-in");
    const file = await visitFile(created.linkToken);
    expect(file.status).toBe(302);
    const location = new URL(file.headers["Location"]!);
    expect(location.pathname).toContain(STAND_IN_HASH);
    expect(location.searchParams.get("response-content-type")).toBe("image/avif");
    expect(location.searchParams.get("response-content-disposition")).toMatch(
      /^inline; filename="Beach\.avif"/,
    );
  });

  it("from Drive serves a photo's original when asked, named after the title", async () => {
    const { original } = await albumWithOnePhoto();
    const created = made(await shareRecord(DRIVE, original, { serves: "original" }));
    expect(created.serves).toBe("original");
    const file = await visitFile(created.linkToken);
    expect(file.status, file.raw).toBe(302);
    const location = new URL(file.headers["Location"]!);
    expect(location.pathname).toBe(`/common-data/${A}/image/${ORIGINAL_HASH}`);
    expect(location.searchParams.get("response-content-type")).toBe("image/jpeg");
    expect(location.searchParams.get("response-content-disposition")).toMatch(
      /^inline; filename="Beach\.jpg"/,
    );
    // The items page still never signs the original, whatever the share says.
    const page = await visit(created.linkToken);
    expect(page.raw).not.toContain(ORIGINAL_HASH);
  });

  it("from Drive serves a video's playable stand-in, or the video itself", async () => {
    const VIDEO_HASH = "1".repeat(64);
    const WEBM_HASH = "3".repeat(64);
    const video = await register(A, {
      type: "video/mp4",
      contentType: "video/mp4",
      contentHash: VIDEO_HASH,
      sizeBytes: 50_000_000,
      fileName: "clip.mp4",
      fidelity: 8000,
    });
    await register(A, {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: "2".repeat(64),
      sizeBytes: 90_000,
      fileName: "clip-poster.jpg",
      parentId: video,
      labels: [{ key: "derived", value: "video-poster-720p" }],
      metadata: { width: 1280, height: 720 },
    });
    await register(A, {
      type: "video/webm",
      contentType: "video/webm",
      contentHash: WEBM_HASH,
      sizeBytes: 5_000_000,
      fileName: "clip-2000.webm",
      parentId: video,
      standIn: { role: "smaller", fidelity: 2000 },
    });
    // The poster is labelled in Photos' derived key, which Drive's share does
    // not read; the direct link needs no poster.
    const original = made(await shareRecord(DRIVE, video, { serves: "original" }));
    const toOriginal = await visitFile(original.linkToken);
    expect(toOriginal.status, toOriginal.raw).toBe(302);
    expect(toOriginal.headers["Location"]).toContain(VIDEO_HASH);

    const standIn = made(await shareRecord(DRIVE, video));
    const toStandIn = await visitFile(standIn.linkToken);
    expect(toStandIn.status, toStandIn.raw).toBe(302);
    expect(toStandIn.headers["Location"]).toContain(WEBM_HASH);
    expect(toStandIn.headers["Location"]).not.toContain(VIDEO_HASH);
  });

  it("from Drive serves a file's original, whatever serves was asked", async () => {
    const id = await pdf();
    const created = made(await shareRecord(DRIVE, id, { title: "Trip notes" }));
    expect(created.serves).toBe("original");
    const file = await visitFile(created.linkToken);
    expect(file.status, file.raw).toBe(302);
    const location = new URL(file.headers["Location"]!);
    expect(location.pathname).toBe(`/common-data/${A}/document/${PDF_HASH}`);
    expect(location.searchParams.get("response-content-type")).toBe("application/pdf");
    expect(location.searchParams.get("response-content-disposition")).toMatch(
      /^inline; filename="Trip notes\.pdf"/,
    );
    // A file has nothing to show on the items page.
    expect((await visit(created.linkToken)).body["items"]).toEqual([]);
  });

  it.each([
    ["an SVG", "image/svg", "image/svg+xml", "drawing.svg"],
    ["an HTML file", "document/html", "text/html", "page.html"],
  ])(
    "from Drive downloads %s as an opaque file, so its script never runs on this origin",
    async (_, type, contentType, fileName) => {
      const id = await register(
        A,
        { type, contentType, contentHash: "4".repeat(64), sizeBytes: 2_000, fileName },
        DRIVE,
      );
      const created = made(await shareRecord(DRIVE, id, { serves: "original", title: fileName }));
      const file = await visitFile(created.linkToken);
      expect(file.status, file.raw).toBe(302);
      const location = new URL(file.headers["Location"]!);
      expect(location.searchParams.get("response-content-type")).toBe("application/octet-stream");
      expect(location.searchParams.get("response-content-disposition")).toMatch(
        new RegExp(`^attachment; filename="${fileName.replace(".", "\\.")}"`),
      );
    },
  );

  it("is listed by its record, and answers its source", async () => {
    const id = await pdf();
    made(await shareRecord(DRIVE, id));
    const listed = await callAs(DRIVE, A, "GET", `/data/public-shares?recordId=${id}`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect(listed.body["mayPublish"]).toBe(true);
    expect(listed.body["publicShares"]).toMatchObject([
      { source: { kind: "record", recordId: id }, serves: "original", title: "Beach" },
    ]);
    // Photos' list is Photos' own.
    expect((await call(A, "GET", "/data/public-shares")).body["publicShares"]).toEqual([]);
  });

  it("stops showing anything once its record is deleted", async () => {
    const id = await pdf();
    const created = made(await shareRecord(DRIVE, id));
    const deleted = await callAs(DRIVE, A, "DELETE", `/data/records/${id}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBeLessThan(300);
    const file = await visitFile(created.linkToken);
    expect(file.status).toBe(404);
    expect(file.raw).toContain("This link no longer shows anything.");
    expect(file.headers["X-Robots-Tag"]).toBe("noindex");
    expect(file.headers["Content-Type"]).toContain("text/html");
  });

  it("is refused for a child record, another user's record and a type the app cannot read", async () => {
    const { standIn } = await albumWithOnePhoto();
    expect((await shareRecord(DRIVE, standIn)).status).toBe(404);

    // Only B holds the PDF. (A record's id follows from its content, so a
    // photo both users hold has one id, and A's share of it is A's own.)
    const others = await pdf(B);
    expect((await shareRecord(DRIVE, others)).status).toBe(404);

    const id = await pdf();
    expect((await shareRecord(PHOTOS, id)).status).toBe(404);

    expect((await shareRecord(DRIVE, "not-an-id")).status).toBe(400);
    expect((await pg.query("SELECT * FROM public_sharing.public_shares")).rows).toEqual([]);
  });

  it("is refused for Drive once the admin-web switch is off", async () => {
    const id = await pdf();
    await pg.query("DELETE FROM public_sharing.app_capabilities WHERE app_id = $1", [DRIVE]);
    expect((await shareRecord(DRIVE, id)).status).toBe(403);
  });

  it.each(["archived", "restoring"] as const)(
    "is refused an original that is %s, and may still share the stand-in",
    async (state) => {
      const { original } = await albumWithOnePhoto();
      await markAvailability(ORIGINAL_KEY, state);
      const res = await shareRecord(DRIVE, original, { serves: "original" });
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.body)).toContain("Share the largest stand-in instead.");
      made(await shareRecord(DRIVE, original));
    },
  );

  it("answers archived for an original that archived after its link was made", async () => {
    const { original } = await albumWithOnePhoto();
    const created = made(await shareRecord(DRIVE, original, { serves: "original" }));
    await markAvailability(ORIGINAL_KEY, "archived");
    const file = await visitFile(created.linkToken);
    expect(file.status).toBe(409);
    expect(file.raw).toContain("This file is archived.");
    expect(file.raw).not.toContain(ORIGINAL_HASH);
  });

  it("tells a visitor a photo is still uploading, rather than gone", async () => {
    // Hashes of their own: a warm Lambda remembers a key once seen present.
    const original = await register(A, {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: "5".repeat(64),
      sizeBytes: 3_000_000,
      fileName: "late.jpg",
      fidelity: 4000,
      metadata: { width: 4000, height: 3000 },
    });
    await register(A, {
      type: "image/avif",
      contentType: "image/avif",
      contentHash: "6".repeat(64),
      sizeBytes: 300_000,
      fileName: "late-2560.avif",
      parentId: original,
      standIn: { role: "smaller", fidelity: 2560 },
    });
    const created = made(await shareRecord(PHOTOS, original));
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("NotFound"), { name: "NotFound" }));
    const waiting = await visit(created.linkToken);
    expect(waiting.status, waiting.raw).toBe(200);
    expect(waiting.body["items"]).toEqual([]);
    expect(waiting.body["pending"]).toBe(1);

    const deleted = await call(A, "DELETE", `/data/records/${original}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBeLessThan(300);
    const gone = await visit(created.linkToken);
    expect(gone.body["items"]).toEqual([]);
    expect(gone.body["pending"]).toBe(0);
  });

  it("answers not uploaded for a file whose bytes are still on a device", async () => {
    // A hash of its own: a warm Lambda remembers a key once seen present.
    const id = await pdf(A, "9".repeat(64));
    const created = made(await shareRecord(DRIVE, id));
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("NotFound"), { name: "NotFound" }));
    const file = await visitFile(created.linkToken);
    expect(file.status).toBe(409);
    expect(file.raw).toContain("This file has not finished uploading.");
  });

  it("gives a label share no direct link, and an expired one the expiry", async () => {
    await albumWithOnePhoto();
    const album = await share();
    expect((await visitFile(album.linkToken)).status).toBe(404);

    const id = await pdf();
    const created = made(await shareRecord(DRIVE, id));
    await pg.query("UPDATE public_sharing.public_shares SET expires_at_ms = 1 WHERE id = $1", [
      created.id,
    ]);
    const file = await visitFile(created.linkToken);
    expect(file.status).toBe(410);
    expect(file.raw).toContain("This link has expired.");
  });
});

describe("the picture that a chat shows for a link", () => {
  interface State {
    recordId: string;
    version: string;
  }
  type Link = { id: string; linkToken: string; preview: State | null };

  const pictureOf = (recordId: string, bytes = jpeg()) => ({
    recordId,
    bytes: bytes.toString("base64"),
  });

  /** A chat app reads the picture, as the edge asks for it. */
  async function picture(linkToken: string, headers = { [ORIGIN_HEADER]: ORIGIN_SECRET }) {
    const res = await handler(
      {
        rawPath: `/public-shares/${linkToken}/preview`,
        requestContext: { http: { method: "GET" } },
        headers,
      },
      context,
    );
    return {
      status: res.statusCode,
      headers: res.headers!,
      bytes: Buffer.from(res.body, res.isBase64Encoded ? "base64" : "utf8"),
    };
  }
  const nothing = {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
    bytes: Buffer.from("Not found"),
  };

  const change = (id: string, body: unknown, userId = A) =>
    call(userId, "PATCH", `/data/public-shares/${id}`, body);
  const listed = async (id: string) =>
    ((await call(A, "GET", "/data/public-shares")).body["publicShares"] as Link[]).find(
      (link) => link.id === id,
    )!;
  /** How many pictures the database holds, and how many bytes of pictures. */
  const stored = async () =>
    (
      await pg.query(`
        SELECT (SELECT count(*)::int FROM public_sharing.public_share_previews) AS pictures,
          (SELECT count(*)::int FROM public_sharing.public_share_preview_bytes) AS files`)
    ).rows[0];
  const NONE = { pictures: 0, files: 0 };

  async function albumWithPicture() {
    const { original } = await albumWithOnePhoto();
    const link = (await share(A, { preview: pictureOf(original) })) as unknown as Link;
    return { original, link };
  }

  it("arrives with the link, and every visitor of the link gets it as it was sent", async () => {
    const { original, link } = await albumWithPicture();
    expect(link.preview).toEqual({
      recordId: original,
      version: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(await listed(link.id)).toMatchObject({ preview: link.preview });
    expect(await picture(link.linkToken)).toEqual({
      status: 200,
      headers: { ...nothing.headers, "Content-Type": "image/jpeg" },
      bytes: jpeg(),
    });
  });

  it("keeps the transparency of a PNG", async () => {
    const { original } = await albumWithOnePhoto();
    const link = await share(A, { preview: pictureOf(original, png()) });
    const got = await picture(link.linkToken);
    expect(got.headers["Content-Type"]).toBe("image/png");
    expect(got.bytes).toEqual(png());
  });

  it("never stops the link when the cloud refuses it, and the answer says why", async () => {
    const { original } = await albumWithOnePhoto();
    const withPlace = jpeg({ extra: [segment(0xe1, Buffer.from("Exif\0\0GPS", "latin1"))] });
    for (const [preview, reason] of [
      [pictureOf(original, withPlace), "The preview picture holds more than the picture"],
      [pictureOf("r1"), "preview needs recordId (a record id)"],
      [{ ...pictureOf(original), bytes: "%%%%" }, "preview needs bytes"],
      ["a picture", "preview needs recordId (a record id)"],
    ] as const) {
      const res = await call(A, "POST", "/data/public-shares", {
        source: ALBUM_SOURCE,
        title: "Summer",
        preview,
      });
      expect(res.status).toBe(201);
      expect(res.body["previewError"]).toContain(reason);
      const link = res.body["publicShare"] as Link;
      expect(link.preview).toBeNull();
      expect((await visit(link.linkToken)).status).toBe(200);
      expect(await picture(link.linkToken)).toEqual(nothing);
    }
  });

  it("changes on one device only when that device saw the picture that is there", async () => {
    const { original } = await albumWithOnePhoto();
    const link = (await share()) as unknown as Link;
    expect(link.preview).toBeNull();
    const first = await change(link.id, {
      preview: pictureOf(original),
      seenPreviewVersion: null,
    });
    const { version } = (first.body["publicShare"] as Link).preview!;

    // A device that still believes that the link has none, with a new title.
    const second = png();
    const late = await change(link.id, {
      title: "Winter",
      preview: pictureOf(original, second),
      seenPreviewVersion: null,
    });
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({
      code: "PREVIEW_CHANGED",
      publicShare: { title: "Summer", preview: { version } },
    });
    expect(await listed(link.id)).toMatchObject({ title: "Summer", preview: { version } });

    const seen = await change(link.id, {
      title: "Winter",
      preview: pictureOf(original, second),
      seenPreviewVersion: version,
    });
    expect(seen.body["publicShare"]).toMatchObject({ title: "Winter" });
    expect((await picture(link.linkToken)).bytes).toEqual(second);

    // The first device removes the picture that it saw, and then the one that is there.
    expect((await change(link.id, { preview: null, seenPreviewVersion: version })).status).toBe(
      409,
    );
    const now = (await listed(link.id)).preview!.version;
    expect((await change(link.id, { preview: null, seenPreviewVersion: now })).status).toBe(200);
    expect(await listed(link.id)).toMatchObject({ preview: null });
    expect(await picture(link.linkToken)).toEqual(nothing);
  });

  it("is refused as a change, with nothing else changed", async () => {
    const { original, link } = await albumWithPicture();
    const { version } = link.preview!;
    const damaged = pictureOf(original, jpeg().subarray(0, 40));
    for (const body of [
      { title: "Winter", preview: damaged, seenPreviewVersion: version },
      { title: "Winter", preview: pictureOf(original) },
    ]) {
      expect((await change(link.id, body)).status).toBe(400);
    }
    expect(await listed(link.id)).toMatchObject({ title: "Summer", preview: { version } });
  });

  it("belongs to the link's owner alone", async () => {
    const { original, link } = await albumWithPicture();
    const body = { preview: null, seenPreviewVersion: link.preview!.version };
    expect((await change(link.id, body, B)).status).toBe(404);
    expect(
      (
        await change(
          link.id,
          { preview: pictureOf(original, png()), seenPreviewVersion: link.preview!.version },
          B,
        )
      ).status,
    ).toBe(404);
    expect((await picture(link.linkToken)).bytes).toEqual(jpeg());
  });

  it("stays with the link when the owner replaces the address", async () => {
    const { link } = await albumWithPicture();
    const moved = (await change(link.id, { rotateLink: true })).body["publicShare"] as Link;
    expect(moved.preview).toEqual(link.preview);
    expect(await picture(link.linkToken)).toEqual(nothing);
    expect((await picture(moved.linkToken)).status).toBe(200);
  });

  it("ends with the link, and none stays stored", async () => {
    const { link } = await albumWithPicture();
    await call(A, "DELETE", `/data/public-shares/${link.id}`);
    expect(await picture(link.linkToken)).toEqual(nothing);
    expect(await stored()).toEqual(NONE);
  });

  /** Another device's "Stop sharing" lands right before the next statement that starts so. */
  function stopBefore(statement: string) {
    beforeStatement = async (text) => {
      if (!text.startsWith(statement)) return;
      beforeStatement = null;
      await pg.query(`DELETE FROM public_sharing.public_shares`);
    };
  }

  it("changes as a whole, or not at all when the database fails half-way", async () => {
    const { original, link } = await albumWithPicture();
    const { version } = link.preview!;
    for (const [preview, statement] of [
      [pictureOf(original, png()), 'insert into "public_sharing"."public_share_preview_bytes"'],
      [null, 'delete from "public_sharing"."public_share_preview_bytes"'],
    ] as const) {
      beforeStatement = (text) => {
        if (text.startsWith(statement)) throw new Error("the connection broke");
      };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await change(link.id, { preview, seenPreviewVersion: version })).status).toBe(500);
      log.mockRestore();
      beforeStatement = null;
      expect(await listed(link.id)).toMatchObject({ preview: { version } });
      const { headers, bytes } = await picture(link.linkToken);
      expect([headers["Content-Type"], bytes]).toEqual(["image/jpeg", jpeg()]);
    }
  });

  it("never shows the bytes of one picture as another one", async () => {
    const { link } = await albumWithPicture();
    const read: string[] = [];
    beforeStatement = (text) => void (/"public_share_preview/.test(text) && read.push(text));
    expect((await picture(link.linkToken)).status).toBe(200);
    // One statement sees one state of the database, and it asks for one version.
    expect(read).toEqual([expect.stringMatching(/"file"\."version" = "facts"\."version"/)]);
    await pg.exec(`UPDATE public_sharing.public_share_preview_bytes SET version = 'another'`);
    expect(await picture(link.linkToken)).toEqual(nothing);
  });

  /** The database refuses the next statement that starts so, once, because another device came first. */
  function conflictAt(statement: string) {
    beforeStatement = (text) => {
      if (!text.startsWith(statement)) return;
      beforeStatement = null;
      throw Object.assign(new Error("change conflicts with another transaction (OC000)"), {
        code: "40001",
      });
    };
  }

  it("cannot keep the owner from the link when it arrives in the same moment", async () => {
    const { original, link } = await albumWithPicture();
    const { version } = link.preview!;

    // An extended lifetime, a new address and a new picture end at the commit.
    for (const body of [
      { lifetime: "1d" },
      { rotateLink: true },
      { preview: pictureOf(original, png()), seenPreviewVersion: version },
    ]) {
      conflictAt("COMMIT");
      expect((await change(link.id, body)).status, JSON.stringify(body)).toBe(200);
      expect(beforeStatement).toBeNull();
    }
    conflictAt("COMMIT");
    const second = await share(A, { preview: pictureOf(original) });

    conflictAt('delete from "public_sharing"."public_shares"');
    expect((await call(A, "DELETE", `/data/public-shares/${link.id}`)).status).toBe(200);
    expect(beforeStatement).toBeNull();
    const left = (await call(A, "GET", "/data/public-shares")).body["publicShares"] as Link[];
    expect(left.map(({ id }) => id)).toEqual([second.id]);
    expect(await stored()).toEqual({ pictures: 1, files: 1 });
  });

  it("is refused when it arrives while the link stops", async () => {
    const { original } = await albumWithOnePhoto();
    const link = await share();
    stopBefore('insert into "public_sharing"."public_share_previews"');
    const res = await change(link.id, { preview: pictureOf(original), seenPreviewVersion: null });
    expect(res.status).toBe(404);
    expect(await stored()).toEqual(NONE);
  });

  it.each(["a new picture", "no picture", "a new title"])(
    "answers a change to %s as for a missing link when the link stops meanwhile",
    async (what) => {
      const { original, link } = await albumWithPicture();
      const seenPreviewVersion = link.preview!.version;
      stopBefore("BEGIN");
      const res = await change(
        link.id,
        what === "a new title"
          ? { title: "Winter" }
          : {
              preview: what === "no picture" ? null : pictureOf(original, png()),
              seenPreviewVersion,
            },
      );
      expect(res.status).toBe(404);
      expect(await stored()).toEqual(NONE);
    },
  );

  it("is out of reach, with one answer, whatever ended the link or the photo's place in it", async () => {
    const { original, link } = await albumWithPicture();
    expect(await picture("A".repeat(22))).toEqual(nothing);

    const undo = async (sql: string, back: string) => {
      await pg.exec(sql);
      __resetAccountAppsForTests();
      expect(await picture(link.linkToken), sql).toEqual(nothing);
      await pg.exec(back);
      __resetAccountAppsForTests();
      expect((await picture(link.linkToken)).status, back).toBe(200);
    };
    await undo(
      `UPDATE public_sharing.public_shares SET expires_at_ms = 1`,
      `UPDATE public_sharing.public_shares SET expires_at_ms = NULL`,
    );
    await undo(
      `DELETE FROM public_sharing.app_capabilities WHERE app_id = 'photos'`,
      `INSERT INTO public_sharing.app_capabilities (app_id) VALUES ('photos')`,
    );
    await undo(
      `INSERT INTO platform.accounts (user_id, all_apps) VALUES ('${A}', false)`,
      `DELETE FROM platform.accounts`,
    );
    await undo(
      `UPDATE common_data.record_labels SET deleted_at = 'x' WHERE record_id = '${original}'`,
      `UPDATE common_data.record_labels SET deleted_at = NULL`,
    );
    await undo(
      `UPDATE common_data.record_labels SET value = 'another' WHERE record_id = '${original}'`,
      `UPDATE common_data.record_labels SET value = '${ALBUM}'`,
    );
    await call(A, "DELETE", `/data/records/${original}`);
    expect(await picture(link.linkToken)).toEqual(nothing);
  });

  it("shows only the link's own photo on a link to one photo", async () => {
    const { original } = await albumWithOnePhoto();
    const other = await register(A, {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: BARE_HASH,
      sizeBytes: 1,
      fileName: "other.jpg",
    });
    const source = { kind: "record", recordId: original };
    const own = await share(A, { source, preview: pictureOf(original) });
    expect((await picture(own.linkToken)).status).toBe(200);
    const wrong = await share(A, { source, preview: pictureOf(other) });
    expect(await picture(wrong.linkToken)).toEqual(nothing);
  });

  it("answers through the edge alone, which keeps a copy for a minute", async () => {
    const { link } = await albumWithPicture();
    expect(await picture(link.linkToken, {} as never)).toEqual(nothing);
    expect(await picture(link.linkToken, { [ORIGIN_HEADER]: "guess" })).toEqual(nothing);
  });

  it("answers no spelling of the address for which the edge keeps no copy", async () => {
    // The gateway decodes `/public-shares%2F<token>%2Fpreview`, which the edge
    // takes for an address of its default behavior. That one names the host.
    const { link } = await albumWithPicture();
    const headers = {
      [ORIGIN_HEADER]: ORIGIN_SECRET,
      "x-starkeep-viewer-host": "d1.cloudfront.net",
    };
    expect(await picture(link.linkToken, headers)).toEqual(nothing);
  });
});

describe("the page that a public link opens", () => {
  const EDGE = { [ORIGIN_HEADER]: ORIGIN_SECRET };

  /** A visitor's browser or a chat app asks for the page, as the edge passes it on. */
  async function page(linkToken: string, { appId = PHOTOS, headers = EDGE as object } = {}) {
    const res = await handler(
      {
        rawPath: `/public-link-pages/apps/${appId}/p/${linkToken}`,
        requestContext: { http: { method: "GET" } },
        headers: headers as Record<string, string>,
      },
      context,
    );
    return { status: res.statusCode, headers: res.headers!, html: res.body };
  }
  const unchanged = {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "Content-Security-Policy": "script-src 'self'; object-src 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
    html: PAGE,
  };
  /** The answer that sends the edge on to the app itself. */
  const none = {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    html: "Not found",
  };
  const DECLARES = { infraRequirements: { publicLinkPage: "assets/index.html" } };

  async function install(appId: string, manifest: object = DECLARES, html: string | null = PAGE) {
    await pg.query(
      `INSERT INTO platform.app_registry (app_id, version, name, web_app, manifest)
       VALUES ($1, '1.0.0', 'Photos & more', true, $2)`,
      [appId, JSON.stringify(manifest)],
    );
    if (html === null) return;
    await pg.query(`INSERT INTO platform.public_link_pages (app_id, page) VALUES ($1, $2)`, [
      appId,
      html,
    ]);
  }
  beforeEach(() => install(PHOTOS));

  const metaOf = (html: string, key: string) =>
    new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)" />`).exec(html)?.[1];

  async function albumLink(title = "Summer") {
    const { original } = await albumWithOnePhoto();
    const preview = {
      recordId: original,
      bytes: png().toString("base64"),
    };
    const link = await share(A, { title, preview });
    return { original, link: link as unknown as typeof link & { preview: { version: string } } };
  }

  it("names the link's title and its picture, at the cloud's main address", async () => {
    signingHosts = {
      domain: "cloud.example.com",
      hosts: ["cloud.example.com", "d1.cloudfront.net"],
    };
    const { link } = await albumLink();
    const got = await page(link.linkToken, {
      headers: { ...EDGE, host: "evil.example.com", "x-forwarded-host": "evil.example.com" },
    });
    expect({ ...got, html: "" }).toEqual({ ...unchanged, html: "" });
    expect(got.html).toContain("<title>Summer</title>");
    expect(metaOf(got.html, "og:title")).toBe("Summer");
    expect(metaOf(got.html, "og:site_name")).toBe("Photos &amp; more");
    expect(metaOf(got.html, "og:url")).toBe(
      `https://cloud.example.com/apps/photos/p/${link.linkToken}`,
    );
    expect(metaOf(got.html, "og:image")).toBe(
      `https://cloud.example.com/public-shares/${link.linkToken}/preview/${link.preview.version}.png`,
    );
    expect(metaOf(got.html, "og:image:type")).toBe("image/png");
    expect(got.html).not.toContain("evil");
  });

  it("names no picture without one, or once the picture's photo left the album", async () => {
    const { original, link } = await albumLink();
    await pg.exec(
      `UPDATE common_data.record_labels SET deleted_at = 'x' WHERE record_id = '${original}'`,
    );
    for (const token of [link.linkToken, (await share()).linkToken]) {
      const { html } = await page(token);
      expect(metaOf(html, "og:title")).toBe("Summer");
      expect(html).not.toContain("og:image");
    }
  });

  it("keeps a title a text", async () => {
    const { link } = await albumLink(`</title><script>alert("1")</script>$&`);
    const { html } = await page(link.linkToken);
    const text = "&lt;/title&gt;&lt;script&gt;alert(&quot;1&quot;)&lt;/script&gt;$&amp;";
    expect(html).toContain(`<title>${text}</title>`);
    expect(metaOf(html, "og:title")).toBe(text);
    expect(html.match(/<script/g)).toHaveLength(PAGE.match(/<script/g)!.length);
  });

  it("is the app's page unchanged, with one answer, for every link that shows nothing", async () => {
    const { link } = await albumLink();
    expect(await page("A".repeat(22))).toEqual(unchanged);
    const fromDrive = await share(A, {}).then(async (other) => {
      await pg.query(`UPDATE public_sharing.public_shares SET app_id = $1 WHERE id = $2`, [
        DRIVE,
        other.id,
      ]);
      return other;
    });
    expect(await page(fromDrive.linkToken)).toEqual(unchanged);

    for (const [sql, back] of [
      [
        `UPDATE public_sharing.public_shares SET expires_at_ms = 1`,
        `UPDATE public_sharing.public_shares SET expires_at_ms = NULL`,
      ],
      [
        `DELETE FROM public_sharing.app_capabilities WHERE app_id = 'photos'`,
        `INSERT INTO public_sharing.app_capabilities (app_id) VALUES ('photos')`,
      ],
      [
        `INSERT INTO platform.accounts (user_id, all_apps) VALUES ('${A}', false)`,
        `DELETE FROM platform.accounts`,
      ],
    ] as const) {
      await pg.exec(sql);
      __resetAccountAppsForTests();
      expect(await page(link.linkToken), sql).toEqual(unchanged);
      await pg.exec(back);
      __resetAccountAppsForTests();
      expect(metaOf((await page(link.linkToken)).html, "og:title"), back).toBe("Summer");
    }
    await call(A, "DELETE", `/data/public-shares/${link.id}`);
    expect(await page(link.linkToken)).toEqual(unchanged);
  });

  it("opens without its preview when the cloud cannot read the link, and the edge keeps no copy", async () => {
    const { link } = await albumLink();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    signingHosts = null;
    expect(await page(link.linkToken)).toEqual({
      ...unchanged,
      headers: { ...unchanged.headers, "Cache-Control": "no-store" },
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(link.linkToken);
    log.mockRestore();
  });

  it("answers HEAD as GET, as do the link's items, its file and its picture", async () => {
    const { original, link } = await albumLink();
    const direct = made(await shareRecord(PHOTOS, original));
    for (const rawPath of [
      `/public-link-pages/apps/${PHOTOS}/p/${link.linkToken}`,
      `/public-shares/${link.linkToken}/items`,
      `/public-shares/${link.linkToken}/preview`,
      `/public-shares/${direct.linkToken}/file/beach.jpg`,
    ]) {
      const ask = async (method: string) => {
        const requestContext = { http: { method } };
        const res = await handler({ rawPath, requestContext, headers: EDGE }, context);
        return { status: res.statusCode, headers: res.headers };
      };
      const got = await ask("GET");
      expect(got.status, rawPath).toBe(rawPath.includes("/file/") ? 302 : 200);
      expect(await ask("HEAD"), rawPath).toEqual(got);
    }
  });

  it("does nothing for any other method, as do the link's items, its file and its picture", async () => {
    const { original, link } = await albumLink();
    const direct = made(await shareRecord(PHOTOS, original));
    const queries = vi.spyOn(pg, "query");
    for (const rawPath of [
      `/public-link-pages/apps/${PHOTOS}/p/${link.linkToken}`,
      `/public-shares/${link.linkToken}/items`,
      `/public-shares/${link.linkToken}/preview`,
      `/public-shares/${direct.linkToken}/file/beach.jpg`,
    ]) {
      for (const [method, status] of [
        ["POST", 404],
        ["PUT", 404],
        ["PATCH", 404],
        ["DELETE", 404],
        ["OPTIONS", 200],
      ] as const) {
        const requestContext = { http: { method } };
        const res = await handler({ rawPath, requestContext, headers: EDGE, body: "{}" }, context);
        expect(res.statusCode, `${method} ${rawPath}`).toBe(status);
        expect(res.body, `${method} ${rawPath}`).not.toContain(link.linkToken);
      }
    }
    const read = queries.mock.calls.map(([sql]) => sql).filter((sql) => /public_shar/.test(sql));
    queries.mockRestore();
    expect(read).toEqual([]);
  });

  it("is left to the app when the last install brought no page", async () => {
    const { link } = await albumLink();
    expect(await page(link.linkToken, { appId: "never-installed" })).toEqual(none);
    const reinstall = async (...args: [manifest?: object, html?: string | null]) => {
      await pg.exec(`DELETE FROM platform.app_registry`);
      await install(PHOTOS, ...args);
      return page(link.linkToken);
    };
    expect(await reinstall(DECLARES, null)).toEqual(none);
    // An installer from before the page writes the manifest and leaves the page.
    expect(await reinstall({ infraRequirements: {} })).toEqual(none);
    expect((await reinstall()).status).toBe(200);
    await pg.exec(`UPDATE platform.app_registry SET web_app = false`);
    expect(await page(link.linkToken)).toEqual(none);
  });

  it("answers through the edge's copies alone", async () => {
    const { link } = await albumLink();
    for (const headers of [
      {},
      { [ORIGIN_HEADER]: "guess" },
      { ...EDGE, "x-starkeep-viewer-host": "d1.cloudfront.net" },
    ]) {
      expect(await page(link.linkToken, { headers })).toEqual(none);
    }
    expect(await page(`${link.linkToken}x`)).toEqual(none);
  });
});

/**
 * An app's database role holds rights to the metadata tables of its own
 * categories alone (`runAppInstallDdl` in `admin-installer/src/dsql-ddl.ts`).
 * PGlite's own user passes every rights check, so these tests answer each
 * request as a role that holds the same rights to those tables as an install
 * gives.
 */
describe("an app that may read some media types only (STA-477)", () => {
  const ROLE = "sktest_app_photos";
  const SCHEMAS = "common_data, platform, public_sharing, app_data";
  const HASH = { early: "71", late: "72", standIn: "73", clip: "74", poster: "75" } as const;
  const hash = (name: keyof typeof HASH) => HASH[name].repeat(32);

  beforeAll(async () => {
    await pg.exec(`CREATE ROLE ${ROLE}`);
  });

  /** Reinstall Photos with `types` alone: its grant rows, and its role's rights. */
  async function reinstallWith(types: string[]): Promise<void> {
    await pg.query("DELETE FROM platform.access_grants WHERE app_id = $1", [PHOTOS]);
    for (const type of types) {
      await pg.query(
        "INSERT INTO platform.access_grants (app_id, type_id, access) VALUES ($1, $2, 'read')",
        [PHOTOS, type],
      );
    }
    await pg.exec(`
      GRANT USAGE ON SCHEMA ${SCHEMAS} TO ${ROLE};
      GRANT SELECT ON ALL TABLES IN SCHEMA ${SCHEMAS} TO ${ROLE};
    `);
    const granted = new Set<string>(types.map(typeCategory));
    for (const { id } of CATEGORIES.filter((c) => hasMetadataTable(c.id) && !granted.has(c.id))) {
      await pg.exec(`REVOKE ALL ON ${pgMetadataTableName(id)} FROM ${ROLE}`);
    }
  }

  async function asPhotosRole<T>(request: () => Promise<T>): Promise<T> {
    await pg.exec(`SET ROLE ${ROLE}`);
    try {
      return await request();
    } finally {
      await pg.exec("RESET ROLE");
    }
  }

  /** Two photos registered against capture order, a video with its poster, and a PDF. */
  async function library() {
    const photo = (name: "early" | "late", capturedAt: string) =>
      register(A, {
        type: "image/jpeg",
        contentType: "image/jpeg",
        contentHash: hash(name),
        sizeBytes: 3_000_000,
        fileName: `${name}.jpg`,
        fidelity: 4000,
        metadata: { width: 4000, height: 3000, captured_at: capturedAt },
      });
    const late = await photo("late", "2026-09-02T12:00:00.000Z");
    const early = await photo("early", "2026-09-01T12:00:00.000Z");
    await register(A, {
      type: "image/avif",
      contentType: "image/avif",
      contentHash: hash("standIn"),
      sizeBytes: 300_000,
      fileName: "late-2560.avif",
      parentId: late,
      standIn: { role: "smaller", fidelity: 2560 },
    });
    const clip = await videoWithPoster({ video: hash("clip"), poster: hash("poster") });
    const document = await pdf();
    for (const id of [late, early, clip]) await label(A, id);
    return { late, early, clip, document };
  }

  /** The originals of the app's list by capture time, read one per page. */
  async function listByCaptureTime(extra = ""): Promise<string[]> {
    const where = encodeURIComponent(JSON.stringify({ parent_id: null }));
    const ids: string[] = [];
    let token = "";
    for (let page = 0; page < 10; page += 1) {
      const res = await asPhotosRole(() =>
        call(
          A,
          "GET",
          `/data/records?where=${where}&order=captured_at.desc&limit=1${extra}${token}`,
        ),
      );
      expect(res.status, res.raw).toBe(200);
      ids.push(...(res.body["records"] as Array<{ id: string }>).map((r) => r.id));
      if (!res.body["nextCursor"]) return ids;
      token = `&page_token=${encodeURIComponent(res.body["nextCursor"] as string)}`;
    }
    throw new Error("paging did not end");
  }

  const ALL = `where=${encodeURIComponent(JSON.stringify({ parent_id: null }))}`;
  const BY_LABEL = `label=${PHOTOS}/album`;

  /** The types of each listed original's derived copies. */
  async function derivedCopies(list: string): Promise<string[][]> {
    const res = await asPhotosRole(() =>
      call(A, "GET", `/data/records?${list}&variant=${PHOTOS}/derived`),
    );
    expect(res.status, res.raw).toBe(200);
    const records = res.body["records"] as Array<{ variant_candidates: { type: string }[] }>;
    return records.map((r) => r.variant_candidates.map((c) => c.type));
  }

  type Item = { sizes: { url: string }[] };
  async function itemsOf(linkToken: string): Promise<Item[]> {
    const page = await asPhotosRole(() => visit(linkToken));
    expect(page.status, page.raw).toBe(200);
    return page.body["items"] as Item[];
  }

  it("answers its links and its list by capture time when it may read images alone", async () => {
    const { late, early } = await library();
    const album = await share();
    const photo = made(await shareRecord(PHOTOS, late));
    await reinstallWith(["image/jpeg", "image/avif"]);

    for (const linkToken of [album.linkToken, photo.linkToken]) {
      const items = await itemsOf(linkToken);
      expect(items).toHaveLength(1);
      expect(items[0]!.sizes[0]!.url).toContain(hash("standIn"));
    }
    const file = await asPhotosRole(() => visitFile(photo.linkToken));
    expect(file.status, file.raw).toBe(302);
    expect(file.headers["Location"]).toContain(hash("standIn"));
    expect(await listByCaptureTime()).toEqual([late, early]);
  });

  it("answers its links and its list by capture time when it may read videos alone", async () => {
    const { clip } = await library();
    const album = await share();
    const video = made(await shareRecord(PHOTOS, clip));
    await reinstallWith(["video/mp4"]);

    for (const { linkToken } of [album, video]) {
      expect(JSON.stringify(await itemsOf(linkToken))).not.toContain(hash("poster"));
    }
    const file = await asPhotosRole(() => visitFile(video.linkToken));
    expect(file.status, file.raw).toBe(302);
    expect(file.headers["Location"]).toContain(hash("clip"));
    expect(await listByCaptureTime()).toEqual([clip]);
    // The poster is an image, so each list leaves it out.
    expect(await listByCaptureTime(`&variant=${PHOTOS}/derived`)).toEqual([clip]);
    expect(await derivedCopies(ALL)).toEqual([[]]);
    expect(await derivedCopies(BY_LABEL)).toEqual([[]]);
  });

  it("lists no derived copy of a type it may not read", async () => {
    const photo = await register(A, {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: hash("late"),
      sizeBytes: 3_000_000,
      fileName: "late.jpg",
      fidelity: 4000,
    });
    await label(A, photo);
    for (const [type, name] of [
      ["image/jpeg", "early"],
      ["image/avif", "standIn"],
    ] as const) {
      await register(A, {
        type,
        contentType: type,
        contentHash: hash(name),
        sizeBytes: 90_000,
        fileName: `${name}-small`,
        parentId: photo,
        labels: [{ key: "derived", value: name }],
        metadata: { width: 400, height: 300 },
      });
    }
    await reinstallWith(["image/jpeg"]);

    expect(await derivedCopies(ALL)).toEqual([["image/jpeg"]]);
    expect(await derivedCopies(BY_LABEL)).toEqual([["image/jpeg"]]);
  });

  it("answers its links and its list by capture time when it may read neither", async () => {
    const { late, document } = await library();
    const other = await pdf(A, "76".repeat(32));
    const album = await share();
    const photo = made(await shareRecord(PHOTOS, late));
    await reinstallWith(["document/pdf"]);

    expect(await itemsOf(album.linkToken)).toEqual([]);
    expect(await itemsOf(photo.linkToken)).toEqual([]);
    const file = await asPhotosRole(() => visitFile(photo.linkToken));
    expect(file.status, file.raw).toBe(404);
    expect((await listByCaptureTime()).sort()).toEqual([document, other].sort());
  });
});
